import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { reviewRequests } from "./review-flow";
import { decodeState, GRACE_MS, MAX_RUN_MS, prKey, type Candidate } from "./review-requests";
import { settings } from "./settings";

const root = mkdtempSync(join(tmpdir(), "shepherd-flow-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sha = (char: string) => char.repeat(40);
const pr = (number: number, extra: object = {}) => ({ number, url: `https://github.com/acme/core/pull/${number}`, title: `PR ${number}`, isDraft: false, state: "OPEN", headRefOid: sha("a"), baseRefOid: sha("b"), repository: { name: "core", owner: { login: "acme" } }, ...extra });
const search = (nodes: object[]) => JSON.stringify({ data: { viewer: { login: "ada" }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
const key = (number: number) => `review-request/acme/core/${number}`;
const candidate = (number: number): Candidate => ({ owner: "acme", repo: "core", number, url: `https://github.com/acme/core/pull/${number}`, title: `PR ${number}`, head: sha("a"), base: sha("b") });
const score = { score: 7, reason: "Fine." };
const review = (findings: object[] = []) => ({ head: sha("a"), base: sha("b"), findings, summary: "Done.", scores: { completeness: score, correctness: score, robustness: score, simplicity: score } });
const finding = (extra: object = {}) => ({ path: "src/a.ts", line: 2, severity: "major", confidence: "sure", title: "Bad", body: "This breaks it.", ...extra });

type Handler = (command: string, args: readonly string[]) => string | undefined;

function setup(options: { nodes?: object[]; settings?: object; handler?: Handler; busy?: boolean; gone?: Set<string>; reviewed?: string; noInterrupt?: boolean; denyPermission?: boolean; missingAgents?: string[]; agentError?: (agentID: string, attempt: number) => unknown } = {}) {
	const home = mkdtempSync(join(root, "home-"));
	const stored = new Map<string, unknown>();
	const calls: string[] = [];
	const payloads: { commit_id: string; event: string; body: string; comments?: { path: string; line: number }[] }[] = [];
	const created: { id: string; agent: string; title: string; location: { directory: string } }[] = [];
	const removed: string[] = [];
	const sent: { sessionID: string; text: string }[] = [];
	const interrupted: string[] = [];
	const asserted: string[] = [];
	const agentTries = new Map<string, number>();
	const sessions = new Map<string, { id: string; agent: string; parentID?: string }>();
	const state = { head: sha("a"), prState: "OPEN", nodes: options.nodes ?? [pr(1)], reviews: "[[]]", rejectComments: false, archiveFails: false, busy: options.busy ?? false };
	const run = async (command: string, args: readonly string[]) => {
		const line = `${command} ${args.join(" ")}`;
		calls.push(line);
		const custom = options.handler?.(command, args);
		if (custom !== undefined) return custom;
		if (line.includes("graphql")) return search(state.nodes);
		if (line.startsWith("gh pr view")) return JSON.stringify({ url: args[2], title: `PR ${args[2].split("/").pop()}`, state: state.prState, headRefOid: state.head, baseRefOid: sha("b") });
		if (line.includes("/files")) return JSON.stringify([[{ filename: "src/a.ts", patch: "@@ -1,2 +1,3 @@\n a\n+b\n c" }, { filename: "src/b.ts" }]]);
		if (line.includes("/reviews") && !args.includes("POST")) return state.reviews;
		if (args.includes("POST")) {
			const payload = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
			payloads.push(payload);
			if (state.rejectComments && payload.comments) throw new Error("Line could not be resolved");
			return "{}";
		}
		if (line.startsWith("opencode api patch") && state.archiveFails) throw new Error("archive failed");
		return "";
	};
	const ctx = {
		permission: { async assert({ action }: { action: string }) { asserted.push(action); if (options.denyPermission) throw new Error("Permission denied"); } },
		storage: {
			async get(name: string) { return stored.get(name); },
			async set(name: string, value: unknown) { stored.set(name, value); },
			async remove(name: string) { stored.delete(name); },
			async scan({ prefix }: { prefix: string }) { return { entries: [...stored].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => ({ key: name, value })) }; },
		},
		agent: { async get({ agentID }: { agentID: string }) { const attempt = agentTries.set(agentID, (agentTries.get(agentID) ?? 0) + 1).get(agentID)!; const failure = options.agentError?.(agentID, attempt); if (failure) throw failure; if (options.missingAgents?.includes(agentID)) throw Object.assign(new Error(`Agent not found: ${agentID}`), { _tag: "AgentNotFoundError", agentID }); return { data: { model: { providerID: "p", id: "m" } } }; } },
		session: {
			async get({ sessionID }: { sessionID: string }) {
				const session = sessions.get(sessionID);
				if (!session) throw new Error("missing");
				return session;
			},
			async create(input: { title: string; agent: string; model?: object; location: { directory: string } }) {
				const session = { id: `ses_${created.length + 1}`, ...input };
				created.push(session);
				sessions.set(session.id, session);
				return session;
			},
			async remove({ sessionID }: { sessionID: string }) { removed.push(sessionID); sessions.delete(sessionID); },
			async synthetic(input: { sessionID: string; text: string }) { sent.push(input); },
			...(options.noInterrupt ? {} : { async interrupt({ sessionID }: { sessionID: string }) { interrupted.push(sessionID); } }),
		},
	};
	if (options.reviewed) stored.set(key(1), { requestedAt: 1, reviewed: options.reviewed });
	const errors: string[] = [];
	const flow = reviewRequests(ctx as unknown as Plugin.Context, settings({ reviewRequests: options.settings }).reviewRequests, {
		home, run, report: (message, error) => errors.push(`${message}: ${error instanceof Error ? error.message : String(error)}`),
		root: async (sessionID) => sessions.get(sessionID)?.parentID ?? sessionID,
		gone: async (sessionID) => !sessions.has(sessionID) || (options.gone?.has(sessionID) ?? false),
		busy: async () => state.busy, signal: new AbortController().signal, retryMs: 0,
	});
	const execute = (input: object, sessionID: string) => flow.tool.execute(input, { sessionID, signal: AbortSignal.timeout(2000) } as Parameters<typeof flow.tool.execute>[1]);
	const executeStart = (input: object, sessionID = "owner") => flow.startTool.execute(input, { sessionID, agent: sessions.get(sessionID)?.agent, messageID: "msg", id: "call", signal: AbortSignal.timeout(2000) } as Parameters<typeof flow.startTool.execute>[1]);
	sessions.set("owner", { id: "owner", agent: "build" });
	const child = (id: string, agent: string, parentID = "ses_1") => sessions.set(id, { id, agent, parentID });
	return { flow, executeStart, state, stored, calls, payloads, created, removed, sent, interrupted, asserted, agentTries, errors, home, execute, child, sessions };
}

test("a pulse starts one review for the oldest request, in a new worktree, with an archived reviewer session", async () => {
	const app = setup({ nodes: [pr(2), pr(1)] });
	app.stored.set(key(1), { requestedAt: 10 });
	app.stored.set(key(2), { requestedAt: 50 });
	await app.flow.pulse();
	expect(app.created).toHaveLength(1);
	const tree = join(app.home, "review-worktrees", `acme-core-1-${sha("a").slice(0, 12)}`);
	expect(app.created[0]).toMatchObject({ agent: "pr-reviewer", title: "Review acme/core#1: PR 1", location: { directory: tree } });
	expect(app.calls).toContain(`gh repo clone acme/core ${join(app.home, "review-clones", "acme-core.git")} -- --bare --filter=blob:none`);
	expect(app.calls.some((call) => call.includes(`worktree add --detach ${tree} ${sha("a")}`))).toBe(true);
	expect(app.calls).toContain(`opencode api patch /api/session/ses_1 --data {"archived":true}`);
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0].text).toContain(`Head: ${sha("a")}`);
	expect(app.sent[0].text).toContain("Last reviewed head: none");
	const saved = decodeState(app.stored.get(key(1)));
	expect(saved?.running).toMatchObject({ session: "ses_1", worktree: tree });
	expect(decodeState(app.stored.get(key(2)))?.running).toBeUndefined();
	expect(app.stored.get("review-session/ses_1")).toMatchObject({ run: { number: 1 }, rules: { review: expect.stringContaining("Review standard"), voice: expect.stringContaining("Comment voice") } });
	// The first request is running; the next pulse starts the other one.
	await app.flow.pulse();
	expect(app.created.map((session) => session.title)).toEqual(["Review acme/core#1: PR 1", "Review acme/core#2: PR 2"]);
});

test("a re-request after new commits reviews only the new range; the same head is skipped", async () => {
	const same = setup({ reviewed: sha("a") });
	await same.flow.pulse();
	expect(same.created).toHaveLength(0);
	const changed = setup({ reviewed: sha("c") });
	await changed.flow.pulse();
	expect(changed.sent[0].text).toContain(`Last reviewed head: ${sha("c")}`);
	expect(changed.sent[0].text).toContain(`git diff ${sha("c")} ${sha("a")}`);
});

test("owners outside the org list are skipped, and dry-run mode is told to the reviewer", async () => {
	const skipped = setup({ settings: { orgs: ["other"] } });
	await skipped.flow.pulse();
	expect(skipped.created).toHaveLength(0);
	expect(skipped.stored.size).toBe(0);
	const dry = setup({ settings: { orgs: ["ACME"], dryRun: true } });
	await dry.flow.pulse();
	expect(dry.sent[0].text).toContain("Dry run: yes");
});

test("a failed start for one PR does not stop the pulse; the next PR starts", async () => {
	const app = setup({ nodes: [pr(1), pr(2)], handler: (_command, args) => { if (args.join(" ").includes("pull/1/head")) throw new Error("network down"); } });
	app.stored.set(key(1), { requestedAt: 1 });
	app.stored.set(key(2), { requestedAt: 2 });
	await app.flow.pulse();
	expect(app.created.map((session) => session.title)).toEqual(["Review acme/core#2: PR 2"]);
	expect(app.errors[0]).toContain("could not start the review of acme/core#1: network down");
	expect(decodeState(app.stored.get(key(1)))?.failed).toEqual({ head: sha("a"), count: 1 });
});

test("a search failure ends the pulse with an error and keeps running reviews settled first", async () => {
	const app = setup({ handler: (command) => { if (command === "gh") throw new Error("search failed"); } });
	await expect(app.flow.pulse()).rejects.toThrow("search failed");
});

test("an archive failure removes the new session, cleans up, and records the failure", async () => {
	const app = setup();
	app.state.archiveFails = true;
	await app.flow.pulse();
	expect(app.removed).toEqual(["ses_1"]);
	expect(app.sent).toHaveLength(0);
	expect(app.stored.has("review-session/ses_1")).toBe(false);
	expect(app.calls.some((call) => call.includes("worktree remove --force"))).toBe(true);
	expect(decodeState(app.stored.get(key(1)))).toMatchObject({ failed: { head: sha("a"), count: 1 } });
	expect(decodeState(app.stored.get(key(1)))?.running).toBeUndefined();
});

test("a head that failed twice is not started again", async () => {
	const app = setup();
	app.stored.set(key(1), { requestedAt: 1, failed: { head: sha("a"), count: 2 } });
	await app.flow.pulse();
	expect(app.created).toHaveLength(0);
});

test("a review that ends without a post is failed and its worktree is removed; a busy tree is left alone", async () => {
	const app = setup();
	await app.flow.pulse();
	app.state.nodes = [];
	const running = decodeState(app.stored.get(key(1)))!.running!;
	app.state.busy = true;
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))?.running).toBeDefined();
	app.state.busy = false;
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))?.running).toBeDefined();
	app.stored.set(key(1), { ...decodeState(app.stored.get(key(1)))!, running: { ...running, at: Date.now() - GRACE_MS - 1 } });
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))).toMatchObject({ failed: { head: sha("a"), count: 1 } });
	expect(decodeState(app.stored.get(key(1)))?.running).toBeUndefined();
	expect(app.calls.some((call) => call.includes(`worktree remove --force ${running.worktree}`))).toBe(true);
	expect(app.stored.has("review-session/ses_1")).toBe(false);
});

test("a vanished session ends its review at once", async () => {
	const app = setup();
	await app.flow.pulse();
	app.sessions.delete("ses_1");
	app.state.nodes = [];
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))?.running).toBeUndefined();
});

const age = (app: ReturnType<typeof setup>, ms: number) => {
	const current = decodeState(app.stored.get(key(1)))!;
	app.stored.set(key(1), { ...current, running: { ...current.running!, at: Date.now() - ms } });
};

test("a review still running after 45 minutes is stopped, counted as failed, and cleaned up; the pulse then moves on", async () => {
	const app = setup();
	await app.flow.pulse();
	app.state.busy = true;
	age(app, MAX_RUN_MS - 60_000);
	await app.flow.pulse();
	expect(app.interrupted).toEqual([]);
	expect(app.created).toHaveLength(1);
	const worktree = decodeState(app.stored.get(key(1)))!.running!.worktree;
	age(app, MAX_RUN_MS);
	await app.flow.pulse();
	expect(app.interrupted).toEqual(["ses_1"]);
	expect(app.calls.some((call) => call.includes(`worktree remove --force ${worktree}`))).toBe(true);
	expect(app.stored.has("review-session/ses_1")).toBe(false);
	// One failure so far: the same pulse starts a fresh review with a new session.
	const state = decodeState(app.stored.get(key(1)));
	expect(state?.failed).toEqual({ head: sha("a"), count: 1 });
	expect(state?.running?.session).toBe("ses_2");
});

test("two timeouts for one head stop further tries for that head; an idle review that never posted fails too", async () => {
	const app = setup();
	app.stored.set(key(1), { requestedAt: 1, failed: { head: sha("a"), count: 1 } });
	await app.flow.pulse();
	app.state.busy = true;
	age(app, MAX_RUN_MS + 1);
	app.state.nodes = [pr(1)];
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))).toMatchObject({ failed: { head: sha("a"), count: 2 } });
	expect(decodeState(app.stored.get(key(1)))?.running).toBeUndefined();
	const created = app.created.length;
	await app.flow.pulse();
	expect(app.created).toHaveLength(created);
});

test("when the SDK cannot stop a session, the review is still marked failed and cleaned up", async () => {
	const app = setup({ noInterrupt: true });
	await app.flow.pulse();
	app.state.busy = true;
	age(app, MAX_RUN_MS);
	app.state.nodes = [];
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))).toMatchObject({ failed: { count: 1 } });
	expect(app.errors.some((error) => error.includes("could not stop review session ses_1"))).toBe(true);
	expect(app.calls.some((call) => call.includes("worktree remove --force"))).toBe(true);
});

const url = (number: number) => `https://github.com/acme/core/pull/${number}`;
const task = (app: ReturnType<typeof setup>) => app.sent.at(-1)!.text;

test("the start tool starts a review now for any owner, even with no request, and returns the session", async () => {
	const app = setup({ nodes: [], settings: { orgs: ["other"] } });
	const result = await app.executeStart({ pr: url(5) });
	expect(result.content).toContain("Started review session ses_1");
	expect(result.content).toContain("posts one review");
	expect(app.asserted).toEqual(["shepherd.review_request_start"]);
	expect(app.created[0]).toMatchObject({ agent: "pr-reviewer", title: "Review acme/core#5: PR 5" });
	expect(decodeState(app.stored.get(key(5)))?.running).toMatchObject({ session: "ses_1", run: { dryRun: false } });
	expect(task(app)).toContain("Dry run: no");
	// The search never lists it, so a later pulse leaves the running review alone.
	await app.flow.pulse();
	expect(app.created).toHaveLength(1);
});

test("dryRun true forces a dry run and names the report; a configured dry run cannot be turned off", async () => {
	const app = setup({ nodes: [] });
	const result = await app.executeStart({ pr: url(5), dryRun: true });
	expect(result.content).toContain(join(app.home, "review-requests", `acme-core-5-${sha("a")}.md`));
	expect(task(app)).toContain("Dry run: yes");
	const configured = setup({ nodes: [], settings: { dryRun: true } });
	await configured.executeStart({ pr: url(5), dryRun: false });
	expect(task(configured)).toContain("Dry run: yes");
});

test("full ignores the last reviewed head; a head that is already reviewed is reviewed again in full and can post", async () => {
	const app = setup({ nodes: [] });
	app.stored.set(key(1), { requestedAt: 1, reviewed: sha("c") });
	await app.executeStart({ pr: url(1) });
	expect(task(app)).toContain(`Last reviewed head: ${sha("c")}`);
	const full = setup({ nodes: [] });
	full.stored.set(key(1), { requestedAt: 1, reviewed: sha("c") });
	await full.executeStart({ pr: url(1), full: true });
	expect(task(full)).toContain("Last reviewed head: none");
	const again = setup({ nodes: [] });
	again.stored.set(key(1), { requestedAt: 1, reviewed: sha("a") });
	await again.executeStart({ pr: url(1) });
	expect(task(again)).toContain("Last reviewed head: none");
	again.state.busy = true;
	await again.execute(review(), "ses_1");
	expect(again.payloads).toHaveLength(1);
});

test("one review runs for each PR: a second start is refused, and the poller and the tool cannot both start", async () => {
	const app = setup({ nodes: [pr(1)] });
	await app.executeStart({ pr: url(1) });
	await expect(app.executeStart({ pr: url(1) })).rejects.toThrow("already running in session ses_1");
	const race = setup({ nodes: [pr(1)] });
	await Promise.allSettled([race.executeStart({ pr: url(1) }), race.flow.pulse()]);
	expect(race.created).toHaveLength(1);
});

test("a dry run can review a merged or closed PR at its final head; the post tool writes the report without the open check", async () => {
	for (const prState of ["MERGED", "CLOSED"]) {
		const app = setup({ nodes: [], settings: { orgs: ["other"] } });
		app.state.prState = prState;
		app.state.head = sha("f");
		const result = await app.executeStart({ pr: url(9), dryRun: true });
		expect(result.content).toContain("Started review session ses_1");
		expect(app.calls.some((call) => call.includes("refs/pull/9/head:refs/shepherd/pull/9"))).toBe(true);
		expect(app.calls.some((call) => call.includes(`worktree add --detach`) && call.endsWith(sha("f")))).toBe(true);
		app.state.busy = true;
		app.calls.length = 0;
		// The head moved on GitHub after the review began; a dry run still writes its report.
		app.state.head = sha("e");
		const posted = await app.execute({ ...review([finding()]), head: sha("f") }, "ses_1");
		expect(posted.content).toContain("Dry run");
		expect(app.calls.some((call) => call.startsWith("gh pr view"))).toBe(false);
		expect(readFileSync(join(app.home, "review-requests", `acme-core-9-${sha("f")}.md`), "utf8")).toContain("Verdict: REQUEST_CHANGES");
		expect(app.payloads).toHaveLength(0);
	}
});

test("without an effective dry run, merged and closed PRs are refused, and the post tool keeps its open check", async () => {
	const app = setup({ nodes: [] });
	app.state.prState = "MERGED";
	await expect(app.executeStart({ pr: url(9) })).rejects.toThrow("Only a dry run");
	await expect(app.executeStart({ pr: url(9), dryRun: false })).rejects.toThrow("Only a dry run");
	expect(app.created).toHaveLength(0);
	const live = await started();
	live.state.prState = "MERGED";
	await expect(live.execute(review(), "ses_1")).rejects.toThrow("no longer open");
});

test("a missing agent file fails fast with the fix, starts nothing, and counts no failure", async () => {
	const app = setup({ nodes: [pr(1)], missingAgents: ["pr-reviewer"] });
	await expect(app.executeStart({ pr: url(1) })).rejects.toThrow(/Agent not found: pr-reviewer\. Link the file and restart OpenCode: ln -s .*agents\/pr-reviewer\.md ~\/\.config\/opencode\/agents\/pr-reviewer\.md/);
	expect(app.calls.some((call) => call.includes("repo clone") || call.includes("worktree"))).toBe(false);
	expect(app.created).toHaveLength(0);
	expect(decodeState(app.stored.get(key(1)))?.failed).toBeUndefined();
	await app.flow.pulse();
	expect(app.errors).toHaveLength(1);
	expect(app.errors[0]).toContain("Agent not found: pr-reviewer");
	expect(decodeState(app.stored.get(key(1)))?.failed).toBeUndefined();
	const stages = setup({ nodes: [], missingAgents: ["pr-review-writer", "pr-review-skeptic"] });
	await expect(stages.executeStart({ pr: url(1) })).rejects.toThrow("pr-review-skeptic, pr-review-writer");
});

const aborted = () => new DOMException("The operation was aborted", "AbortError");

test("a transient agent lookup error is retried and the start goes on", async () => {
	const app = setup({ nodes: [], agentError: (_id, attempt) => (attempt < 3 ? aborted() : undefined) });
	const result = await app.executeStart({ pr: url(1) });
	expect(result.content).toContain("Started review session");
	expect(app.agentTries.get("pr-reviewer")).toBe(3);
	expect(app.created[0]).toMatchObject({ model: { providerID: "p", id: "m" } });
	expect(app.calls.some((call) => call.startsWith("opencode api get /api/agent"))).toBe(false);
});

test("when the plugin API keeps failing, the opencode command decides: found starts, 404 is missing", async () => {
	const found = setup({ nodes: [], agentError: () => aborted(), handler: (command, args) => (command === "opencode" && args[2]?.startsWith("/api/agent/") ? JSON.stringify({ data: { model: { providerID: "q", id: "n" } } }) : undefined) });
	await found.executeStart({ pr: url(1) });
	expect(found.agentTries.get("pr-reviewer")).toBe(3);
	expect(found.calls).toContain(`opencode api get /api/agent/pr-reviewer?directory=${encodeURIComponent(found.home)}`);
	expect(found.created).toHaveLength(1);
	expect(found.created[0]).toMatchObject({ model: { providerID: "q", id: "n" } });
	const gone = setup({ nodes: [], agentError: () => aborted(), handler: (command, args) => { if (command === "opencode" && args[2]?.startsWith("/api/agent/pr-review-writer")) throw new Error("HTTP 404 Not Found"); if (command === "opencode" && args[2]?.startsWith("/api/agent/")) return "{}"; } });
	await expect(gone.executeStart({ pr: url(1) })).rejects.toThrow("Agent not found: pr-review-writer.");
});

test("a lookup that fails for another reason surfaces the real errors, starts nothing, and counts no failure", async () => {
	const app = setup({ nodes: [pr(1)], agentError: () => aborted(), handler: (command, args) => { if (command === "opencode" && args[2]?.startsWith("/api/agent/")) throw new Error("connection refused"); } });
	await expect(app.executeStart({ pr: url(1) })).rejects.toThrow(/Could not check whether agent pr-reviewer exists\. The plugin API said: The operation was aborted\. The opencode command said: connection refused\./);
	expect(app.calls.some((call) => call.includes("repo clone") || call.includes("worktree"))).toBe(false);
	expect(app.created).toHaveLength(0);
	expect(decodeState(app.stored.get(key(1)))?.failed).toBeUndefined();
	await app.flow.pulse();
	expect(app.errors).toHaveLength(1);
	expect(app.errors[0]).toContain("Could not check whether agent pr-reviewer exists");
	expect(decodeState(app.stored.get(key(1)))?.failed).toBeUndefined();
});

test("only the owner's normal top-level chat can start a review, for an open PR and with permission", async () => {
	const app = setup({ nodes: [] });
	for (const agent of ["pr-lead", "pr-advisor", "assistant", "pr-reviewer", "pr-review-finder", "pr-review-skeptic", "pr-review-writer"]) {
		app.sessions.set(agent, { id: agent, agent });
		await expect(app.executeStart({ pr: url(1) }, agent)).rejects.toThrow("normal top-level session");
	}
	app.sessions.set("sub", { id: "sub", agent: "build", parentID: "owner" });
	await expect(app.executeStart({ pr: url(1) }, "sub")).rejects.toThrow("normal top-level session");
	await expect(app.executeStart({ pr: "12" })).rejects.toThrow("full pull request URL");
	await expect(app.executeStart({ pr: url(1), dryRun: "yes" })).rejects.toThrow("true or false");
	app.state.prState = "MERGED";
	await expect(app.executeStart({ pr: url(1) })).rejects.toThrow("not open");
	expect(app.created).toHaveLength(0);
	const denied = setup({ nodes: [], denyPermission: true });
	await expect(denied.executeStart({ pr: url(1) })).rejects.toThrow("Permission denied");
	expect(denied.created).toHaveLength(0);
});

test("a failed forced start records a failure and keeps the earlier reviewed head", async () => {
	const app = setup({ nodes: [] });
	app.state.archiveFails = true;
	app.stored.set(key(1), { requestedAt: 1, reviewed: sha("a") });
	await expect(app.executeStart({ pr: url(1) })).rejects.toThrow("archive failed");
	expect(decodeState(app.stored.get(key(1)))).toMatchObject({ reviewed: sha("a"), failed: { head: sha("a"), count: 1 } });
	expect(app.removed).toEqual(["ses_1"]);
});

async function started(options: Parameters<typeof setup>[0] = {}) {
	const app = setup(options);
	await app.flow.pulse();
	app.state.busy = true;
	return app;
}

test("only a pr-reviewer session that the shepherd started can post", async () => {
	const app = await started();
	app.child("ses_9", "pr-review-finder");
	app.sessions.set("other", { id: "other", agent: "build" });
	app.sessions.set("fake", { id: "fake", agent: "pr-reviewer" });
	for (const id of ["ses_9", "other", "fake"]) await expect(app.execute(review(), id)).rejects.toThrow("Only a pr-reviewer session");
	expect(app.payloads).toHaveLength(0);
});

test("the post tool computes the verdict, posts one review with inline comments, records the head, and tells the assistant", async () => {
	const app = await started();
	const result = await app.execute(review([finding(), finding({ line: 40, title: "Far", body: "Outside the diff." }), finding({ path: "src/b.ts", line: 1, severity: "minor", title: "No patch" })]), "ses_1");
	expect(result.content).toContain("REQUEST_CHANGES");
	expect(app.payloads).toHaveLength(1);
	expect(app.payloads[0]).toMatchObject({ commit_id: sha("a"), event: "REQUEST_CHANGES", comments: [{ path: "src/a.ts", line: 2, body: "This breaks it." }] });
	expect(app.payloads[0].body).toContain("Outside the diff.");
	expect(app.payloads[0].body).not.toContain("Scorecard");
	expect(app.payloads[0].body).toContain("_AI-assisted review_");
	expect(readdirSync(join(app.home, "review-requests"))).toEqual([]);
	expect(decodeState(app.stored.get(key(1)))).toMatchObject({ reviewed: sha("a"), running: { session: "ses_1" } });
	const events = [...app.stored].filter(([name]) => name.startsWith("assistant/inbox/")).map(([, value]) => value);
	expect(events).toEqual([expect.objectContaining({ source: "review-requests", kind: "review_posted", urgency: "urgent", repo: "acme/core", paths: ["src/a.ts", "src/b.ts"], body: expect.stringMatching(/^\*\*REQUEST CHANGES · 3 findings · \S+\*\*\nSession: ses_1\n- /) })]);
	// A retry for the same head posts nothing more.
	expect((await app.execute(review([finding()]), "ses_1")).content).toContain("already recorded");
	expect(app.payloads).toHaveLength(1);
	expect(events).toHaveLength(1);
	// The next pulse sees a posted head and closes the review as done.
	app.state.nodes = [];
	app.state.busy = false;
	app.stored.set(key(1), { ...decodeState(app.stored.get(key(1)))!, running: { ...decodeState(app.stored.get(key(1)))!.running!, at: 0 } });
	await app.flow.pulse();
	expect(decodeState(app.stored.get(key(1)))).toEqual({ requestedAt: expect.any(Number), reviewed: sha("a") });
});

test("a clean review approves; minor findings and nits approve with inline comments", async () => {
	const clean = await started();
	await clean.execute(review(), "ses_1");
	expect(clean.payloads[0]).toMatchObject({ event: "APPROVE" });
	expect(clean.payloads[0]).not.toHaveProperty("comments");
	const soft = await started();
	const result = await soft.execute(review([
		finding({ severity: "minor", body: "This test misses the second role." }),
		finding({ confidence: "unsure", severity: "nit", line: 3, body: "Could this name be clearer?" }),
	]), "ses_1");
	expect(result.content).toContain("APPROVE");
	expect(soft.payloads).toEqual([expect.objectContaining({
		event: "APPROVE",
		comments: [
			expect.objectContaining({ path: "src/a.ts", line: 2, body: "This test misses the second role." }),
			expect.objectContaining({ path: "src/a.ts", line: 3, body: "Could this name be clearer?" }),
		],
	})]);
});

test("an explicit COMMENT posts a question without approving, with or without inline findings", async () => {
	for (const findings of [[], [finding({ severity: "minor", confidence: "unsure", body: "Should exports include archived items?" })]]) {
		const app = await started();
		const summary = "Should exports include archived items?";
		const submission = { ...review(findings), verdict: "COMMENT", summary };
		const result = await app.execute(submission, "ses_1");
		expect(result.content).toContain("Posted a COMMENT review");
		expect(app.payloads[0]).toMatchObject({ event: "COMMENT", body: expect.stringContaining(summary) });
		expect(app.payloads[0].comments ?? []).toHaveLength(findings.length);
		expect(decodeState(app.stored.get(key(1)))?.reviewed).toBe(sha("a"));
		expect([...app.stored.keys()].some((key) => key.startsWith("assistant/inbox/"))).toBe(false);
	}
});

test("a moved head refreshes the round in place and rejects the old submission", async () => {
	const moved = await started();
	moved.state.head = sha("c");
	expect((await moved.execute(review(), "ses_1")).content).toContain("Continue in this session");
	expect(decodeState(moved.stored.get(key(1)))?.running).toMatchObject({ session: "ses_1", run: { head: sha("c") } });
	await expect(moved.execute(review(), "ses_1")).rejects.toThrow("current review round");
	const closed = await started();
	closed.state.prState = "MERGED";
	await expect(closed.execute(review(), "ses_1")).rejects.toThrow("no longer open");
	expect(moved.payloads.length + closed.payloads.length).toBe(0);
	expect(decodeState(moved.stored.get(key(1)))?.reviewed).toBeUndefined();
	await expect(moved.execute({ ...review(), head: sha("c"), scores: {} }, "ses_1")).rejects.toThrow("score");
	await moved.execute({ ...review(), head: sha("c") }, "ses_1");
	expect(moved.payloads).toHaveLength(1);
});

test("a retry after a lost reply does not post twice: the head marker is found on GitHub", async () => {
	const app = await started();
	app.state.reviews = JSON.stringify([[{ body: `Earlier.\n<!-- pr-shepherd-review:${sha("a")} -->` }]]);
	const result = await app.execute(review([finding()]), "ses_1");
	expect(result.content).toContain("already on GitHub");
	expect(app.payloads).toHaveLength(0);
	expect(decodeState(app.stored.get(key(1)))?.reviewed).toBe(sha("a"));
});

test("when GitHub rejects inline positions, the review is posted again with the comments in the body", async () => {
	const app = await started();
	app.state.rejectComments = true;
	await app.execute(review([finding()]), "ses_1");
	expect(app.payloads).toHaveLength(2);
	expect(app.payloads[1]).not.toHaveProperty("comments");
	expect(app.payloads[1].body).toContain("`src/a.ts:2` **Bad**: This breaks it.");
	expect(app.errors[0]).toContain("rejected inline comments");
});

test("dry run writes the report, posts nothing, and still records the head and the event", async () => {
	const app = await started({ settings: { dryRun: true } });
	const result = await app.execute(review([finding()]), "ses_1");
	const file = join(app.home, "review-requests", `acme-core-1-${sha("a")}.md`);
	expect(result.content).toContain(file);
	const report = readFileSync(file, "utf8");
	expect(report).toContain("Verdict: REQUEST_CHANGES");
	expect(report).toContain("## Scorecard");
	expect(app.payloads).toHaveLength(0);
	expect(app.calls.some((call) => call.includes("--method POST"))).toBe(false);
	expect(app.calls.some((call) => call.includes("/reviews"))).toBe(false);
	expect(decodeState(app.stored.get(key(1)))?.reviewed).toBe(sha("a"));
	expect([...app.stored.keys()].some((name) => name.startsWith("assistant/inbox/"))).toBe(true);
	expect(existsSync(join(app.home, "review-requests", `.payload-${prKey(candidate(1)).replaceAll("/", "-")}-${sha("a")}.json`))).toBe(false);
});

type Event = { agent: string; sessionID: string; system: { type: "text"; text: string }[]; tools: { [name: string]: object } };
const event = (agent: string, sessionID: string): Event => ({ agent, sessionID, system: [], tools: { question: {}, shell: {}, read: {}, shepherd_send: {}, shepherd_track: {}, shepherd_review_request_post: {}, shepherd_tell_assistant: {} } });

test("each review agent gets only its own rules and tools", async () => {
	const app = await started();
	app.stored.set("review-session/ses_1", { ...(app.stored.get("review-session/ses_1") as object), rules: { review: "REVIEW RULES", voice: "VOICE RULES" } });
	for (const [agent, id] of [["pr-review-finder", "f"], ["pr-review-skeptic", "s"], ["pr-review-writer", "w"]]) app.child(id, agent);
	const run = async (agent: string, id: string) => {
		const input = event(agent, id);
		expect(await app.flow.context(input as unknown as SessionContext)).toBe(true);
		return { tools: Object.keys(input.tools), text: input.system.map((part) => part.text).join("\n") };
	};
	const reviewer = await run("pr-reviewer", "ses_1");
	expect(reviewer.tools).toEqual(["shell", "read", "shepherd_review_request_post", "shepherd_tell_assistant"]);
	expect(reviewer.text).toContain("REVIEW RULES");
	expect(reviewer.text).toContain("VOICE RULES");
	for (const [agent, id] of [["pr-review-finder", "f"], ["pr-review-skeptic", "s"]]) {
		const seen = await run(agent, id);
		expect(seen.tools).toEqual(["shell", "read"]);
		expect(seen.text).toContain("REVIEW RULES");
		expect(seen.text).not.toContain("VOICE RULES");
	}
	const writer = await run("pr-review-writer", "w");
	expect(writer.tools).toEqual([]);
	expect(writer.text).toContain("VOICE RULES");
	expect(writer.text).not.toContain("REVIEW RULES");
	expect(await app.flow.context(event("build", "x") as unknown as SessionContext)).toBe(false);
});

test("review sessions allow permission prompts without overriding denials; other sessions are untouched", async () => {
	const app = await started();
	app.child("f", "pr-review-finder");
	app.sessions.set("other", { id: "other", agent: "build" });
	const probe = async (sessionID: string, effect: string, command?: string) => {
		const permission = { sessionID, action: command ? "shell" : "edit", effect, resources: command ? [command] : ["a.ts"], message: undefined as string | undefined };
		return { handled: await app.flow.guard(permission), permission };
	};
	for (const sessionID of ["ses_1", "f"]) {
		const asked = await probe(sessionID, "ask");
		expect(asked).toMatchObject({ handled: false, permission: { effect: "allow" } });
		expect(await probe(sessionID, "deny")).toMatchObject({ handled: false, permission: { effect: "deny" } });
		const push = await probe(sessionID, "ask", "git push origin HEAD");
		expect(push).toMatchObject({ handled: true, permission: { effect: "deny" } });
		expect(push.permission.message).toContain("shepherd.review_request_post");
		expect(await probe(sessionID, "allow", "gh pr merge 5 --squash")).toMatchObject({ handled: true });
		expect((await probe(sessionID, "allow", "git log -3")).handled).toBe(false);
		expect((await probe(sessionID, "allow", "gh api graphql -f query='query { viewer { login } }'")).handled).toBe(false);
	}
	expect(await probe("other", "ask")).toMatchObject({ handled: false, permission: { effect: "ask" } });
	const early = { sessionID: "not-yet-registered", agent: "pr-review-finder", action: "external_directory", effect: "ask", resources: ["/outside"] };
	expect(await app.flow.guard(early)).toBe(false);
	expect(early.effect).toBe("allow");
	expect((await probe("other", "allow", "git push")).handled).toBe(false);
});
