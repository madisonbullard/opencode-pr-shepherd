import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { emitAssistantEvent } from "./assistant-events";
import { label } from "./core";
import { serial } from "./lock";
import { loadRules } from "./review-policy";
import {
	afterEnd, clonePath, failure, decodeState, inOrgs, MARKER, parseReview, parseSearch, pick, prKey, renderReport, renderReview, REVIEW_AGENTS, REVIEWER,
	reviewerWrite, reviewTask, reportPath, RULES, searchQuery, SESSION, settle, STATE, diffLines, worktreePath,
	type Candidate, type Review, type Run, type State,
} from "./review-requests";
import type { ReviewSettings } from "./settings";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
export type Tool = Parameters<Editor["add"]>[0];
type Rules = { review: string; voice: string };
type Task = { run: Run; rules: Rules };

export type Deps = {
	home: string;
	run: (command: string, args: readonly string[], cwd: string, signal: AbortSignal) => Promise<string>;
	report: (message: string, error: unknown) => void;
	root: (sessionID: string) => Promise<string>;
	// True only when OpenCode says the session does not exist.
	gone: (sessionID: string) => Promise<boolean>;
	// True while the session or one of its children works.
	busy: (sessionID: string) => Promise<boolean>;
	signal: AbortSignal;
};

function decodeRecord(value: unknown): Task | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw: { run?: Partial<Run>; rules?: { review?: unknown; voice?: unknown } } = value;
	const run = raw.run;
	if (!run || typeof run.owner !== "string" || typeof run.repo !== "string" || typeof run.number !== "number" || typeof run.url !== "string" || typeof run.head !== "string" || typeof run.base !== "string") return undefined;
	return {
		run: { owner: run.owner, repo: run.repo, number: run.number, url: run.url, title: typeof run.title === "string" ? run.title : "", head: run.head, base: run.base, dryRun: run.dryRun === true, ...(typeof run.last === "string" ? { last: run.last } : {}) },
		rules: { review: typeof raw.rules?.review === "string" ? raw.rules.review : "", voice: typeof raw.rules?.voice === "string" ? raw.rules.voice : "" },
	};
}

export function reviewRequests(ctx: Plugin.Context, cfg: ReviewSettings, deps: Deps) {
	const { home, signal } = deps;
	const within = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
	const gh = (args: string[], ms = 60_000) => deps.run("gh", args, home, within(ms));
	const git = (clone: string, args: string[], ms = 600_000) => deps.run("git", args, clone, within(ms));
	const stateKey = (pr: Candidate) => `${STATE}${prKey(pr)}`;
	const load = async (pr: Candidate) => decodeState(await ctx.storage.get(stateKey(pr)));
	// Reads and writes of one PR's state take turns: the poller and the post tool both change it.
	const update = (pr: Candidate, change: (state: State | undefined) => State | undefined) => serial("pr-shepherd:review-state", async () => {
		const next = change(await load(pr));
		if (next) await ctx.storage.set(stateKey(pr), next);
		else await ctx.storage.remove(stateKey(pr));
	});

	async function search(): Promise<Candidate[]> {
		const found: Candidate[] = [];
		let after: string | undefined;
		for (let page = 0; page < 5; page++) {
			const result = parseSearch(await gh(["api", "graphql", "-f", `query=${searchQuery(after)}`]));
			found.push(...result.candidates);
			after = result.next;
			if (!after) break;
		}
		return found.filter((candidate) => inOrgs(candidate, cfg.orgs));
	}

	type PrFile = { filename: string; patch?: string };
	async function files(run: Candidate): Promise<PrFile[]> {
		const pages: unknown = JSON.parse(await gh(["api", "--paginate", "--slurp", `repos/${run.owner}/${run.repo}/pulls/${run.number}/files`], 120_000));
		const list: { filename?: unknown; patch?: unknown }[] = Array.isArray(pages) ? pages.flat() : [];
		return list.flatMap((item) => (typeof item.filename === "string" ? [{ filename: item.filename, ...(typeof item.patch === "string" ? { patch: item.patch } : {}) }] : []));
	}

	// A plugin-owned bare clone holds the objects. Each review gets a detached worktree at the PR head.
	// An existing local clone of the user is never reused, so no review can touch their files.
	const prepare = (run: Run) => serial("pr-shepherd:review-git", async () => {
		const clone = clonePath(home, run);
		const tree = worktreePath(home, run);
		if (!existsSync(clone)) {
			mkdirSync(dirname(clone), { recursive: true });
			await deps.run("gh", ["repo", "clone", `${run.owner}/${run.repo}`, clone, "--", "--bare", "--filter=blob:none"], home, within(600_000));
		}
		await git(clone, ["fetch", "--quiet", "origin", `+refs/pull/${run.number}/head:refs/shepherd/pull/${run.number}`]);
		await git(clone, ["cat-file", "-e", `${run.head}^{commit}`]).catch(() => { throw new Error(`The PR head moved after the search: ${run.head} is not in the fetched branch. The next pulse tries again.`); });
		await git(clone, ["fetch", "--quiet", "origin", run.base]).catch(() => {});
		rmSync(tree, { recursive: true, force: true });
		await git(clone, ["worktree", "prune"]);
		await git(clone, ["worktree", "add", "--detach", tree, run.head]);
		return tree;
	});

	const cleanup = (run: Run, tree: string) => serial("pr-shepherd:review-git", async () => {
		await git(clonePath(home, run), ["worktree", "remove", "--force", tree]).catch(() => {});
		rmSync(tree, { recursive: true, force: true });
		await git(clonePath(home, run), ["worktree", "prune"]).catch(() => {});
	}).catch((error) => deps.report(`could not remove review worktree ${tree}`, error));

	async function end(running: NonNullable<State["running"]>, outcome: "done" | "failed", busy: boolean) {
		// A session that still works at the end (the time limit) is stopped. If the SDK cannot stop it, it is left alone.
		if (busy) await Promise.resolve().then(() => ctx.session.interrupt({ sessionID: running.session })).catch((error) => deps.report(`could not stop review session ${running.session}`, error));
		await cleanup(running.run, running.worktree);
		await ctx.storage.remove(`${SESSION}${running.session}`);
		await update(running.run, (state) => state && afterEnd(state, outcome));
	}

	async function start(candidate: Candidate, state: State) {
		const run: Run = { ...candidate, ...(state.reviewed ? { last: state.reviewed } : {}), dryRun: cfg.dryRun };
		let tree: string | undefined;
		let sessionID: string | undefined;
		try {
			tree = await prepare(run);
			const changed = (await files(run)).map((file) => file.filename);
			const profile = await ctx.agent.get({ agentID: REVIEWER, location: { directory: tree } });
			const session = await ctx.session.create({ title: `Review ${label(run)}: ${run.title}`, agent: REVIEWER, model: profile.data.model, location: { directory: tree } });
			sessionID = session.id;
			// OpenCode V2 has no archive field in its create call. Use the authenticated API command.
			await deps.run("opencode", ["api", "patch", `/api/session/${session.id}`, "--data", JSON.stringify({ archived: true })], home, within(30_000));
			await ctx.storage.set(`${SESSION}${session.id}`, { run, rules: loadRules(cfg.policyDir, run.repo, changed) });
			await update(run, (current) => ({ ...(current ?? state), running: { session: session.id, at: Date.now(), worktree: tree!, run } }));
			await ctx.session.synthetic({
				sessionID: session.id, text: reviewTask(run, cfg.policyDir), delivery: "queue", resume: true,
				metadata: { source: "pr-shepherd-review", authority: "observation" },
			});
		} catch (error) {
			if (sessionID) {
				await ctx.session.remove?.({ sessionID }).catch(() => {});
				await ctx.storage.remove(`${SESSION}${sessionID}`);
			}
			if (tree) await cleanup(run, tree);
			await update(run, (current) => {
				const { running, ...rest } = current ?? state;
				return failure(rest, run.head);
			});
			throw error;
		}
	}

	async function entries(): Promise<State[]> {
		const found: State[] = [];
		let after: string | undefined;
		do {
			const page = await ctx.storage.scan({ prefix: STATE, after, limit: 100 });
			for (const item of page.entries) {
				const state = decodeState(item.value);
				if (state) found.push(state);
			}
			after = page.next;
		} while (after);
		return found;
	}

	async function settleRunning() {
		for (const state of await entries()) {
			const running = state.running;
			if (!running) continue;
			try {
				const gone = await deps.gone(running.session);
				const busy = gone ? false : await deps.busy(running.session);
				const outcome = settle(gone ? { ...state, running: { ...running, at: 0 } } : state, Date.now(), busy);
				if (outcome !== "running") await end(running, outcome, busy);
			} catch (error) {
				deps.report(`could not check review ${label(running.run)}`, error);
			}
		}
	}

	// One pulse: close finished reviews, search, and start at most one review.
	async function pulse() {
		await settleRunning();
		const candidates = await search();
		const now = Date.now();
		const states = new Map<string, State | undefined>();
		for (const candidate of candidates) {
			const state = await load(candidate);
			if (!state) await ctx.storage.set(stateKey(candidate), { requestedAt: now });
			states.set(prKey(candidate), state ?? { requestedAt: now });
		}
		const tried = new Set<string>();
		for (let next = pick(candidates, states); next; next = pick(candidates.filter((item) => !tried.has(prKey(item))), states)) {
			tried.add(prKey(next));
			try {
				await start(next, states.get(prKey(next)) ?? { requestedAt: now });
				return;
			} catch (error) {
				deps.report(`could not start the review of ${label(next)}`, error);
			}
		}
	}

	async function post(run: Run, review: Review, abort: AbortSignal) {
		const key = prKey(run);
		return serial(`pr-shepherd:review-post:${key}`, async () => {
			if ((await load(run))?.reviewed === run.head) return { content: `The review of ${run.head.slice(0, 7)} is already recorded. Stop.` };
			const view: { state?: unknown; headRefOid?: unknown } = JSON.parse(await gh(["pr", "view", run.url, "--json", "state,headRefOid"]));
			if (view.state !== "OPEN") throw new Error(`${label(run)} is no longer open. Nothing was posted.`);
			if (view.headRefOid !== run.head) throw new Error(`${label(run)} has a new head (${String(view.headRefOid).slice(0, 7)}). You reviewed ${run.head.slice(0, 7)}. Nothing was posted; the next pulse reviews the new head.`);
			abort.throwIfAborted();
			const changed = await files(run);
			const diff = new Map(changed.map((file) => [file.filename, diffLines(file.patch ?? "")]));
			let rendered = renderReview(review, run.head, diff);
			let result: string;
			if (run.dryRun) {
				const file = reportPath(home, run);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, renderReport(run, rendered));
				result = `Dry run: wrote ${rendered.event} review with ${rendered.comments.length} inline comments to ${file}. Nothing was posted.`;
			} else {
				const existing: unknown = JSON.parse(await gh(["api", "--paginate", "--slurp", `repos/${run.owner}/${run.repo}/pulls/${run.number}/reviews`], 120_000));
				const posted = (Array.isArray(existing) ? existing.flat() : []).some((item: { body?: unknown }) => typeof item?.body === "string" && item.body.includes(MARKER(run.head)));
				if (!posted) {
					const file = join(home, "review-requests", `.payload-${key.replaceAll("/", "-")}-${run.head}.json`);
					mkdirSync(dirname(file), { recursive: true });
					const send = async () => {
						writeFileSync(file, JSON.stringify({ commit_id: run.head, event: rendered.event, body: rendered.body, ...(rendered.comments.length ? { comments: rendered.comments } : {}) }));
						await gh(["api", "--method", "POST", `repos/${run.owner}/${run.repo}/pulls/${run.number}/reviews`, "--input", file]);
					};
					try {
						await send().catch(async (error) => {
							if (!rendered.comments.length) throw error;
							// A comment position that GitHub rejects must not lose the review. Put all comments in the body.
							deps.report(`GitHub rejected inline comments on ${label(run)}; posting them in the body`, error);
							rendered = renderReview(review, run.head, new Map());
							await send();
						});
					} finally {
						rmSync(file, { force: true });
					}
				}
				result = `Posted a ${rendered.event} review on ${run.url} with ${rendered.comments.length} inline comments.`;
			}
			await update(run, (state) => ({ ...(state ?? { requestedAt: Date.now() }), reviewed: run.head }));
			await emitAssistantEvent(ctx.storage, {
				id: `review-${key.replaceAll("/", "-")}-${run.head.slice(0, 12)}`, source: "review-requests", kind: "review_finished", urgency: "digest",
				title: `Reviewed ${label(run)}: ${rendered.event}${run.dryRun ? " (dry run)" : ""}`,
				body: `${review.findings.length} finding${review.findings.length === 1 ? "" : "s"}. ${review.summary}`.slice(0, 600),
				repo: `${run.owner}/${run.repo}`, pr: run.url, paths: changed.map((file) => file.filename),
			}).catch((error) => deps.report("could not tell the assistant about a review", error));
			return { content: result };
		});
	}

	const tool: Tool = {
		name: "review_request_post",
		description: "pr-reviewer only: submit the final structured review. The tool computes the verdict, checks that the PR is open and the head is unchanged, then posts one review (or writes a local report in dry-run mode).",
		input: {
			type: "object",
			properties: {
				findings: {
					type: "array", maxItems: 20, description: "Kept findings only. Empty means no comments.",
					items: {
						type: "object",
						properties: {
							path: { type: "string" }, line: { type: "integer", minimum: 1 }, start_line: { type: "integer", minimum: 1 },
							severity: { type: "string", enum: ["critical", "major", "minor", "nit"] },
							confidence: { type: "string", enum: ["sure", "unsure"] },
							title: { type: "string" }, body: { type: "string", description: "The writer's comment, unchanged" },
						},
						required: ["path", "line", "severity", "confidence", "title", "body"], additionalProperties: false,
					},
				},
				summary: { type: "string", description: "One to three plain sentences for the review body" },
				scores: {
					type: "object",
					properties: Object.fromEntries(["completeness", "correctness", "robustness", "simplicity"].map((name) => [name, {
						type: "object", properties: { score: { type: "integer", minimum: 1, maximum: 10 }, reason: { type: "string" } }, required: ["score", "reason"], additionalProperties: false,
					}])),
					required: ["completeness", "correctness", "robustness", "simplicity"], additionalProperties: false,
				},
			},
			required: ["findings", "summary", "scores"], additionalProperties: false,
		},
		options: { namespace: "shepherd", codemode: false },
		async execute(input, context) {
			const session = await ctx.session.get({ sessionID: context.sessionID });
			const record = session.agent === REVIEWER && !session.parentID ? decodeRecord(await ctx.storage.get(`${SESSION}${session.id}`)) : undefined;
			if (!record) throw new Error("Only a pr-reviewer session that the shepherd started for a PR can post a review.");
			return post(record.run, parseReview(input), context.signal);
		},
	};

	const allowed = (agent: string) => (agent === REVIEWER ? ["shepherd_review_request_post", "shepherd_tell_assistant"] : []);

	// Older tool snapshots and Code Mode calls reach this hook even after the context hook hides a tool.
	function before(event: { agent: string; tool: string }) {
		if (!REVIEW_AGENTS.includes(event.agent)) return;
		if (event.tool === "question" || (event.tool.startsWith("shepherd_") && !allowed(event.agent).includes(event.tool))) throw new ToolError({ message: "Review sessions do not ask the user and use only shepherd.review_request_post." });
	}

	// The review agents get no user questions or lifecycle tools. Each child sees only its own rules.
	async function context(event: SessionContext): Promise<boolean> {
		if (!REVIEW_AGENTS.includes(event.agent)) return false;
		for (const name of Object.keys(event.tools)) if (name === "question" || (name.startsWith("shepherd_") && !allowed(event.agent).includes(name))) delete event.tools[name];
		if (event.agent === "pr-review-writer") for (const name of Object.keys(event.tools)) delete event.tools[name];
		const record = decodeRecord(await ctx.storage.get(`${SESSION}${await deps.root(event.sessionID).catch(() => event.sessionID)}`));
		const rules = event.agent === "pr-review-writer" ? record?.rules.voice : event.agent === REVIEWER ? undefined : record?.rules.review;
		if (rules) event.system.push({ type: "text", text: `${event.agent === "pr-review-writer" ? "Voice rules" : "Review rules"} for this PR:\n\n${rules}` });
		return true;
	}

	// Review sessions never ask the user and never write to GitHub except through the post tool.
	async function guard(event: { sessionID: string; action: string; effect: string; resources: readonly string[]; message?: string }): Promise<boolean> {
		const reason = event.action === "shell" ? event.resources.map(reviewerWrite).find(Boolean) : undefined;
		if (event.effect !== "ask" && !reason) return false;
		const top = await deps.root(event.sessionID).catch(() => undefined);
		if (!top || !decodeRecord(await ctx.storage.get(`${SESSION}${top}`))) return false;
		event.effect = "deny";
		event.message = reason ? `PR shepherd review guard: ${reason} is blocked. A review session writes to GitHub only through shepherd.review_request_post.` : "Review sessions do not ask the user. Skip the action or report it as not checked.";
		return true;
	}

	return { pulse, tool, context, guard, before };
}
