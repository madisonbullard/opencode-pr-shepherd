import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import type { Tracked } from "./core";
import { registerLeadWorkspace } from "./lead-workspace";

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
const entry: Tracked = {
	pr: { owner: "acme", repo: "app", number: 1, url: "https://github.com/acme/app/pull/1", title: "fix: retry" },
	sessionID: "lead", origin: "origin", trackedAt: "2026-12-03",
};
const directory = "/worktrees/app";
const input = { directory };

async function fixture() {
	const stored = new Map<string, unknown>([["execution/lead/plan", { inFlight: { id: "old" } }]]);
	const tools = new Map<string, Tool>();
	const location = { directory: "/repo" };
	const moves: string[] = [];
	let failure: string | undefined;
	let moveFailure: string | undefined;
	let heads = ["a".repeat(40)];
	const ctx = {
		storage: {
			async get(key: string) { return stored.get(key); },
			async set(key: string, value: unknown) { stored.set(key, value); },
		},
		session: {
			async get({ sessionID }: { sessionID: string }) {
				return { id: sessionID, agent: sessionID === "lead" ? "pr-lead" : "pr-advisor", location };
			},
			async move({ sessionID, directory }: { sessionID: string; directory: string }) {
				expect(sessionID).toBe("lead");
				moves.push(directory);
				if (moveFailure) throw new Error(moveFailure);
			},
		},
		tool: { async transform(fn: (editor: Pick<Editor, "add">) => void) { fn({ add(tool) { tools.set(tool.name, tool); } }); } },
	};
	await registerLeadWorkspace(ctx as unknown as Plugin.Context, async () => entry, async (_entry, directory) => {
		if (failure) throw new Error(failure);
		return { directory, gitDir: "/git/worktrees/app" };
	}, async () => heads.length > 1 ? heads.shift()! : heads[0]);
	const call = (tool: string, input: object, sessionID = "lead") =>
		tools.get(tool)!.execute(input, { sessionID, signal: AbortSignal.timeout(1000) } as Parameters<Tool["execute"]>[1]);
	return {
		call, moves, location,
		status: async () => JSON.parse((await call("worktree_status", {})).content as string),
		failVerification(reason: string) { failure = reason; },
		failMove(reason: string) { moveFailure = reason; },
		setHeads(...values: string[]) { heads = values; },
	};
}

test("the owning lead can adopt directly and recover a misplaced worktree", async () => {
	const app = await fixture();
	await app.call("worktree_adopt", input);
	expect(await app.status()).toMatchObject({ leadDirectory: "/repo", workspace: { directory, state: "pending" } });
	expect(app.moves).toEqual([directory]);
	app.location.directory = directory;
	expect(await app.status()).toMatchObject({ leadDirectory: directory, workspace: { directory, state: "recovered" } });
	await expect(app.call("worktree_adopt", input)).rejects.toThrow("already has a recorded worktree");
	app.location.directory = "/wrong-repo";
	expect((await app.status()).workspace.state).toBe("pending");
	expect(app.moves).toEqual([directory, directory]);
});

test("adoption rejects other agents or a moving PR head", async () => {
	const app = await fixture();
	await expect(app.call("worktree_adopt", input, "advisor")).rejects.toThrow("owning lead");
	await expect(app.call("worktree_status", {}, "advisor")).rejects.toThrow("owning lead");
	app.setHeads("a".repeat(40), "b".repeat(40));
	await expect(app.call("worktree_adopt", input)).rejects.toThrow("PR head changed");
	expect(app.moves).toEqual([]);
	expect((await app.status()).workspace).toBeNull();
});

test.each(["wrong repository", "changed PR head", "active writer", "dirty worktree", "permission denied"])("workspace recovery stops without retrying: %s", async (reason) => {
	const app = await fixture();
	await app.call("worktree_adopt", input);
	app.location.directory = directory;
	await app.status();
	app.location.directory = "/wrong-repo";
	if (reason === "permission denied") app.failMove(reason);
	else app.failVerification(reason);
	for (let i = 0; i < 2; i++) {
		const { workspace } = await app.status();
		expect(workspace.state).toBe("blocked");
		expect(workspace.problem).toContain(reason);
	}
	expect(app.moves).toHaveLength(reason === "permission denied" ? 2 : 1);
});
