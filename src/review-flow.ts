import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { emitAssistantEvent } from "./assistant-events";
import { AUTOMATED } from "./assistant";
import { isPullRequestURL, label, parsePullRequest } from "./core";
import { serial } from "./lock";
import { idlePath, parseProviderFailure } from "./provider-retry";
import { loadRules } from "./review-policy";
import {
	afterEnd, clonePath, failure, decodeState, inOrgs, MARKER, parseReview, parseSearch, pick, prKey, renderReport, renderReview, REVIEW_AGENTS, REVIEWER,
	reviewerWrite, reviewTask, reportPath, searchQuery, SESSION, settle, STATE, VERDICTS, diffLines, wantsReview, worktreePath,
	type Candidate, type Review, type Run, type State,
} from "./review-requests";
import type { ReviewSettings } from "./settings";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
export type Tool = Parameters<Editor["add"]>[0];
type Rules = { review: string; voice: string };
const AGENTS = fileURLToPath(new URL("../agents", import.meta.url));

// A start that fails before it makes any clone or session. It is not a review failure.
class NotStarted extends Error {}
// The server loads agent files at start. A file added later is missing until OpenCode restarts.
class MissingAgents extends NotStarted {}
class LookupFailed extends NotStarted {}

// A real "not found" is the tagged AgentNotFoundError. Anything else (a timeout, an abort, a
// location that is still loading) says nothing about whether the agent exists.
const notFound = (error: unknown) => typeof error === "object" && error !== null && "_tag" in error && error._tag === "AgentNotFoundError";
const text = (error: unknown) => (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : String(error));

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
	// Wait between agent lookup tries. Tests set 0.
	retryMs?: number;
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
	const prepare = (run: Run, existingTree?: string) => serial("pr-shepherd:review-git", async () => {
		const clone = clonePath(home, run);
		const tree = worktreePath(home, run);
		if (!existsSync(clone)) {
			mkdirSync(dirname(clone), { recursive: true });
			await deps.run("gh", ["repo", "clone", `${run.owner}/${run.repo}`, clone, "--", "--bare", "--filter=blob:none"], home, within(600_000));
		}
		await git(clone, ["fetch", "--quiet", "origin", `+refs/pull/${run.number}/head:refs/shepherd/pull/${run.number}`]);
		await git(clone, ["cat-file", "-e", `${run.head}^{commit}`]).catch(() => { throw new Error(`The PR head moved after the search: ${run.head} is not in the fetched branch. The next pulse tries again.`); });
		await git(clone, ["fetch", "--quiet", "origin", run.base]).catch(() => {});
		if (existingTree) {
			await git(existingTree, ["checkout", "--detach", run.head]);
			return existingTree;
		}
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
		const provider = outcome === "failed" && !busy
			? await deps.run("opencode", ["api", "get", idlePath(running.session)], home, within(15_000)).then(parseProviderFailure, () => undefined)
			: undefined;
		await update(running.run, (state) => state && afterEnd(state, outcome, provider));
	}

	// Asks the plugin API three times, then the local `opencode api` command. Only a not-found answer means missing.
	type Model = Awaited<ReturnType<typeof ctx.agent.get>>["data"]["model"];
	async function exists(agentID: string): Promise<{ model?: Model } | false> {
		let last: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				return { model: (await ctx.agent.get({ agentID, location: { directory: home } })).data.model };
			} catch (error) {
				if (notFound(error)) return false;
				last = error;
				if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, deps.retryMs ?? 500));
			}
		}
		try {
			const output = await deps.run("opencode", ["api", "get", `/api/agent/${encodeURIComponent(agentID)}?directory=${encodeURIComponent(home)}`], home, within(15_000));
			const model: Model | undefined = (() => { try { return JSON.parse(output).data?.model; } catch { return undefined; } })();
			return { model };
		} catch (error) {
			if (/\b404\b|AgentNotFoundError/.test(text(error))) return false;
			throw new LookupFailed(`Could not check whether agent ${agentID} exists. The plugin API said: ${text(last)}. The opencode command said: ${text(error)}. No review started and no failure was counted. The next pulse tries again.`);
		}
	}

	async function requireAgents(): Promise<Model | undefined> {
		const missing: string[] = [];
		let model: Model | undefined;
		for (const agentID of REVIEW_AGENTS) {
			const found = await exists(agentID);
			if (!found) missing.push(agentID);
			else if (agentID === REVIEWER) model = found.model;
		}
		if (missing.length) throw new MissingAgents(`Agent not found: ${missing.join(", ")}. Link the file${missing.length > 1 ? "s" : ""} and restart OpenCode: ${missing.map((name) => `ln -s ${join(AGENTS, `${name}.md`)} ~/.config/opencode/agents/${name}.md`).join("; ")}. No review started and no failure was counted.`);
		return model;
	}

	type Options = { dryRun: boolean; full: boolean };
	async function start(candidate: Candidate, state: State, options: Options): Promise<string> {
		const model = await requireAgents();
		// An already reviewed head has no new range, so a repeat review covers the whole PR.
		const last = !options.full && state.reviewed && state.reviewed !== candidate.head ? state.reviewed : undefined;
		const run: Run = { ...candidate, ...(last ? { last } : {}), dryRun: options.dryRun };
		let tree: string | undefined;
		let sessionID: string | undefined;
		try {
			tree = await prepare(run);
			const changed = (await files(run)).map((file) => file.filename);
			const session = await ctx.session.create({ title: `Review ${label(run)}: ${run.title}`, agent: REVIEWER, model, location: { directory: tree } });
			sessionID = session.id;
			// OpenCode V2 has no archive field in its create call. Use the authenticated API command.
			await deps.run("opencode", ["api", "patch", `/api/session/${session.id}`, "--data", JSON.stringify({ archived: true })], home, within(30_000));
			await ctx.storage.set(`${SESSION}${session.id}`, { run, rules: loadRules(cfg.policyDir, run.repo, changed) });
			// The post tool refuses a head that is already recorded as reviewed, so a repeat review clears it first.
			await update(run, (current) => ({ ...(current ?? state), ...(state.reviewed === run.head ? { reviewed: undefined } : {}), running: { session: session.id, at: Date.now(), worktree: tree!, run } }));
			await ctx.session.synthetic({
				sessionID: session.id, text: reviewTask(run, cfg.policyDir), delivery: "queue", resume: true,
				metadata: { source: "pr-shepherd-review", authority: "observation" },
			});
			return session.id;
		} catch (error) {
			if (sessionID) {
				await ctx.session.remove?.({ sessionID }).catch(() => {});
				await ctx.storage.remove(`${SESSION}${sessionID}`);
			}
			if (tree) await cleanup(run, tree);
			await update(run, (current) => {
				const { running, ...rest } = current ?? state;
				return failure({ ...rest, ...(state.reviewed ? { reviewed: state.reviewed } : {}) }, run.head);
			});
			throw error;
		}
	}

	// Starts take turns, so the poller and the start tool cannot both start a review of one PR.
	// Returns undefined when the poller finds the PR no longer wants a review. A forced start never skips.
	const launch = (candidate: Candidate, options: Options & { force: boolean }) => serial("pr-shepherd:review-launch", async () => {
		const state = (await load(candidate)) ?? { requestedAt: Date.now() };
		if (state.running) {
			if (options.force) throw new Error(`A review of ${label(candidate)} is already running in session ${state.running.session}. Wait for it to end.`);
			return undefined;
		}
		if (!options.force && !wantsReview(candidate, state)) return undefined;
		return start(candidate, state, options);
	});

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
				if (await launch(next, { dryRun: cfg.dryRun, full: false, force: false })) return;
			} catch (error) {
				deps.report(`could not start the review of ${label(next)}`, error);
				if (error instanceof NotStarted) return;
			}
		}
	}

	async function post(run: Run, review: Review, abort: AbortSignal, sessionID: string) {
		const key = prKey(run);
		return serial(`pr-shepherd:review-post:${key}`, async () => {
			const state = await load(run);
			if (state?.reviewed === run.head) return { content: `The review of ${run.head.slice(0, 7)} is already recorded. Stop.` };
			if (state?.running?.session !== sessionID || state.running.run.head !== run.head || state.running.run.base !== run.base) throw new Error("The review round is no longer current.");
			abort.throwIfAborted();
			// A dry run writes only a local report, so it may review a merged or closed PR at its final head.
			if (!run.dryRun) {
				const view: { state?: unknown; headRefOid?: unknown; baseRefOid?: unknown } = JSON.parse(await gh(["pr", "view", run.url, "--json", "state,headRefOid,baseRefOid"]));
				if (view.state !== "OPEN") throw new Error(`${label(run)} is no longer open. Nothing was posted.`);
				if (view.headRefOid !== run.head || view.baseRefOid !== run.base) {
					if (typeof view.headRefOid !== "string" || typeof view.baseRefOid !== "string") throw new Error("GitHub did not return the current review revision.");
					const running = state.running;
					const next: Run = { ...run, head: view.headRefOid, base: view.baseRefOid, last: undefined };
					const changed = await files(next);
					await prepare(next, running.worktree);
					const incremental = next.base === run.base && await git(running.worktree, ["merge-base", "--is-ancestor", run.head, next.head]).then(() => true, () => false);
					await ctx.storage.set(`${SESSION}${sessionID}`, { run: next, rules: loadRules(cfg.policyDir, next.repo, changed.map((file) => file.filename)) });
					await update(run, (current) => current && { ...current, running: { ...running, run: next, at: Date.now() } });
					const guidance = incremental
						? `Review the delta from ${run.head} to ${next.head} first. If broad, review the full PR. Otherwise, carry forward unaffected evidence and recheck any earlier finding or coverage affected by the delta. Score and decide on the whole PR.`
						: "The base changed or the previous head is no longer an ancestor. Review the full PR again.";
					return { content: `Nothing posted. Continue in this session with a fresh review round before calling the post tool again.\n\n${reviewTask(next, cfg.policyDir)}\n\n${guidance}` };
				}
			}
			abort.throwIfAborted();
			const changed = await files(run);
			const diff = new Map(changed.map((file) => [file.filename, diffLines(file.patch ?? "")]));
			let rendered = renderReview(review, run.head, diff);
			let result: string;
			let newlyPosted = false;
			if (run.dryRun) {
				const file = reportPath(home, run);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, renderReport(run, rendered, sessionID, review.scores));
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
					newlyPosted = true;
				}
				result = posted
					? `A review of ${run.head.slice(0, 7)} is already on GitHub. It was not posted again.`
					: `Posted a ${rendered.event} review on ${run.url} with ${rendered.comments.length} inline comments.`;
			}
			await update(run, (state) => ({ ...(state ?? { requestedAt: Date.now() }), reviewed: run.head }));
			if ((run.dryRun || newlyPosted) && rendered.event === "REQUEST_CHANGES") await emitAssistantEvent(ctx.storage, {
				id: `review-${key.replaceAll("/", "-")}-${run.head.slice(0, 12)}`, source: "review-requests",
				kind: newlyPosted ? "review_posted" : "review_finished", urgency: newlyPosted ? "urgent" : "digest",
				title: `Reviewed ${label(run)}: ${rendered.event}${run.dryRun ? " (dry run)" : ""}`,
				body: [
					`**${rendered.event.replace("REQUEST_CHANGES", "REQUEST CHANGES")} · ${review.findings.length} finding${review.findings.length === 1 ? "" : "s"} · ${run.url}**`,
					`Session: ${sessionID}`,
					...review.findings.slice(0, 5).map((finding) => `- ${finding.severity}: ${finding.title} (${finding.path}:${finding.line})`),
					...(review.findings.length > 5 ? [`- and ${review.findings.length - 5} more`] : []),
					`- ${review.summary.slice(0, 300)}`,
				].join("\n"),
				repo: `${run.owner}/${run.repo}`, pr: run.url, paths: changed.map((file) => file.filename),
			}).catch((error) => deps.report("could not tell the assistant about a review", error));
			return { content: result };
		});
	}

	const tool: Tool = {
		name: "review_request_post",
		description: "pr-reviewer only: submit the final structured review for the given head and base. If the PR changed, continue reviewing the new revision in this session before submitting again.",
		input: {
			type: "object",
			properties: {
				head: { type: "string", description: "Full SHA of the head reviewed" },
				base: { type: "string", description: "Full SHA of the base reviewed" },
				verdict: { type: "string", enum: [...VERDICTS], description: "Choose APPROVE when satisfied, COMMENT when a material question remains, or REQUEST_CHANGES for a sure major or critical finding. Older submissions may omit this." },
				findings: {
					type: "array", maxItems: 20, description: "Kept findings only. Empty means no inline findings.",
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
				summary: { type: "string", description: "The writer's short review summary, unchanged" },
				scores: {
					type: "object",
					properties: Object.fromEntries(["completeness", "correctness", "robustness", "simplicity"].map((name) => [name, {
						type: "object", properties: { score: { type: "integer", minimum: 1, maximum: 10 }, reason: { type: "string" } }, required: ["score", "reason"], additionalProperties: false,
					}])),
					required: ["completeness", "correctness", "robustness", "simplicity"], additionalProperties: false,
				},
			},
			required: ["head", "base", "findings", "summary", "scores"], additionalProperties: false,
		},
		options: { namespace: "shepherd", codemode: false },
		async execute(input, context) {
			const session = await ctx.session.get({ sessionID: context.sessionID });
			const record = session.agent === REVIEWER && !session.parentID ? decodeRecord(await ctx.storage.get(`${SESSION}${session.id}`)) : undefined;
			if (!record) throw new Error("Only a pr-reviewer session that the shepherd started for a PR can post a review.");
			const revision: { head?: unknown; base?: unknown } = typeof input === "object" && input !== null ? input : {};
			if (revision.head !== record.run.head || revision.base !== record.run.base) throw new Error("Submit only findings for the current review round's head and base.");
			return post(record.run, parseReview(input), context.signal, session.id);
		},
	};

	const allowed = (agent: string) => (agent === REVIEWER ? ["shepherd_review_request_post", "shepherd_tell_assistant"] : []);

	// Older tool snapshots and Code Mode calls reach this hook even after the context hook hides a tool.
	function before(event: { agent: string; tool: string }) {
		if (event.tool === "shepherd_review_request_start" && AUTOMATED.includes(event.agent)) throw new ToolError({ message: "Only the owner's normal session can start a review." });
		if (!REVIEW_AGENTS.includes(event.agent)) return;
		if (event.tool === "question" || (event.tool.startsWith("shepherd_") && !allowed(event.agent).includes(event.tool))) throw new ToolError({ message: "Review sessions do not ask the user and use only shepherd.review_request_post." });
	}

	const startTool: Tool = {
		name: "review_request_start",
		description: "Start a PR review now, even without a review request and for any owner. A dry run can also review a merged or closed PR at its final head. Returns the review session ID. Only from the owner's normal chat.",
		input: {
			type: "object",
			properties: {
				pr: { type: "string", description: "Full pull request URL" },
				dryRun: { type: "boolean", description: "true: write a local report and post nothing. Default: the configured setting. A configured dry run cannot be turned off here." },
				full: { type: "boolean", description: "true: review the whole PR, not only the commits since the last review" },
			},
			required: ["pr"], additionalProperties: false,
		},
		options: { namespace: "shepherd", codemode: true },
		async execute(input, context) {
			const raw: { pr?: unknown; dryRun?: unknown; full?: unknown } = typeof input === "object" && input !== null ? input : {};
			if (typeof raw.pr !== "string" || !isPullRequestURL(raw.pr.trim())) throw new Error("pr must be a full pull request URL, such as https://github.com/owner/repo/pull/1");
			for (const flag of [raw.dryRun, raw.full]) if (flag !== undefined && typeof flag !== "boolean") throw new Error("dryRun and full must be true or false");
			const session = await ctx.session.get({ sessionID: context.sessionID });
			if (session.parentID || AUTOMATED.includes(session.agent ?? "")) throw new Error("Only the owner's normal top-level session can start a review.");
			const output = await gh(["pr", "view", raw.pr.trim(), "--json", "url,title,state,headRefOid,baseRefOid"]);
			const view: { headRefOid?: unknown; baseRefOid?: unknown; state?: unknown } = JSON.parse(output);
			const found = parsePullRequest(output);
			const dryRun = raw.dryRun === true || cfg.dryRun;
			if (typeof view.headRefOid !== "string" || typeof view.baseRefOid !== "string") throw new Error(`GitHub returned no head for ${label(found)}.`);
			if (view.state !== "OPEN" && !(dryRun && (view.state === "MERGED" || view.state === "CLOSED"))) throw new Error(`${label(found)} is not open. Only a dry run can review a merged or closed PR.`);
			await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: "shepherd.review_request_start", resources: [found.url], source: { type: "tool", messageID: context.messageID, id: context.id } });
			const candidate: Candidate = { ...found, head: view.headRefOid, base: view.baseRefOid };
			const id = await launch(candidate, { dryRun, full: raw.full === true, force: true });
			if (!id) throw new Error(`Could not start a review of ${label(found)}.`);
			return { content: `Started review session ${id} for ${label(found)} at ${candidate.head.slice(0, 7)}.${dryRun ? ` Dry run: the report will be written to ${reportPath(home, candidate)}. Nothing is posted.` : " It posts one review to GitHub when it finishes."}` };
		},
	};

	// The review agents get no user questions or lifecycle tools.
	async function context(event: SessionContext): Promise<boolean> {
		if (!REVIEW_AGENTS.includes(event.agent)) return false;
		for (const name of Object.keys(event.tools)) if (name === "question" || (name.startsWith("shepherd_") && !allowed(event.agent).includes(name))) delete event.tools[name];
		if (event.agent === "pr-review-writer") for (const name of Object.keys(event.tools)) delete event.tools[name];
		const record = decodeRecord(await ctx.storage.get(`${SESSION}${await deps.root(event.sessionID).catch(() => event.sessionID)}`));
		if (event.agent !== "pr-review-writer" && record?.rules.review) event.system.push({ type: "text", text: `Review rules for this PR:\n\n${record.rules.review}` });
		if ((event.agent === REVIEWER || event.agent === "pr-review-writer") && record?.rules.voice) event.system.push({ type: "text", text: `Voice rules for this PR:\n\n${record.rules.voice}` });
		return true;
	}

	// Auto-approve review permissions that would prompt. GitHub writes still go through the post tool.
	async function guard(event: { sessionID: string; agent?: string; action: string; effect: string; resources: readonly string[]; message?: string }): Promise<boolean> {
		const reason = event.action === "shell" ? event.resources.map(reviewerWrite).find(Boolean) : undefined;
		if (event.effect !== "ask" && !reason) return false;
		if (!event.agent || !REVIEW_AGENTS.includes(event.agent)) {
			const top = await deps.root(event.sessionID).catch(() => undefined);
			if (!top || !decodeRecord(await ctx.storage.get(`${SESSION}${top}`))) return false;
		}
		if (!reason) {
			event.effect = "allow";
			return false; // Keep evaluating the shared Shepherd guards.
		}
		event.effect = "deny";
		event.message = `PR shepherd review guard: ${reason} is blocked. A review session writes to GitHub only through shepherd.review_request_post.`;
		return true;
	}

	return { pulse, tool, startTool, context, guard, before };
}
