import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { planning } from "./planning";
import type { Tracked } from "./core";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
const entry: Tracked = {
	pr: { owner: "acme", repo: "app", number: 1, url: "https://github.com/acme/app/pull/1", title: "fix: retry" },
	sessionID: "lead", origin: "origin", trackedAt: "2026-12-03",
};
const step = (tool = "shell", input: object = { command: "bun test" }) => ({
	tool, inputJSON: JSON.stringify(input), expected: "Tests pass.", stopWhen: "Any test fails.",
});
async function fixture() {
	const stored = new Map<string, unknown>();
	const tools = new Map<string, Tool>();
	const sessions = [
		{ id: "lead", agent: "pr-lead" },
		{ id: "planner", agent: "pr-planner", parentID: "lead" },
		{ id: "other", agent: "pr-planner", parentID: "lead" },
		{ id: "advisor", agent: "pr-advisor", parentID: "lead" },
		{ id: "foreign", agent: "pr-planner", parentID: "other-lead" },
	].map((session) => ({ ...session, location: { directory: "/repo" }, time: { created: Date.now(), updated: Date.now() } }));
	let revision = { state: "OPEN", head: "a".repeat(40), base: "b".repeat(40) };
	let unavailable = false;
	let lookupFailure = false;
	let workspaceFailure: string | undefined;
	let moveFailure: string | undefined;
	let queuedDirectory: string | undefined;
	const moves: string[] = [];
	const active = new Set<string>();
	const ctx = {
		storage: {
			async get(key: string) { return stored.get(key); },
			async set(key: string, value: unknown) { stored.set(key, structuredClone(value)); },
		},
		session: { async get({ sessionID }: { sessionID: string }) {
			if (lookupFailure && sessionID === "planner") throw new Error("Session service unavailable");
			const session = sessions.find((item) => item.id === sessionID);
			if (!session) throw Object.assign(new Error("not found"), { _tag: "Session.NotFoundError" });
			return session;
		}, async move({ sessionID, directory }: { sessionID: string; directory: string }) {
			expect(sessionID).toBe("lead");
			moves.push(directory);
			if (moveFailure) throw new Error(moveFailure);
			queuedDirectory = directory;
		} },
		tool: { async transform(fn: (editor: Pick<Editor, "add">) => void) { fn({ add(tool) { tools.set(tool.name, tool); } }); } },
	};
	const reload = () => planning(ctx as unknown as Plugin.Context, async (id) => id === "foreign" ? undefined : entry, {
		async revision() { if (unavailable) throw new Error("GitHub offline"); return revision; },
		async active() { return [...active]; },
		async verifyWorktree(_entry: Tracked, directory: string) {
			if (workspaceFailure) throw new Error(workspaceFailure);
			return { directory, gitDir: "/git/worktrees/app" };
		},
	});
	const service = await reload();
	const call = (tool: string, input: object, sessionID = "lead", id = "action") =>
		tools.get(tool)!.execute(input, { sessionID, id, messageID: "message", signal: AbortSignal.timeout(1000) } as Parameters<Tool["execute"]>[1]);
	const before = (tool: string, input: unknown, sessionID = "lead", id = "action") =>
		service.before({ tool, input, sessionID, id, messageID: "message" });
	const after = (tool: string, input: unknown, exit = 0, id = "action") =>
		service.after({ tool, input, sessionID: "lead", id, messageID: "message", status: "completed", result: { content: "Test result", metadata: { exit } } });
	return {
		service, stored, call, before, after, active, sessions, reload, moves,
		failWorkspace(reason: string) { workspaceFailure = reason; },
		failMove(reason: string) { moveFailure = reason; },
		finishMove() { sessions[0].location.directory = queuedDirectory!; },
		setRevision(value: typeof revision) { revision = value; },
		offline() { unavailable = true; },
		failPlannerLookup() { lookupFailure = true; },
		plan: (steps = [step()], id = "plan-call") => call("work_plan", { goal: "Check the fix.", steps }, "planner", id),
		status: async () => JSON.parse((await call("work_status", {})).content as string),
	};
}

test("a planned native move binds the workspace, then status restores it without reviving an old plan", async () => {
	const app = await fixture();
	const input = { directory: "/worktrees/app" };
	await app.plan([step("shepherd_worktree_adopt", input)]);
	await app.before("shepherd_worktree_adopt", input);
	await app.call("worktree_adopt", input);
	await app.after("shepherd_worktree_adopt", input);
	expect((await app.status()).workspace.state).toBe("pending");
	expect(app.moves).toEqual([input.directory]);
	app.finishMove();
	expect((await app.status()).workspace.state).toBe("recovered");
	await app.plan([step()], "after-adopt");
	app.sessions[0].location.directory = "/wrong-repo";
	expect((await app.status()).next).toBeNull();
	expect(app.moves).toEqual([input.directory, input.directory]);
	expect((await app.status()).workspace.state).toBe("pending");
	app.finishMove();
	expect((await app.status()).next).toBeNull();
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("stale");
	await app.plan([step()], "replanned");
	await app.before("shell", { command: "bun test" });
});

test("only the owning lead can adopt as the final native action", async () => {
	const app = await fixture();
	const input = { directory: "/worktrees/app" };
	const adopt = step("shepherd_worktree_adopt", input);
	await app.service.enable(entry);
	await expect(app.call("worktree_adopt", input, "planner")).rejects.toThrow("owning lead");
	await expect(app.call("worktree_adopt", input)).rejects.toThrow("exact planned action");
	await expect(app.plan([adopt, step()])).rejects.toThrow("final native action");
	await expect(app.plan([{ ...adopt, call: "tools.opencode.session.move" }])).rejects.toThrow("final native action");
	expect(app.moves).toHaveLength(0);
});

test("a lost action receipt prevents workspace recovery", async () => {
	const app = await fixture();
	const input = { directory: "/worktrees/app" };
	await app.plan([step("shepherd_worktree_adopt", input)]);
	await app.before("shepherd_worktree_adopt", input);
	await app.call("worktree_adopt", input);
	await app.after("shepherd_worktree_adopt", input);
	app.finishMove();
	await app.status();
	await app.plan([step()], "after-adopt");
	await app.before("shell", { command: "bun test" });
	app.sessions[0].location.directory = "/wrong-repo";
	const status = await app.status();
	expect(status.problem).toContain("still has no receipt");
	expect(status.next).toBeNull();
	expect(app.moves).toEqual([input.directory]);
});

test.each(["wrong repository", "changed PR head", "active writer", "dirty worktree", "permission denied"])("workspace recovery stops without retrying: %s", async (reason) => {
	const app = await fixture();
	const input = { directory: "/worktrees/app" };
	await app.plan([step("shepherd_worktree_adopt", input)]);
	await app.before("shepherd_worktree_adopt", input);
	await app.call("worktree_adopt", input);
	await app.after("shepherd_worktree_adopt", input);
	app.finishMove();
	await app.status();
	await app.plan([step()], "after-adopt");
	app.sessions[0].location.directory = "/wrong-repo";
	if (reason === "permission denied") app.failMove(reason);
	else app.failWorkspace(reason);
	for (let i = 0; i < 2; i++) {
		const status = await app.status();
		expect(status.workspace.state).toBe("blocked");
		expect(status.problem).toContain(reason);
		expect(status.next).toBeNull();
	}
	expect(app.moves).toHaveLength(reason === "permission denied" ? 2 : 1);
});

test("only the direct, persistent planner can issue work", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	for (const sessionID of ["lead", "advisor", "foreign"]) {
		await expect(app.call("work_plan", { goal: "test", steps: [step()] }, sessionID)).rejects.toThrow("planner");
	}
	await app.plan();
	await expect(app.call("work_plan", { goal: "test", steps: [step()] }, "other")).rejects.toThrow("persistent planner");
	await expect(app.service.assertPlanner("lead")).rejects.toThrow("planner");
	await app.service.assertPlanner("planner");
});

test("status opts an existing lead in without waking or migrating other PRs", async () => {
	const app = await fixture();
	expect(await app.service.enabled(entry)).toBe(false);
	const status = await app.status();
	expect(await app.service.enabled(entry)).toBe(true);
	expect(status.plannerSessionID).toBeNull();
	expect(status.next).toBeNull();
	expect(status.plannerPrompt).toContain(entry.pr.url);
	expect(status.plannerPrompt).toContain("/repo");
});

test("executor can only run the exact next action once", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("planner");
	await app.plan([step(), step("patch", { command: "unused" })]);
	await expect(app.before("shell", { command: "bun test; git push" })).rejects.toThrow("exact next");
	await expect(app.before("patch", { command: "unused" })).rejects.toThrow("exact next");
	await app.before("shell", { command: "bun test" });
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("in flight");
	await app.after("shell", { command: "bun test" });
	expect((await app.status()).next.tool).toBe("patch");
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("exact next");
});

test("a failed or semantically unexpected result stops the batch", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan([step(), step()]);
	await app.before("shell", { command: "bun test" });
	await app.after("shell", { command: "bun test" }, 1);
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("stopped");
	expect((await app.status()).results[0].content).toContain("Test result");
	await app.plan([step()], "another");
	await app.call("work_stop", { reason: "Tests passed but the output contradicts the expected result." });
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("stopped");
});

test("head, base, state, parent instructions, panel reports, and age invalidate plans", async () => {
	for (const change of ["head", "base", "state", "parent", "reports", "age", "event"]) {
		const app = await fixture();
		await app.service.enable(entry);
		await app.plan();
		if (change === "parent") app.stored.set("user-turn-latest/origin", { messageID: "new-instruction" });
		else if (change === "reports") {
			app.stored.set("review/acme/app/1", "round");
			app.stored.set("review-round/acme/app/1/round", { reports: ["new evidence"] });
		} else if (change === "age") {
			const plan = app.stored.get("execution/lead/plan") as { expiresAt: number };
			app.stored.set("execution/lead/plan", { ...plan, expiresAt: 0 });
		} else if (change === "event") await app.service.invalidate(entry);
		else app.setRevision({ state: "OPEN", head: "a".repeat(40), base: "b".repeat(40), [change]: "c".repeat(40) });
		await expect(app.before("shell", { command: "bun test" })).rejects.toThrow(/stale|expired/);
	}
});

test("a report arriving between advisor launches does not invalidate their saved assignments", async () => {
	const app = await fixture();
	const launch = { agent: "pr-advisor", description: "Review behavior", prompt: "Review the pinned behavior" };
	app.stored.set("review/acme/app/1", "round");
	await app.plan([{ ...step(), tool: "subagent", inputJSON: JSON.stringify(launch) }]);
	app.stored.set("review-round/acme/app/1/round", { reports: ["first advisor finished"] });
	await app.before("subagent", launch);
});

test("unknown freshness blocks work but still permits a blocker and planner recovery", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan();
	app.offline();
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("offline");
	await app.before("shepherd_tell_origin", { text: "GitHub offline.", kind: "blocker" });
	await app.before("subagent", { agent: "pr-planner", sessionID: "planner", description: "Recover plan", prompt: "Read the failure." });
	await expect(app.before("subagent", { agent: "pr-planner", model: "cheap", prompt: "Plan" })).rejects.toThrow("model");
	await expect(app.before("subagent", { agent: "pr-planner", prompt: "Plan" })).rejects.toThrow("reuse");
});

test("Code Mode is only a static transport for the next exact tool call", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.before("execute", { code: 'return search({"query":"shepherd ready","limit":5});' });
	await expect(app.before("execute", { code: 'return search({"query":"x"}); fetch("https://example.com");' })).rejects.toThrow("transport");
	const action = { ...step("shepherd_ready", { reviewers: ["alex"] }), call: "tools.shepherd.ready" };
	await app.plan([action]);
	const { next } = await app.status();
	expect(next.code).toBe('return await tools.shepherd.ready({"reviewers":["alex"]});');
	await app.before("execute", { code: next.code });
	await expect(app.before("execute", { code: "return await fetch('https://github.com');" })).rejects.toThrow("transport");
	await expect(app.before("execute", { code: `${next.code}\nfetch('https://github.com');` })).rejects.toThrow("transport");
	await app.before("shepherd_ready", { reviewers: ["alex"] });
	await expect(app.before("shepherd_ready", { reviewers: ["other"] })).rejects.toThrow();
});

test("a step saved with the dotted Code Mode tool ID runs through its nested call", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan([{ ...step("shepherd.tell_origin", { text: "Resume, hold, or close?" }), call: "tools.shepherd.tell_origin" }]);
	const { next } = await app.status();
	await app.before("execute", { code: next.code });
	await app.before("shepherd_tell_origin", { text: "Resume, hold, or close?" });
	await expect(app.before("shepherd_tell_origin", { text: "Something else" })).rejects.toThrow();
	for (const tool of ["shepherd.approve", "shepherd.work_plan", "shepherd.work_status"]) await expect(app.plan([step(tool)])).rejects.toThrow();
});

test("executor cannot issue its own panel plan or synthesis, or switch models", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	for (const tool of ["shepherd_review_plan", "shepherd_review_finish", "opencode_session_switchModel"]) {
		await expect(app.plan([step(tool)])).rejects.toThrow("planner");
	}
	await app.plan();
	for (const tool of ["shepherd_review_plan", "shepherd_review_finish"]) {
		await expect(app.before(tool, {})).rejects.toThrow("planner");
	}
});

test("planner may read and synthesize but cannot edit, contact the user, or execute shell writes", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	for (const tool of ["read", "grep", "shepherd_review_status", "shepherd_review_plan", "shepherd_review_finish"]) await app.before(tool, {}, "planner");
	for (const tool of ["patch", "shepherd_ready", "shepherd_merge", "shepherd_tell_origin", "subagent"]) await expect(app.before(tool, {}, "planner")).rejects.toThrow("planner");
	for (const command of ["git status --short", "gh pr view https://github.com/acme/app/pull/1 --json title"]) await app.before("shell", { command }, "planner");
	for (const command of ["git push", "git diff --output=worker.ts", "gh api -X POST /repos", "git status; git push", "git status > file", "echo $(git push)"]) await expect(app.before("shell", { command }, "planner")).rejects.toThrow("read");
});

test("single writer: edits wait for advisors; fresh planner decisions cannot bypass that", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan([step("patch")]);
	app.active.add("advisor");
	await expect(app.before("patch", { command: "bun test" })).rejects.toThrow("advisor");
	app.active.clear();
	await app.before("patch", { command: "bun test" });
	await expect(app.before("subagent", { agent: "general", prompt: "Edit files" })).rejects.toThrow();
});

test("a missing planner can be replaced, but a failed lookup cannot", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan();
	app.sessions.splice(app.sessions.findIndex((session) => session.id === "planner"), 1);
	expect((await app.status()).plannerSessionID).toBeNull();
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("planner");
	await app.call("work_plan", { goal: "Resume safely.", steps: [step()] }, "other");
	expect((await app.status()).plannerSessionID).toBe("other");
	const failed = await fixture();
	await failed.service.enable(entry);
	await failed.plan();
	failed.failPlannerLookup();
	await expect(failed.call("work_plan", { goal: "Replace", steps: [step()] }, "other")).rejects.toThrow("Session service unavailable");
	expect(failed.stored.get("execution/lead/planner")).toBe("planner");
});

test("reload retains in-flight reservations and an identical plan retry cannot replay work", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan();
	await app.before("shell", { command: "bun test" });
	const reloaded = await app.reload();
	await expect(reloaded.before({ tool: "shell", input: { command: "bun test" }, sessionID: "lead", id: "another", messageID: "message" })).rejects.toThrow("in flight");
	await app.after("shell", { command: "bun test" });
	await app.plan(); // Same tool-call ID: return the receipt without resetting the cursor.
	expect((await app.status()).phase).toBe("complete");
	await expect(app.before("shell", { command: "bun test" })).rejects.toThrow("complete");
});

test("an empty batch stays quiet until new evidence arrives", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan([]);
	expect(await app.status()).toMatchObject({ phase: "waiting", next: null, problem: null });
	await app.service.invalidate(entry);
	expect(await app.status()).toMatchObject({ phase: "needs_planner", next: null });
});

test("planned reads consume a step and Code Mode carries no duplicate source payload", async () => {
	const app = await fixture();
	await app.service.enable(entry);
	await app.plan([step("read", { path: "/repo/worker.ts" })]);
	await app.before("read", { path: "/repo/worker.ts" });
	await app.service.after({
		tool: "read", input: { path: "/repo/worker.ts" }, sessionID: "lead", messageID: "message", id: "action",
		status: "completed", result: { content: [{ type: "text", text: "the source" }] },
	});
	expect(await app.status()).toMatchObject({ phase: "complete", results: [{ content: "the source" }] });
	await app.plan([{ ...step("shepherd_ready", {}), call: "tools.shepherd.ready" }], "next");
	const status = await app.status();
	expect(status.next).not.toHaveProperty("inputJSON");
	expect(status.next).not.toHaveProperty("input");
});
