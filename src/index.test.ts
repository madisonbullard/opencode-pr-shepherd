import { afterAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { Tracked } from "./core";
import { parse } from "./github";
import { baseline } from "./pulse";
import { planInput, reportInput, conclusionInput, completeRound, round, revision } from "./review.fixture";
import { parseConclusion } from "./review";
import { emitAssistantEvent } from "./assistant-events";

const state = mkdtempSync(join(tmpdir(), "shepherd-routing-test-"));
const previousState = process.env.XDG_STATE_HOME;
process.env.XDG_STATE_HOME = state;
const { default: plugin } = await import("./index");
if (previousState === undefined) delete process.env.XDG_STATE_HOME;
else process.env.XDG_STATE_HOME = previousState;
afterAll(() => rmSync(state, { recursive: true, force: true }));

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
type PermissionHook = Parameters<Plugin.Context["permission"]["hook"]>[1];
type PermissionEvent = Parameters<PermissionHook>[0];
type SessionHook = Parameters<Plugin.Context["session"]["hook"]>[1];
type ToolHook = Parameters<Plugin.Context["tool"]["hook"]>[1];
const entries: Tracked[] = [
	{ pr: { owner: "acme", repo: "docs", number: 1, url: "https://github.com/acme/docs/pull/1", title: "fix: doc" }, sessionID: "doc", origin: "socket", trackedAt: "2026-10-28" },
	{ pr: { owner: "acme", repo: "core", number: 2, url: "https://github.com/acme/core/pull/2", title: "fix: core" }, sessionID: "core", origin: "renewal", trackedAt: "2026-10-28" },
];

const HOME = join(state, "pr-shepherd");
const notFound = () => Object.assign(new Error("Session not found"), { _tag: "Session.NotFoundError" });

type Options = {
	entries?: Tracked[];
	// The plugin folder. The poller runs only when this is the shepherd's state folder.
	directory?: string;
	// Track the PRs during setup, so the first pulse sees them.
	tracking?: boolean;
	// Share storage between folders, as OpenCode does for one plugin.
	stored?: Map<string, unknown>;
	lookupError?: (sessionID: string) => unknown;
	// The folder of every session.
	sessionDirectory?: string;
	onSynthetic?: (sessionID: string) => void;
	running?: Set<string>;
	accepted?: Map<string, string>;
	afterDelivery?: () => void;
	children?: { id: string; created: number; updated: number; parentID?: string; agent?: string }[];
	leadOutcome?: "succeeded" | "failed" | "interrupted";
	// Outcomes of other sessions, such as a failed planner.
	outcomes?: { [sessionID: string]: "succeeded" | "failed" | "interrupted" };
	childPageSize?: number;
	owner?: string;
	outcomeCoalesceMs?: number;
	// The assistant reads real sessions through the CLI, so tests turn it on only when they need it.
	assistant?: boolean;
	// Review requests search GitHub with the real gh, so tests turn them on only when they need them.
	reviews?: boolean;
	// Other plugin options, such as features.prLeads.
	settings?: { features?: object };
};

async function harness(options: Options = {}) {
	writeFileSync(join(state, "active.json"), JSON.stringify({ data: Object.fromEntries([...(options.running ?? [])].map((id) => [id, { type: "running" }])) }));
	let active = options.tracking ?? false;
	const tools = new Map<string, Tool>();
	let leadActivity!: (input: { parentID: string; activeSessionIDs: string[] }) => Promise<unknown>;
	const hooks: PermissionHook[] = [];
	const sessionHooks = new Map<string, SessionHook>();
	const toolHooks = new Map<string, ToolHook[]>();
	const sent: { type: string; sessionID: string; text: string; metadata?: object }[] = [];
	const removed: string[] = [];
	const renamed: string[] = [];
	const stored = options.stored ?? new Map<string, unknown>();
	const lastPoll = stored.get("last-poll");
	const assertions: string[] = [];
	let deniedAction: string | undefined;
	const created: { id: string; agent: string; model?: object }[] = [];
	const deletedSessions: string[] = [];
	const sessions: { id: string; title: string; agent: string; parentID?: string; time: { created: number; updated?: number }; location: { directory: string } }[] = ["socket", "renewal", "doc", "core", "helper"].map((id) => ({ id, title: `${id} title`, agent: ["doc", "core", "helper"].includes(id) ? "pr-lead" : "build", ...(id === "helper" ? { parentID: "doc" } : {}), time: { created: 0, updated: 0 }, location: { directory: options.sessionDirectory ?? state } }));
	for (const child of options.children ?? []) sessions.push({ id: child.id, title: child.id, agent: child.agent ?? "pr-advisor", parentID: child.parentID ?? "doc", time: { created: child.created, updated: child.updated }, location: { directory: options.sessionDirectory ?? state } });
	const children = sessions.filter((session) => session.parentID === "doc");
	const pageSize = options.childPageSize ?? 100;
	writeFileSync(join(state, "children.json"), JSON.stringify({ data: children.slice(0, pageSize), cursor: children.length > pageSize ? { next: "page-two" } : {} }));
	writeFileSync(join(state, "children-next.json"), JSON.stringify({ data: children.slice(pageSize), cursor: {} }));
	const context = {
		location: { directory: options.directory ?? state },
		agent: { async get() { return { data: { model: { providerID: "openrouter", id: "openai/gpt-6-luna", variant: "high" } } }; } },
		event: { async *subscribe() {} },
		rpc: {
			async register(_definition: unknown, handlers: { leadActivity: typeof leadActivity }) {
				leadActivity = handlers.leadActivity;
			},
		},
		storage: {
			async scan({ prefix }: { prefix: string }) { return { entries: [...(active ? (options.entries ?? entries).filter((entry) => !removed.includes(`pr/${entry.pr.owner}/${entry.pr.repo}/${entry.pr.number}`)).map((entry) => ({ key: `pr/${entry.pr.repo}`, value: entry })) : []), ...[...stored].map(([key, value]) => ({ key, value }))].filter((entry) => entry.key.startsWith(prefix)) }; },
			async get(key: string) { return stored.get(key); },
			async set(key: string, value: unknown) { stored.set(key, value); },
			async remove(key: string) { removed.push(key); stored.delete(key); },
		},
		session: {
			async get({ sessionID }: { sessionID: string }) {
				const failure = options.lookupError?.(sessionID);
				if (failure) throw failure;
				const session = sessions.find((session) => session.id === sessionID);
				if (!session) throw notFound();
				const outcome = sessionID === "doc" ? options.leadOutcome : options.outcomes?.[sessionID];
				return { ...session, ...(outcome ? { outcome } : {}) };
			},
			async generate() { return { text: "Parent summary" }; },
			async create(input: { title?: string; agent?: string; model?: object; location?: { directory: string } }) {
				const session = { id: `created-${sessions.length}`, title: input.title ?? "", agent: input.agent ?? "build", model: input.model, time: { created: Date.now(), updated: Date.now() }, location: input.location ?? { directory: state } };
				sessions.push(session);
				created.push(session);
				return session;
			},
			async remove(input: { sessionID: string }) { deletedSessions.push(input.sessionID); },
			async update(input: { sessionID: string }) { renamed.push(input.sessionID); },
			async prompt(input: { sessionID: string; text: string; metadata?: object }) { sent.push({ ...input, type: "user" }); },
			async synthetic(input: { id?: string; sessionID: string; text: string; metadata?: object }) {
				options.onSynthetic?.(input.sessionID);
				if (input.id && options.accepted?.has(input.id)) {
					expect(input.text).toBe(options.accepted.get(input.id)!);
					return;
				}
				if (input.id) options.accepted?.set(input.id, input.text);
				sent.push({ ...input, type: "synthetic" });
				options.afterDelivery?.();
			},
			async hook(name: string, hook: SessionHook) { sessionHooks.set(name, hook); },
		},
		tool: {
			async transform(edit: (editor: Pick<Editor, "namespace" | "add">) => void) {
				edit({ namespace() {}, add(tool) { tools.set(tool.name, tool); } });
			},
			async hook(name: string, hook: ToolHook) {
				toolHooks.set(name, [...(toolHooks.get(name) ?? []), hook]);
			},
		},
		options: {
			...options.settings,
			features: { assistant: options.assistant ?? false, reviewRequests: options.reviews ?? false, ...options.settings?.features },
			...(options.owner === undefined ? {} : { owner: options.owner }),
			...(options.outcomeCoalesceMs === undefined ? {} : { outcomeCoalesceMs: options.outcomeCoalesceMs }),
		},
		permission: { async hook(_name: string, hook: PermissionHook) { hooks.push(hook); }, async assert({ action }: { action: string }) { assertions.push(action); if (action === deniedAction) throw new Error("Permission denied"); } },
	};
	// Only these plugin capabilities are used; unmocked calls should fail the test.
	const cleanup = await plugin.setup(context as unknown as Plugin.Context);
	await Promise.resolve();
	await Promise.resolve();
	active = true;
	return {
		leadActivity,
		toolDescription(name: string) { return tools.get(name)?.description; },
		addAdvisor(id: string) { sessions.push({ id, title: id, agent: "pr-advisor", parentID: "doc", time: { created: Date.now() }, location: { directory: options.sessionDirectory ?? state } }); },
		addPlanner() { sessions.push({ id: "planner", title: "planner", agent: "pr-planner", parentID: "doc", time: { created: Date.now() }, location: { directory: state } }); },
		sent, created, deletedSessions, hooks, removed, renamed, sessionHooks, stored, assertions, denyPermission(action: string) { deniedAction = action; },
		async before(tool: string, input: unknown, sessionID: string, agent?: string) {
			const event = { tool, input, sessionID, agent: agent ?? sessions.find((session) => session.id === sessionID)?.agent ?? "build", messageID: "msg_test", id: "call_test" };
			for (const hook of toolHooks.get("execute.before") ?? []) await hook(event as Parameters<ToolHook>[0]);
		},
		async after(command: string, sessionID = "doc") {
			const event = { tool: "shell", input: { command }, sessionID, status: "completed", result: { content: "Done", metadata: { exit: 0 } } };
			for (const hook of toolHooks.get("execute.after") ?? []) await hook(event as unknown as Parameters<ToolHook>[0]);
		},
		async userPrompt(text: string, sessionID = "socket", messageID = "msg_user_1") {
			const event = { sessionID, messageID, prompt: text, delivery: "queue" };
			await sessionHooks.get("prompt")?.(event as unknown as Parameters<SessionHook>[0]);
		},
		async questionAnswer(answers: string[][], sessionID = "socket", messageID = "msg_q_1") {
			const event = { tool: "question", input: {}, sessionID, messageID, id: "call_q", status: "completed", result: { content: "", metadata: { answers } } };
			for (const hook of toolHooks.get("execute.after") ?? []) await hook(event as unknown as Parameters<ToolHook>[0]);
		},
		async modelContext(sessionID: string, agent?: string, kind = "context") {
			const event = {
				sessionID, agent: agent ?? sessions.find((session) => session.id === sessionID)?.agent ?? "build",
				system: [] as { type: "text"; text: string }[],
				tools: { plannotator_inbox: {}, plannotator: {}, shell: {}, execute: {}, question: {}, shepherd_review_request_start: {}, shepherd_send: {}, shepherd_approve: {}, shepherd_review_plan: {}, shepherd_review_finish: {}, shepherd_review_status: {}, shepherd_review_assignment: {}, shepherd_review_submit: {}, shepherd_review_detail: {}, shepherd_work_plan: {}, shepherd_work_status: {}, shepherd_work_stop: {}, shepherd_tell_assistant: {} },
			};
			await sessionHooks.get(kind)!(event as unknown as Parameters<SessionHook>[0]);
			return event;
		},
		async call(name: string, input: object, sessionID = "socket", agent = sessions.find((session) => session.id === sessionID)?.agent) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`Missing tool ${name}`);
			return tool.execute(input, { sessionID, agent, messageID: "msg_test", id: "call_test", signal: AbortSignal.timeout(1000) } as Parameters<Tool["execute"]>[1]);
		},
		cleanup,
		async settled() { expect(await until(() => stored.get("last-poll") !== lastPoll)).toBe(true); },
	};
}

test("lead activity follows the direct parent, including nested agents and merged cleanup", async () => {
	const cleanup = { ...entries[0]!, sessionID: "cleanup", pr: { ...entries[0]!.pr, number: 3, title: "Clean up" } };
	const app = await harness({
		stored: new Map([["route/cleanup", cleanup]]),
		children: [
			{ id: "writer", parentID: "helper", created: 0, updated: 0 },
			{ id: "cleanup", parentID: "", agent: "pr-lead", created: 0, updated: 0 },
			{ id: "native-worker", parentID: "socket", created: 0, updated: 0 },
		],
	});
	const activeSessionIDs = ["doc", "writer", "core", "cleanup", "native-worker", "missing"];
	try {
		expect(await app.leadActivity({ parentID: "socket", activeSessionIDs })).toEqual({ leads: [
			{ sessionID: "doc", label: "acme/docs#1", title: "fix: doc", activeSessionIDs: ["doc", "writer"] },
			{ sessionID: "cleanup", label: "acme/docs#3", title: "Clean up", activeSessionIDs: ["cleanup"] },
		] });
		expect(await app.leadActivity({ parentID: "socket", activeSessionIDs: ["core"] })).toEqual({ leads: [] });
		expect(await app.leadActivity({ parentID: "socket", activeSessionIDs: [] })).toEqual({ leads: [] });
		expect(app.sent).toEqual([]);
	} finally {
		await app.cleanup?.();
	}
});

test("registered status is campaign-scoped and labels origins", async () => {
	const app = await harness();
	try {
		app.stored.set("waiting/acme/docs/1", { reason: "old Inbox state", since: "2026-10-28" });
		const result = await app.call("status", {});
		expect(result.content).toContain("docs");
		expect(result.content).not.toContain("acme/core");
		expect(result.content).toContain("socket title");
		expect(result.content).not.toContain("WAITING");
		expect(result.content).not.toContain("old Inbox state");
		expect((await app.call("status", { all: true })).content).toContain("acme/core");
	} finally { await app.cleanup?.(); }
});

test("registered send rejects foreign campaigns and emits agent-only synthetic messages", async () => {
	const app = await harness();
	try {
		await expect(app.call("send", { sessionID: "core", text: "Move it along" })).rejects.toThrow("different campaigns");
		expect(app.sent).toHaveLength(0);
		await app.call("send", { sessionID: "doc", text: "Check the current tests" });
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0]).toMatchObject({ type: "synthetic", sessionID: "doc", metadata: { senderSessionID: "socket", campaignID: "socket", authority: "agent" } });
		expect(app.sent[0].text).toContain("not approval");
		await app.call("tell_origin", { text: "Need a follow-up" }, "doc");
		expect(app.sent[1]).toMatchObject({ type: "synthetic", sessionID: "socket", metadata: { senderSessionID: "doc", campaignID: "socket" } });
		await app.call("tell_origin", { text: "Helper's report" }, "helper");
		expect(app.sent[2]).toMatchObject({ type: "synthetic", sessionID: "socket", metadata: { senderSessionID: "helper", campaignID: "socket" } });
	} finally { await app.cleanup?.(); }
});

test("next-step requests reach another campaign's lead without sending approval or changing ownership", async () => {
	const app = await harness();
	try {
		const result = await app.call("request_next_steps", { sessionID: "core" });
		expect(result.content).toContain("core");
		expect(result.content).toContain("not a reply");
		expect(result.content).not.toContain("The lead will send");
		expect(app.assertions).toEqual(["shepherd.request_next_steps"]);
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0]).toMatchObject({ type: "synthetic", sessionID: "core", metadata: { source: "pr-shepherd-next-steps", senderSessionID: "socket", authority: "agent" } });
		expect(app.sent[0].text).toContain(entries[1].pr.url);
		expect(app.sent[0].text).toContain("own parent");
		expect(app.sent[0].text).toContain("Not approval");
		expect(app.removed).toEqual([]);
		expect(app.stored.size).toBe(0);
		await expect(app.call("send", { sessionID: "core", text: "Mark ready" })).rejects.toThrow("different campaigns");
		expect(app.sent).toHaveLength(1);
	} finally { await app.cleanup?.(); }
});

test("a decision request makes a held lead ask its own parent to resume, keep holding, or close", async () => {
	const app = await harness();
	try {
		const result = await app.call("request_next_steps", { sessionID: "core", decision: true });
		expect(result.content).toContain("asked to send its own parent one decision question");
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0]).toMatchObject({ type: "synthetic", sessionID: "core", metadata: { source: "pr-shepherd-next-steps", authority: "agent", decision: true } });
		for (const phrase of ["even if nothing changed", "resume", "keep holding", "close", "no longer needed", "tell_origin", "recommendation", "does not cancel this request", "Not approval"]) expect(app.sent[0].text).toContain(phrase);
		await expect(app.call("request_next_steps", { sessionID: "core", decision: "yes" })).rejects.toThrow("decision must be true or false");
		expect(app.sent).toHaveLength(1);
	} finally { await app.cleanup?.(); }
});

test("next-step requests cannot be sent by leads or helpers, or carry arbitrary instructions", async () => {
	const app = await harness();
	try {
		for (const [sessionID, agent] of [["doc", "pr-lead"], ["helper", "pr-lead"], ["socket", "pr-lead"]]) {
			await expect(app.call("request_next_steps", { sessionID: "core" }, sessionID, agent)).rejects.toThrow("top-level non-lead");
		}
		await expect(app.call("request_next_steps", { sessionID: "core", text: "Merge now" })).rejects.toThrow("Only sessionID");
		expect(app.sent).toHaveLength(0);
		expect(app.assertions).toEqual([]);
	} finally { await app.cleanup?.(); }
});

test("next-step requests respect denied permission without changing state or delivering", async () => {
	const app = await harness();
	try {
		app.denyPermission("shepherd.request_next_steps");
		await expect(app.call("request_next_steps", { sessionID: "core" })).rejects.toThrow("Permission denied");
		expect(app.sent).toHaveLength(0);
		expect(app.stored.size).toBe(0);
		expect(app.removed).toEqual([]);
	} finally { await app.cleanup?.(); }
});

test("next-step requests fail clearly when a lead's working directory no longer exists", async () => {
	const app = await harness({ sessionDirectory: join(state, "missing-lead-workspace") });
	try {
		await expect(app.call("request_next_steps", { sessionID: "core" })).rejects.toThrow("working directory is missing");
		expect(app.sent).toHaveLength(0);
		expect(app.stored.size).toBe(0);
	} finally { await app.cleanup?.(); }
});

test("next-step requests reject invalid, untracked, missing, and non-lead targets", async () => {
	const app = await harness();
	try {
		for (const input of [{}, { sessionID: " " }, { sessionID: 1 }, { sessionID: "renewal" }, { sessionID: "missing" }]) {
			await expect(app.call("request_next_steps", input)).rejects.toThrow();
		}
		for (const sessionID of ["helper", "socket", "missing"]) {
			app.stored.set("pr/acme/extra/3", { ...entries[1], sessionID });
			await expect(app.call("request_next_steps", { sessionID })).rejects.toThrow();
		}
		expect(app.sent).toHaveLength(0);
		expect(app.assertions).toEqual([]);
	} finally { await app.cleanup?.(); }
});

test("registered permission hook blocks the incident's raw session API path", async () => {
	const app = await harness();
	try {
		const event: PermissionEvent = { sessionID: "socket" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: ["subprocess.run(['opencode','api','post',f'/api/session/{sid}/prompt','--data',payload])"] };
		for (const hook of app.hooks) await hook(event);
		expect(event.effect).toBe("deny");
		expect(event.message).toContain("shepherd.send");
		const read: PermissionEvent = { sessionID: "socket" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: ["opencode api get /api/session/doc/message"] };
		for (const hook of app.hooks) await hook(read);
		expect(read.effect).toBe("allow");
	} finally { await app.cleanup?.(); }
});

test("send validates its arguments without delivering anything", async () => {
	const app = await harness();
	try {
		for (const input of [{}, { sessionID: "doc", text: " " }, { sessionID: 1, text: "test" }]) {
			await expect(app.call("send", input)).rejects.toThrow();
		}
		expect(app.sent).toHaveLength(0);
	} finally { await app.cleanup?.(); }
});

test("no session can see the Inbox tool; normal review tools remain", async () => {
	const app = await harness();
	try {
		for (const kind of ["context", "generate"]) {
			for (const sessionID of ["socket", "helper", "doc"]) {
				const event = await app.modelContext(sessionID, undefined, kind);
				expect(event.tools).not.toHaveProperty("plannotator_inbox");
				expect(event.tools).toHaveProperty("plannotator");
			}
		}
	} finally { await app.cleanup?.(); }
});

test("agent prompts hold the lead and advisor rules; only top-level origins get the short origin rules", async () => {
	const app = await harness();
	try {
		for (const kind of ["context", "generate"]) {
			for (const [sessionID, agent] of [["doc", undefined], ["helper", "pr-advisor"]] as const) {
				expect((await app.modelContext(sessionID, agent, kind)).system).toEqual([]);
			}
			const origin = (await app.modelContext("socket", undefined, kind)).system.map((part) => part.text).join("\n");
			expect(origin).toContain("gh pr create --draft");
			expect(origin).toContain("shepherd.send");
			expect(origin).toContain("not approval");
			expect(origin).toContain("the user");
			const lead = await app.modelContext("doc", undefined, kind);
			expect(lead.tools).not.toHaveProperty("question");
			const helper = await app.modelContext("helper", undefined, kind);
			expect(helper.tools).not.toHaveProperty("question");
			expect(helper.system.map((part) => part.text).join("\n")).toContain("Never ask the user");
			expect(helper.system.map((part) => part.text).join("\n").length).toBeLessThan(120);
		}
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); }
});

test("tool descriptions stay short and tell_origin adds the PR-title link", async () => {
	const app = await harness();
	try {
		for (const name of ["track", "untrack", "tell_origin", "send", "request_next_steps", "status"]) expect(app.toolDescription(name)!.length).toBeLessThan(200);
		await app.call("tell_origin", { text: "Need a decision" }, "doc");
		expect(app.sent[0].text).toContain(`[${entries[0].pr.title.replace(/[\\[\]]/g, "\\$&")}](${entries[0].pr.url})`);
		await expect(app.before("question", {}, "socket", "pr-advisor")).rejects.toThrow("shepherd.tell_origin");
		expect((await app.modelContext("socket", "pr-advisor")).tools).not.toHaveProperty("question");
		await app.call("request_next_steps", { sessionID: "doc" });
		expect(app.sent[1].text.length).toBeLessThan(400);
	} finally { await app.cleanup?.(); }
});

test("existing leads enter planned mode on their next model context without a wake or new panel", async () => {
	const app = await harness();
	try {
		const lead = await app.modelContext("doc");
		expect(app.stored.get("execution/doc/enabled")).toBe(true);
		expect(lead.tools).not.toHaveProperty("shepherd_review_plan");
		expect(lead.tools).not.toHaveProperty("shepherd_review_finish");
		expect(lead.tools).toHaveProperty("shepherd_work_status");
		await expect(app.before("shell", { command: "git push" }, "doc")).rejects.toThrow("planner");
		await expect(app.call("review_plan", planInput(), "doc")).rejects.toThrow("planner");
		expect(app.sent).toEqual([]);
		expect(app.stored.has("review/acme/docs/1")).toBe(false);
	} finally { await app.cleanup?.(); }
});

test("missing advisor panels block ready, reviewer requests, and merges, including an origin's commands", async () => {
	const tools = commands();
	const pr = entries[0].pr;
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify({ ...pr, state: "OPEN", isDraft: false, headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40) })}'; else printf '%s\\n' '${graphql}'; fi\n`, { mode: 0o700 });
	const app = await harness();
	try {
		for (const sessionID of ["doc", "socket"]) for (const command of [`gh pr ready ${pr.url}`, `gh pr edit ${pr.url} --add-reviewer alex`, `gh pr merge ${pr.url} --squash`]) {
			const event: PermissionEvent = { sessionID: sessionID as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [command] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe("deny");
			expect(event.message).toContain("advisor panel");
		}
		for (const command of [`gh pr ready ${pr.url} --undo`, `gh pr view ${pr.url}`, "git status --short"]) {
			const event: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [command] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe("allow");
		}
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("the registered panel completes against a real clean Git checkout and keeps existing merge checks", async () => {
	const repo = mkdtempSync(join(state, "review-repo-"));
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd: repo });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	git("init", "-q");
	writeFileSync(join(repo, "worker.ts"), "export const retry = false;\n");
	git("add", "worker.ts");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test: add base fixture");
	const base = git("rev-parse", "HEAD");
	writeFileSync(join(repo, "worker.ts"), "export const retry = true;\n");
	git("add", "worker.ts");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test: add head fixture");
	const head = git("rev-parse", "HEAD");
	const tools = commands();
	const pr = entries[0].pr;
	const viewFile = join(state, "review-view.json");
	const graphFile = join(state, "review-graphql.json");
	const current = { ...pr, state: "OPEN", isDraft: false, headRefOid: head, baseRefOid: base };
	writeFileSync(viewFile, JSON.stringify(current));
	writeFileSync(graphFile, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: { ...pullRequest, headRefOid: head } } } }));
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then cat '${viewFile}'; else cat '${graphFile}'; fi\n`, { mode: 0o700 });
	const app = await harness({ sessionDirectory: repo });
	try {
		await app.call("work_status", {}, "doc");
		app.addPlanner();
		await expect(app.call("review_plan", planInput(), "doc")).rejects.toThrow("planner");
		const plan = JSON.parse((await app.call("review_plan", planInput(), "planner")).content as string);
		for (const id of ["behavior", "design"]) app.addAdvisor(id);
		const ownAssignment = JSON.parse((await app.call("review_assignment", { planID: plan.planID, advisorID: "behavior" }, "behavior")).content as string);
		expect(ownAssignment.prompt).toBe(plan.advisors.find((item: { id: string }) => item.id === "behavior").prompt);
		expect(ownAssignment).not.toHaveProperty("reports");
		// A dirty checkout cannot submit a report, even when the supplied revision is right.
		writeFileSync(join(repo, "worker.ts"), "// uncommitted fix\n");
		await expect(app.call("review_submit", { ...reportInput(), planID: plan.planID, revision: { head, base } }, "behavior")).rejects.toThrow("Tracked changes");
		writeFileSync(join(repo, "worker.ts"), "export const retry = true;\n");
		writeFileSync(join(state, "gh"), "#!/bin/sh\nprintf '%s' 'GitHub TLS handshake timeout' >&2\nexit 1\n", { mode: 0o700 });
		for (const id of ["behavior", "design"]) await app.call("review_submit", { ...reportInput(id), planID: plan.planID, revision: { head, base } }, id);
		const offline = JSON.parse((await app.call("review_status", {}, "doc")).content as string);
		expect(offline.round.reports).toHaveLength(2);
		expect(offline).toMatchObject({ ready: false, freshness: "unknown" });
		await expect(app.call("review_finish", { ...conclusionInput(), planID: plan.planID }, "doc")).rejects.toThrow("planner");
		await expect(app.call("review_finish", { ...conclusionInput(), planID: plan.planID }, "planner")).rejects.toThrow("TLS");
		for (const command of [`gh pr ready ${pr.url}`, `gh pr edit ${pr.url} --add-reviewer alex`, `gh pr merge ${pr.url} --squash --match-head-commit ${head}`]) {
			const event: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [command] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe("deny");
		}
		writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then cat '${viewFile}'; else cat '${graphFile}'; fi\n`, { mode: 0o700 });
		const final = await app.call("review_finish", { ...conclusionInput(), planID: plan.planID }, "planner");
		expect(final.content).toContain("90%");
		expect(app.sent).toEqual([]); // Reports never create routine parent notifications.
		for (const command of [`gh pr ready ${pr.url}`, `gh pr edit ${pr.url} --add-reviewer alex`]) {
			const event: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [command] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe("allow");
		}
		const merge = async () => {
			const event: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [`gh pr merge ${pr.url} --squash --match-head-commit ${head}`] };
			for (const hook of app.hooks) await hook(event);
			return event;
		};
		expect((await merge()).message).toContain("no approval from another person");
		const approved = { ...pullRequest, headRefOid: head, reviewDecision: "APPROVED", latestOpinionatedReviews: { nodes: [{ author: { login: "alex" }, state: "APPROVED", body: "", submittedAt: "now" }] } };
		writeFileSync(graphFile, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: approved } } }));
		expect((await merge()).effect).toBe("allow");
		const unlocked: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [`gh pr merge ${pr.url} --squash`] };
		for (const hook of app.hooks) await hook(unlocked);
		expect(unlocked.effect).toBe("deny");
		expect(unlocked.message).toContain("--match-head-commit");
		writeFileSync(viewFile, JSON.stringify({ ...current, baseRefOid: "c".repeat(40) }));
		expect((await merge()).message).toContain("stale");
		expect((await app.call("status", {})).content).toContain("shouldMerge 90%");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("corrupt stored panels fail closed and advisor children cannot contact the origin", async () => {
	const app = await harness();
	try {
		app.stored.set("review/acme/docs/1", "broken");
		app.stored.set("review-round/acme/docs/1/broken", { corrupted: true });
		expect((await app.call("status", {})).content).toContain("invalid");
		for (const name of ["shepherd_tell_origin", "shepherd_send", "shepherd_track", "shepherd_untrack"]) {
			await expect(app.before(name, {}, "helper", "pr-advisor")).rejects.toThrow("PR lead");
		}
		const advisor = await app.modelContext("helper", "pr-advisor");
		expect(advisor.tools).not.toHaveProperty("shepherd_review_status");
		expect(advisor.tools).toHaveProperty("shepherd_review_assignment");
		expect(advisor.tools).toHaveProperty("shepherd_review_submit");
	} finally { await app.cleanup?.(); }
});

test("a high score cannot hide an unresolved defect or missing domain at the action gate", async () => {
	const tools = commands();
	const pr = entries[0].pr;
	writeFileSync(join(state, "gh"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ ...pr, state: "OPEN", headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40) })}'\n`, { mode: 0o700 });
	const app = await harness();
	try {
		const review = completeRound();
		review.leadSessionID = "doc";
		review.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
		review.reports[0].findings.push({ id: "race", domain: "correctness", severity: "blocker", title: "Race", location: "worker.ts:1", evidence: "Two writes race.", recommendation: "Serialize writes." });
		app.stored.set("review/acme/docs/1", review.id);
		app.stored.set(`review-round/acme/docs/1/${review.id}`, review);
		const event: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [`gh pr ready ${pr.url}`] };
		for (const hook of app.hooks) await hook(event);
		expect(event.effect).toBe("deny");
		expect(event.message).toContain("race");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("the execution guard blocks all Inbox actions, including old shepherd snapshots", async () => {
	const app = await harness();
	try {
		for (const sessionID of ["socket", "helper", "missing", "doc"]) {
			for (const action of ["send_message", "read_thread", "wait_for_reply", "resolve_message", "submit_guide", "record_decision", "list_decisions", "get_guide_brief"]) {
				await expect(app.before("plannotator_inbox", { action }, sessionID)).rejects.toBeInstanceOf(ToolError);
			}
		}
		await expect(app.before("plannotator_inbox", { action: "send_message" }, "socket", "pr-lead")).rejects.toThrow("Inbox");
		await expect(app.before("plannotator_inbox", { action: "send_message" }, "doc", "build")).rejects.toThrow("Inbox");
		await app.before("plannotator", { action: "review" }, "socket");
	} finally { await app.cleanup?.(); }
});

test("ordinary agents cannot use the Inbox CLI instead, but can review plans and code", async () => {
	const app = await harness();
	try {
		for (const sessionID of ["socket", "helper", "doc"]) {
			await expect(app.before("shell", { command: "plannotator inbox mcp" }, sessionID)).rejects.toThrow("Inbox");
			const event: PermissionEvent = { sessionID: sessionID as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: ["plannotator inbox --background"] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe("deny");
		}
		for (const command of ["plannotator review", "plannotator annotate plan.md --gate --json"]) {
			await app.before("shell", { command }, "socket");
		}
	} finally { await app.cleanup?.(); }
});

test("PR leads cannot ask users through current or stale tools, but ordinary chat can", async () => {
	const app = await harness();
	try {
		expect((await app.modelContext("doc")).tools).not.toHaveProperty("question");
		expect((await app.modelContext("socket")).tools).toHaveProperty("question");
		await expect(app.before("question", {}, "doc")).rejects.toThrow("shepherd.tell_origin");
		await expect(app.before("shepherd_ask", {}, "doc")).rejects.toThrow("shepherd.tell_origin");
		await expect(app.call("ask", {}, "doc")).rejects.toThrow("Missing tool");
		await app.before("question", {}, "socket");
	} finally { await app.cleanup?.(); }
});

test("track and untrack cannot take or remove another campaign's PR", async () => {
	const app = await harness();
	const previousPath = process.env.PATH;
	const gh = join(state, "gh");
	writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ url: entries[1].pr.url, title: entries[1].pr.title })}'\n`, { mode: 0o700 });
	process.env.PATH = `${state}:${previousPath ?? ""}`;
	try {
		await expect(app.call("track", { pr: entries[1].pr.url })).rejects.toThrow("different campaigns");
		await expect(app.call("untrack", { pr: entries[1].pr.url })).rejects.toThrow("different campaigns");
		expect(app.removed).toEqual([]);
		await app.call("untrack", { pr: entries[1].pr.url }, "renewal");
		expect(app.removed).toContain("pr/acme/core/2");
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		await app.cleanup?.();
	}
});

const pullRequest = { state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED", headRefOid: "abc1234", mergedAt: null, mergeCommit: null, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] }, latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { totalCount: 0, nodes: [] } };
const graphql = JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest }, p1: { pullRequest } } });
const opencodeLog = join(state, "opencode.log");
const docCursor = "cursor/acme/docs/1";
const coreCursor = "cursor/acme/core/2";

// Fake gh and opencode commands for the plugin's child processes. Each opencode call is logged.
function commands(opencode: { code: number; stdout?: string; stderr?: string } = { code: 0, stdout: "{}" }, response = graphql) {
	const previous = process.env.PATH;
	rmSync(opencodeLog, { force: true });
	writeFileSync(join(state, "gh"), `#!/bin/sh\nprintf '%s\\n' '${response}'\n`, { mode: 0o700 });
	writeFileSync(join(state, "opencode"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${opencodeLog}'\nif [ "${opencode.code}" = "0" ]; then\nif [ "$*" = "api get /api/session/active" ]; then cat '${join(state, "active.json")}'; exit 0; fi\ncase "$3" in *cursor=page-two*) cat '${join(state, "children-next.json")}'; exit 0;; /api/session\\?*) cat '${join(state, "children.json")}'; exit 0;; esac\nfi\nprintf '%s' '${opencode.stdout ?? ""}'\nprintf '%s' '${opencode.stderr ?? ""}' >&2\nexit ${opencode.code}\n`, { mode: 0o700 });
	process.env.PATH = `${state}:${previous ?? ""}`;
	return {
		calls: () => (existsSync(opencodeLog) ? readFileSync(opencodeLog, "utf8").trim().split("\n").filter(Boolean) : []),
		restore() {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
		},
	};
}

async function until(check: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!check() && Date.now() < end) await Bun.sleep(10);
	return check();
}

const migrated = () => new Map<string, unknown>([["native-flow/acme/docs/1", true], ["native-flow/acme/core/2", true]]);
const wakeCall = `api get /api/location?location[directory]=${encodeURIComponent(HOME)}`;

function stalledReview(complete = false) {
	const review = complete ? completeRound() : round();
	review.leadSessionID = "doc";
	const snapshot = { ...pullRequest, headRefOid: revision.head, baseRefOid: revision.base };
	const response = JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: snapshot } } });
	const stored = new Map<string, unknown>([
		["review/acme/docs/1", review.id],
		[`review-round/acme/docs/1/${review.id}`, review],
		["review-recovery/acme/docs/1", { planID: review.id, paused: false, reason: "Review is active", updatedAt: Date.parse(review.createdAt) }],
		[docCursor, baseline(parse(response, 1)[0]!)],
	]);
	return { review, stored, response };
}

test("a stalled unstarted panel gets one owning-lead recovery message across poller restarts", async () => {
	const { stored, response } = stalledReview();
	const tools = commands(undefined, response);
	try {
		for (let poll = 0; poll < 2; poll++) {
			const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
			try {
				await app.settled();
				expect(app.sent).toHaveLength(poll === 0 ? 1 : 0);
				if (!poll) {
					expect(app.sent[0]).toMatchObject({ sessionID: "doc", metadata: { source: "pr-shepherd-review-recovery", authority: "observation" } });
					expect(app.sent[0].text).toContain("no advisor sessions");
					expect(app.sent[0].text).toContain("Not approval");
					expect(app.sent[0].text).toContain("Advisor panel recovery");
				}
				expect(app.created).toEqual([]);
			} finally { await app.cleanup?.(); }
		}
	} finally { tools.restore(); }
});

test("a fully reported panel gets a synthesis reminder, not a fabricated conclusion or approval", async () => {
	const { stored, response } = stalledReview(true);
	const tools = commands(undefined, response);
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
	try {
		await app.settled();
		expect(app.sent.map((message) => message.sessionID)).toEqual(["doc"]);
		expect(app.sent[0].text).toContain("final scorecard");
		expect(app.sent[0].text).toContain("Not approval");
		expect((await app.call("status", {}, "socket")).content).toContain("no final scorecard");
		expect(app.created).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("an idle advisor without a saved report is named for recovery instead of replaced", async () => {
	const { stored, response, review } = stalledReview(true);
	review.reports.pop();
	const children = ["child-behavior", "child-design"].map((id) => ({ id, created: Date.parse("2026-12-01T00:01Z"), updated: Date.parse("2026-12-01T00:02Z") }));
	const tools = commands(undefined, response);
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, children });
	try {
		await app.settled();
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0].text).toContain("missing saved reports");
		expect(app.sent[0].text).toContain("child-design");
		expect(app.sent[0].text).not.toContain("child-behavior");
		expect(app.created).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("recovery follows child-session pages before calling a panel unstarted", async () => {
	const { stored, response } = stalledReview();
	const tools = commands(undefined, response);
	const children = [{ id: "later-page-advisor", created: Date.parse("2026-12-01T00:01Z"), updated: Date.parse("2026-12-01T00:02Z") }];
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, children, childPageSize: 1 });
	try {
		await app.settled();
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0].text).toContain("later-page-advisor");
		expect(app.sent[0].text).not.toContain("no advisor sessions");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("recovery cannot wake a lead whose workspace is missing", async () => {
	const { stored, response } = stalledReview();
	const tools = commands(undefined, response);
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, sessionDirectory: join(state, "missing-review-workspace") });
	try {
		await app.settled();
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("an interrupted lead stays stopped even when panel recovery is enabled", async () => {
	const { stored, response } = stalledReview();
	const tools = commands(undefined, response);
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, leadOutcome: "interrupted" });
	try {
		await app.settled();
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

function idleFailure(at: number, type = "provider.auth", reset = at + 60 * 60_000) {
	const message = `Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/abc $1002.43 of $1000.00 used; resets ${new Date(reset).toISOString()}. Limit: Per-API key limit.`;
	return JSON.stringify({ data: [{ id: "msg_idle", type: "idle", outcome: "failed", time: { created: at }, error: { type, message } }] });
}

test("a lead that failed on a spend limit is retried once after the reset, not on every poll", async () => {
	const failedAt = Date.now() - 3 * 60 * 60_000;
	const tools = commands({ code: 0, stdout: idleFailure(failedAt) });
	const stored = new Map<string, unknown>();
	try {
		for (let poll = 0; poll < 2; poll++) {
			const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, leadOutcome: "failed" });
			try {
				await app.settled();
				expect(app.sent).toHaveLength(poll === 0 ? 1 : 0);
				if (!poll) {
					expect(app.sent[0]).toMatchObject({ sessionID: "doc", metadata: { source: "pr-shepherd-provider-retry", authority: "observation" } });
					expect(app.sent[0].text).toContain("your last turn failed");
					expect(app.sent[0].text).toContain("provider.auth: Key limit exceeded (daily limit).");
					expect(app.sent[0].text).toContain("retry 1");
					expect(app.sent[0].text).toContain("at least 3 hours");
					expect(app.sent[0].text).toContain("Not approval");
					expect(app.sent[0].text).not.toContain("openrouter.ai");
				}
			} finally { await app.cleanup?.(); }
		}
		expect(tools.calls()).toContain("api get /api/session/doc/message?type=idle&limit=1&order=desc");
	} finally { tools.restore(); }
});

test("a lead stays quiet until the named spend-limit reset passes", async () => {
	const failedAt = Date.now() - 60_000;
	const tools = commands({ code: 0, stdout: idleFailure(failedAt, "provider.auth", Date.now() + 60 * 60_000) });
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, leadOutcome: "failed" });
	try {
		await app.settled();
		expect(app.sent).toEqual([]);
		expect(app.stored.get("retry/acme/docs/1")).toEqual({ since: failedAt, failedAt, attempts: 0 });
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("a lead whose persistent planner failed on a provider error is told to resume that planner", async () => {
	const tools = commands({ code: 0, stdout: idleFailure(Date.now() - 2 * 60 * 60_000) });
	const stored = new Map<string, unknown>([["execution/doc/planner", "planner"]]);
	const children = [{ id: "planner", agent: "pr-planner", created: 0, updated: 0 }];
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, children, leadOutcome: "succeeded", outcomes: { planner: "failed" } });
	try {
		await app.settled();
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0].sessionID).toBe("doc");
		expect(app.sent[0].text).toContain("your persistent planner (planner) failed");
		expect(app.sent[0].text).toContain("same sessionID");
		expect(tools.calls()).toContain("api get /api/session/planner/message?type=idle&limit=1&order=desc");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("provider retries skip busy leads and failures that are not provider errors", async () => {
	for (const scenario of ["busy", "unknown-error"]) {
		const failedAt = Date.now() - 3 * 60 * 60_000;
		const tools = commands({ code: 0, stdout: idleFailure(failedAt, scenario === "unknown-error" ? "unknown" : "provider.auth") });
		const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, leadOutcome: "failed", running: scenario === "busy" ? new Set(["doc"]) : undefined });
		try {
			await app.settled();
			expect(app.sent).toEqual([]);
		} finally { await app.cleanup?.(); tools.restore(); }
	}
});

test("a lead that keeps failing after the last retry is escalated to its origin once", async () => {
	const failedAt = Date.now() - 3 * 60 * 60_000;
	const tools = commands({ code: 0, stdout: idleFailure(failedAt, "provider.transport", 0) });
	const stored = new Map<string, unknown>([["retry/acme/docs/1", { since: failedAt - 1, failedAt: failedAt - 1, attempts: 6, sentFor: failedAt - 1 }]]);
	try {
		for (let poll = 0; poll < 2; poll++) {
			const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, leadOutcome: "failed" });
			try {
				await app.settled();
				expect(app.sent).toHaveLength(poll === 0 ? 1 : 0);
				if (!poll) {
					expect(app.sent[0].sessionID).toBe("socket");
					expect(app.sent[0].text).toContain("PR lead blocker");
					expect(app.sent[0].text).toContain("after 6 retries");
					expect(app.sent[0].text).toContain("stopped retrying");
				}
			} finally { await app.cleanup?.(); }
		}
	} finally { tools.restore(); }
});

test("a retried lead does not also get a panel recovery reminder in the same poll", async () => {
	const { stored, response } = stalledReview();
	const tools = commands({ code: 0, stdout: idleFailure(Date.now() - 3 * 60 * 60_000) }, response);
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, leadOutcome: "failed" });
	try {
		await app.settled();
		expect(app.sent.map((message) => message.metadata)).toEqual([{ source: "pr-shepherd-provider-retry", authority: "observation" }]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("held, legacy, stale, finished, and recently active rounds never get recovery reminders", async () => {
	for (const scenario of ["held", "legacy", "stale-head", "stale-base", "finished", "recent"]) {
		const { stored, review, response } = stalledReview();
		const recoveryKey = "review-recovery/acme/docs/1";
		if (scenario === "held") stored.set(recoveryKey, { planID: review.id, paused: true, reason: "The user withdrew approval", updatedAt: 0 });
		if (scenario === "legacy") stored.delete(recoveryKey);
		if (scenario === "stale-head") review.revision = { ...review.revision, head: "c".repeat(40) };
		if (scenario === "stale-base") review.revision = { ...review.revision, base: "c".repeat(40) };
		if (scenario === "finished") review.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
		if (scenario === "recent") stored.set(recoveryKey, { planID: review.id, paused: false, reason: "Just resumed", updatedAt: Date.now() });
		const tools = commands(undefined, response);
		const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
		try {
			await app.settled();
			expect(app.sent).toEqual([]);
		} finally { await app.cleanup?.(); tools.restore(); }
	}
});

test("busy leads and advisors stay quiet; idle advisors get a reminder only after ten minutes", async () => {
	const children = [{ id: "child-design", created: Date.parse("2026-12-01T00:01Z"), updated: Date.parse("2026-12-01T00:02Z") }];
	for (const scenario of ["busy-lead", "busy-advisor", "recent-advisor"]) {
		const { stored, response } = stalledReview();
		const running = new Set(scenario === "busy-lead" ? ["doc"] : scenario === "busy-advisor" ? ["child-design"] : []);
		const tools = commands(undefined, response);
		const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, running, children: scenario === "recent-advisor" ? [{ ...children[0], updated: Date.now() }] : children });
		try {
			await app.settled();
			expect(app.sent).toEqual([]);
		} finally { await app.cleanup?.(); tools.restore(); }
	}
});

test("a busy descendant from an older helper prevents recovery from starting overlapping work", async () => {
	const { stored, response } = stalledReview();
	const tools = commands(undefined, response);
	const app = await harness({
		directory: HOME, entries: [entries[0]], tracking: true, stored, running: new Set(["nested-writer"]),
		children: [{ id: "nested-writer", parentID: "helper", created: Date.parse("2026-12-01T00:01Z"), updated: Date.parse("2026-12-01T00:02Z") }],
	});
	try {
		await app.settled();
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("a lost recovery delivery reply reuses the same message ID after restart", async () => {
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const { stored, response } = stalledReview();
	const accepted = new Map<string, string>();
	const tools = commands(undefined, response);
	try {
		for (let poll = 0; poll < 3; poll++) {
			const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, accepted, afterDelivery() { if (!poll) throw new Error("Reply lost"); } });
			try { await app.settled(); }
			finally { await app.cleanup?.(); }
		}
		expect(accepted.size).toBe(1);
		expect([...accepted.values()][0]).toContain("no advisor sessions");
	} finally { tools.restore(); errors.mockRestore(); }
});

test("panel progress permits a new reminder without replaying old missing-report work", async () => {
	const { stored, response, review } = stalledReview();
	const tools = commands(undefined, response);
	const sent: string[] = [];
	try {
		for (let poll = 0; poll < 3; poll++) {
			if (poll === 1) review.reports = completeRound().reports.slice(0, 1);
			if (poll === 2) review.reports = completeRound().reports;
			const children = poll ? ["child-behavior", "child-design"].map((id) => ({ id, created: Date.parse("2026-12-01T00:01Z"), updated: Date.parse("2026-12-01T00:02Z") })) : [];
			const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, children });
			try {
				await app.settled();
				sent.push(...app.sent.map((message) => message.text));
			} finally { await app.cleanup?.(); }
		}
		expect(sent).toHaveLength(3);
		expect(sent[0]).toContain("no advisor sessions");
		expect(sent[1]).toContain("missing saved reports: design");
		expect(sent[2]).toContain("final scorecard");
	} finally { tools.restore(); }
});

test("an explicit recovery rearm can send a new reminder, while its tool retry cannot", async () => {
	const { stored, response } = stalledReview();
	const accepted = new Map<string, string>();
	const tools = commands(undefined, response);
	const realNow = Date.now;
	let clock: ReturnType<typeof spyOn> | undefined;
	try {
		let app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, accepted });
		try { await app.settled(); }
		finally { await app.cleanup?.(); }
		const control = await harness({ stored });
		try { await control.call("review_recovery", { paused: false, reason: "Review work is permitted again" }, "doc"); }
		finally { await control.cleanup?.(); }
		clock = spyOn(Date, "now").mockImplementation(() => realNow() + 11 * 60_000);
		app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, accepted });
		try { await app.settled(); }
		finally { await app.cleanup?.(); }
		expect(accepted.size).toBe(2);
		const retry = await harness({ stored });
		try { await retry.call("review_recovery", { paused: false, reason: "Review work is permitted again" }, "doc"); }
		finally { await retry.cleanup?.(); }
		clock.mockRestore();
		clock = spyOn(Date, "now").mockImplementation(() => realNow() + 22 * 60_000);
		app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, accepted });
		try { await app.settled(); }
		finally { await app.cleanup?.(); }
		expect(app.sent.filter((message) => message.sessionID === "doc")).toEqual([]);
		expect(app.sent.map((message) => message.sessionID)).toEqual(["socket"]);
		expect(app.sent[0].text).toContain("still stalled");
		expect(accepted.size).toBe(2);
		// A later poll does not duplicate the parent stall alert.
		clock.mockRestore();
		clock = spyOn(Date, "now").mockImplementation(() => realNow() + 33 * 60_000);
		app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, accepted });
		try { await app.settled(); }
		finally { await app.cleanup?.(); }
		expect(app.sent).toEqual([]);
	} finally { clock?.mockRestore(); tools.restore(); }
});

test("malformed recovery state cannot turn into a new wake", async () => {
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const { stored, response, review } = stalledReview();
	stored.set("review-recovery/acme/docs/1", { planID: review.id, paused: false, reason: "active", updatedAt: 0, notice: false });
	const tools = commands(undefined, response);
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
	try {
		await app.settled();
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); errors.mockRestore(); }
});

test("the running poller consumes bot no-findings updates without waking a lead", async () => {
	const current = { ...pullRequest, comments: { nodes: [{ id: "bot-comment", author: { login: "coderabbitai", __typename: "Bot" }, body: "No new comments.", url: "https://github.com/acme/docs/pull/1#issuecomment-1", createdAt: "2026-11-04T00:00:00Z", lastEditedAt: null }] } };
	const tools = commands(undefined, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: current }, p1: { pullRequest } } }));
	const stored = migrated();
	stored.set(docCursor, { seen: [], checks: "SUCCESS", reviewDecision: "REVIEW_REQUIRED", state: "OPEN", headOid: "abc1234", pending: [], firstPendingAt: null, lastNewAt: null });
	const app = await harness({ directory: HOME, tracking: true, stored });
	try {
		expect(await until(() => JSON.stringify(stored.get(docCursor)).includes("bot-comment@"))).toBe(true);
		expect(stored.get(docCursor)).toMatchObject({ pending: [] });
		expect(app.sent).toEqual([]);
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});

test("busy leads collect durable changes and get one digest after they become idle", async () => {
	const stored = migrated();
	stored.set(docCursor, baseline(parse(graphql, 2)[0]!));
	const running = new Set(["doc"]);
	const comment = (id: string) => ({ id, author: { login: "alex" }, body: `Please fix ${id}`, url: `https://comments/${id}`, createdAt: "now" });
	let response = { ...pullRequest, comments: { nodes: [comment("one")] } };
	for (let poll = 0; poll < 4; poll++) {
		if (poll === 1) response = { ...pullRequest, comments: { nodes: [comment("one"), comment("two")] } };
		if (poll === 2) running.clear();
		const tools = commands(undefined, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: response } } }));
		const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, running });
		try {
			await app.settled();
			if (poll === 2) {
				expect(app.sent).toHaveLength(1);
				expect(app.sent[0].sessionID).toBe("doc");
				expect(app.sent[0].text).toContain("Please fix one");
				expect(app.sent[0].text).toContain("Please fix two");
			} else expect(app.sent).toEqual([]);
		} finally { await app.cleanup?.(); tools.restore(); }
	}
});

test("an accepted delivery with a lost reply retries the same ID after restart without losing newer changes", async () => {
	const errorLog = spyOn(console, "error").mockImplementation(() => {});
	try {
		const stored = migrated();
		stored.set(docCursor, baseline(parse(graphql, 2)[0]!));
		const accepted = new Map<string, string>();
		const comment = (id: string) => ({ id, author: { login: "alex" }, body: `Fix ${id}`, createdAt: "now" });
		for (let poll = 0; poll < 4; poll++) {
			const response = { ...pullRequest, comments: { nodes: [comment("one"), ...(poll ? [comment("two")] : [])] } };
			const tools = commands(undefined, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: response } } }));
			const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored, accepted, afterDelivery() { if (!poll) throw new Error("Reply lost after admission"); } });
			try {
				await app.settled();
			} finally { await app.cleanup?.(); tools.restore(); }
		}
		expect(accepted.size).toBe(2);
		expect([...accepted.values()].filter((text) => text.includes("Fix one"))).toHaveLength(1);
		expect([...accepted.values()].filter((text) => text.includes("Fix two"))).toHaveLength(1);
	} finally { errorLog.mockRestore(); }
});

test("a lead's confirmed ready action stays quiet while a later human draft change still wakes it", async () => {
	const stored = migrated();
	stored.set(docCursor, baseline({ ...parse(graphql, 2)[0]!, isDraft: true }));
	const tools = commands();
	const lead = await harness({ stored });
	try { await lead.after(`gh pr ready ${entries[0].pr.url}`); }
	finally { await lead.cleanup?.(); }
	try {
		let app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
		await app.settled();
		expect(app.sent).toEqual([]);
		await app.cleanup?.();
		const draft = { ...pullRequest, isDraft: true };
		writeFileSync(join(state, "gh"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: draft } } })}'\n`, { mode: 0o700 });
		app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
		try {
			await app.settled();
			expect(app.sent[0].text).toContain("changed to draft");
		} finally { await app.cleanup?.(); }
	} finally { tools.restore(); }
});

test("persistent missing GitHub data wakes only the affected lead once, not its parent", async () => {
	const stored = migrated();
	stored.set(docCursor, baseline(parse(graphql, 2)[0]!));
	let notifications = 0;
	for (let poll = 0; poll < 4; poll++) {
		const tools = commands(undefined, JSON.stringify({ data: { viewer: { login: "ada" }, p0: null } }));
		const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
		try {
			await app.settled();
			notifications += app.sent.length;
			for (const sent of app.sent) {
				expect(sent.sessionID).toBe("doc");
				expect(sent.text).toContain("GitHub monitoring");
			}
			expect(notifications).toBe(poll < 2 ? 0 : 1);
		} finally { await app.cleanup?.(); tools.restore(); }
	}
});

test("close and reopen wake only the lead and preserve watching between polls", async () => {
	const stored = migrated();
	stored.set(`pr/acme/docs/1`, entries[0]);
	stored.set(docCursor, baseline(parse(graphql, 2)[0]!));
	for (const status of ["CLOSED", "CLOSED", "OPEN"]) {
		const response = { ...pullRequest, state: status };
		const tools = commands(undefined, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: response } } }));
		const before = stored.get(docCursor);
		const app = await harness({ directory: HOME, entries: [], tracking: true, stored });
		try {
			await app.settled();
			const previousState = (before as { state: string }).state;
			expect(app.sent.map((message) => message.sessionID)).toEqual(status === previousState ? [] : ["doc"]);
			expect(stored.has(`pr/acme/docs/1`)).toBe(status === "OPEN");
			expect(stored.has(`closed/acme/docs/1`)).toBe(status === "CLOSED");
		} finally { await app.cleanup?.(); tools.restore(); }
	}
});

test("confirmed thread resolutions by the lead do not wake it again", async () => {
	const thread = { id: "thread-1", isResolved: false, isOutdated: false, path: "a.ts", comments: { nodes: [] } };
	const before = { ...pullRequest, reviewThreads: { totalCount: 1, nodes: [thread] } };
	const response = (pr: typeof before) => JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: pr } } });
	const stored = migrated();
	stored.set(docCursor, baseline(parse(response(before), 1)[0]!));
	const tools = commands(undefined, response({ ...before, reviewThreads: { totalCount: 1, nodes: [{ ...thread, isResolved: true }] } }));
	const lead = await harness({ stored });
	try { await lead.after(`gh api graphql -f 'query=mutation { resolveReviewThread(input:{threadId:"thread-1"}) { thread { isResolved } } }'`); }
	finally { await lead.cleanup?.(); }
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
	try {
		await app.settled();
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("tracking a closed PR reuses its existing lead instead of creating a second watcher", async () => {
	const tools = commands();
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify({ url: entries[0].pr.url, title: entries[0].pr.title })}'; else printf '%s\\n' '${graphql}'; fi\n`, { mode: 0o700 });
	const stored = new Map<string, unknown>([["closed/acme/docs/1", entries[0]], ["route/doc", entries[0]], ["pulse", Date.now()]]);
	const app = await harness({ entries: [], stored });
	try {
		const result = await app.call("track", { pr: entries[0].pr.url });
		expect(result.content).toContain("PR lead session doc");
		expect(app.created).toEqual([]);
		expect(app.sent).toEqual([]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("an own write to another repo cannot suppress a change on this PR", async () => {
	const stored = migrated();
	stored.set(docCursor, baseline({ ...parse(graphql, 2)[0]!, isDraft: true }));
	const tools = commands();
	const lead = await harness({ stored });
	try { await lead.after("gh pr ready 1 --repo=acme/other"); }
	finally { await lead.cleanup?.(); }
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, stored });
	try {
		await app.settled();
		expect(app.sent).toHaveLength(1);
		expect(app.sent[0].text).toContain("marked ready");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("every folder keeps the poller loaded while no session is active", async () => {
	const app = await harness();
	try {
		const config = JSON.parse(readFileSync(join(HOME, "opencode.json"), "utf8"));
		expect(config.experimental.location_idle_timeout).toBe(false);
	} finally { await app.cleanup?.(); }
});

test("the poller reads GitHub even when the OpenCode command fails", async () => {
	const tools = commands({ code: 1, stderr: "opencode is unavailable" });
	const app = await harness({ directory: HOME, tracking: true, stored: migrated() });
	try {
		expect(await until(() => app.stored.has(docCursor) && app.stored.has(coreCursor))).toBe(true);
		expect(app.stored.get("pulse")).toBeNumber();
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});

test("the poller does not rename PR sessions", async () => {
	const tools = commands();
	const app = await harness({ directory: HOME, tracking: true, stored: migrated() });
	try {
		expect(await until(() => app.stored.has(docCursor))).toBe(true);
		expect(app.renamed).toEqual([]);
		expect(tools.calls()).toEqual([]);
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});

test("other folders leave a live poller alone", async () => {
	const tools = commands();
	const app = await harness({ tracking: true, stored: new Map([["pulse", Date.now()]]) });
	try {
		await Bun.sleep(300);
		expect(tools.calls()).toEqual([]);
		expect(app.renamed).toEqual([]);
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});

test("one folder loads a stopped poller, and only loads it", async () => {
	const tools = commands();
	const stored = new Map<string, unknown>([["pulse", Date.now() - 10 * 60_000]]);
	const first = await harness({ tracking: true, stored });
	let second: Awaited<ReturnType<typeof harness>> | undefined;
	try {
		expect(await until(() => tools.calls().length > 0)).toBe(true);
		second = await harness({ tracking: true, stored });
		await Bun.sleep(300);
		expect(tools.calls()).toEqual([wakeCall]);
	} finally {
		await first.cleanup?.();
		await second?.cleanup?.();
		tools.restore();
	}
});

test("folders that load at the same time wake the poller once", async () => {
	const tools = commands();
	const stored = new Map<string, unknown>([["pulse", Date.now() - 10 * 60_000]]);
	const apps = await Promise.all(Array.from({ length: 8 }, () => harness({ tracking: true, stored })));
	try {
		expect(await until(() => tools.calls().length > 0)).toBe(true);
		await Bun.sleep(300);
		expect(tools.calls()).toEqual([wakeCall]);
	} finally {
		for (const app of apps) await app.cleanup?.();
		tools.restore();
	}
});

test("a poller that never ran is loaded without waiting", async () => {
	const tools = commands();
	const app = await harness({ tracking: true });
	try {
		expect(await until(() => tools.calls().length > 0)).toBe(true);
		await Bun.sleep(300);
		expect(tools.calls()).toEqual([wakeCall]);
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});

test("the poller stops tracking a deleted PR session, but not after a lookup error", async () => {
	for (const [failure, kept] of [[notFound(), false], [new Error("database is locked"), true]] as const) {
		const tools = commands();
		const app = await harness({ directory: HOME, tracking: true, stored: migrated(), lookupError: (id) => (id === "core" ? failure : undefined) });
		try {
			expect(await until(() => app.stored.has(docCursor))).toBe(true);
			expect(app.removed.includes("pr/acme/core/2")).toBe(!kept);
			expect(app.stored.has(coreCursor)).toBe(kept);
		} finally {
			await app.cleanup?.();
			tools.restore();
		}
	}
});

test("parent updates still work after the lead's folder is deleted", async () => {
	const deleted = join(state, "deleted-worktree");
	const app = await harness({ directory: deleted, sessionDirectory: deleted });
	try {
		await app.call("tell_origin", { text: "Cleanup is blocked" }, "doc");
		expect(app.sent[0]).toMatchObject({ sessionID: "socket", metadata: { authority: "agent" } });
	} finally { await app.cleanup?.(); }
});

test("new leads are archived before their first task and keep the parent route", async () => {
	const tools = commands();
	const pr = { url: "https://github.com/acme/new/pull/3", title: "fix: new" };
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then\nprintf '%s\\n' '${JSON.stringify(pr)}'\nelse\nprintf '%s\\n' '${graphql}'\nfi\n`, { mode: 0o700 });
	const stored = new Map<string, unknown>([["pulse", Date.now()]]);
	const app = await harness({ stored, onSynthetic(sessionID) {
		if (sessionID.startsWith("created-")) expect(tools.calls()).toContain(`api patch /api/session/${sessionID} --data {"archived":true}`);
	} });
	try {
		await app.call("track", { pr: pr.url });
		expect(app.created).toHaveLength(1);
		expect(app.created[0].agent).toBe("pr-lead");
		expect(app.created[0].model).toEqual({ providerID: "openrouter", id: "openai/gpt-6-luna", variant: "high" });
		expect(app.stored.get(`execution/${app.created[0].id}/enabled`)).toBe(true);
		expect(app.stored.get("pr/acme/new/3")).toMatchObject({ sessionID: app.created[0].id, origin: "socket" });
		expect(app.sent[0].text).toContain('Follow "Taking over a PR"');
		expect(app.sent[0].text).toContain("Not from the user; not approval.");
		expect(app.sent[0].text.length).toBeLessThan(800);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("failed archiving never tracks or wakes a new lead and removes the orphan session", async () => {
	const tools = commands({ code: 1, stderr: "archive failed" });
	writeFileSync(join(state, "gh"), `#!/bin/sh\nprintf '%s\\n' '{"url":"https://github.com/acme/new/pull/3","title":"fix: new"}'\n`, { mode: 0o700 });
	const app = await harness();
	try {
		await expect(app.call("track", { pr: "https://github.com/acme/new/pull/3" })).rejects.toThrow("archive failed");
		expect(app.sent).toEqual([]);
		expect(app.stored.has("pr/acme/new/3")).toBe(false);
		expect(app.deletedSessions).toEqual([app.created[0].id]);
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("lead trees cannot open user permission prompts, but parent agents can", async () => {
	const app = await harness();
	try {
		for (const [sessionID, agent, denied] of [["doc", "pr-lead", true], ["helper", "build", true], ["socket", "build", false]] as const) {
			const event: PermissionEvent = { sessionID: sessionID as PermissionEvent["sessionID"], agent: agent as PermissionEvent["agent"], action: "edit", effect: "ask", resources: ["test.ts"] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe(denied ? "deny" : "ask");
			if (denied) expect(event.message).toContain("shepherd.tell_origin");
		}
		await expect(app.before("question", {}, "helper", "build")).rejects.toThrow("shepherd.tell_origin");
	} finally { await app.cleanup?.(); }
});

test("completed leads can still send cleanup blockers without appearing in active inventory", async () => {
	const app = await harness({ entries: [entries[1]] });
	try {
		app.stored.set("route/doc", entries[0]);
		await app.call("tell_origin", { text: "Cleanup is blocked" }, "helper");
		expect(app.sent[0]).toMatchObject({ sessionID: "socket", metadata: { authority: "agent" } });
		expect((await app.call("status", { all: true })).content).not.toContain("docs");
		await expect(app.call("send", { sessionID: "core", text: "Merge" }, "helper")).rejects.toThrow("different campaigns");
	} finally { await app.cleanup?.(); }
});

test("the poller preserves the parent route before forgetting a merged PR", async () => {
	const current = { ...pullRequest, state: "MERGED" };
	const tools = commands(undefined, JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: current }, p1: { pullRequest } } }));
	const stored = migrated();
	stored.set(docCursor, { seen: [], checks: "SUCCESS", reviewDecision: "REVIEW_REQUIRED", state: "OPEN", headOid: "abc1234", pending: [], firstPendingAt: null, lastNewAt: null });
	const app = await harness({ directory: HOME, tracking: true, stored });
	try {
		expect(await until(() => app.removed.includes("pr/acme/docs/1"))).toBe(true);
		expect(app.sent.map((message) => message.sessionID)).toEqual(["doc"]);
		expect(app.stored.get("route/doc")).toMatchObject({ sessionID: "doc", origin: "socket" });
		await app.call("tell_origin", { text: "Post-merge check failed" }, "doc");
		expect(app.sent.at(-1)).toMatchObject({ sessionID: "socket", metadata: { senderSessionID: "doc", authority: "agent" } });
		expect((await app.call("status", { all: true })).content).not.toContain("docs");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("tell_origin strips a duplicate leading PR link and review_detail returns full advisor evidence", async () => {
	const tools = commands();
	const pr = entries[0].pr;
	writeFileSync(join(state, "gh"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ ...pr, state: "OPEN", headRefOid: revision.head, baseRefOid: revision.base })}'\n`, { mode: 0o700 });
	const app = await harness();
	try {
		await app.call("tell_origin", { text: `[${pr.title}](${pr.url}): Ready for review` }, "doc");
		expect(app.sent[0].text.split(pr.url).length - 1).toBe(1);
		expect(app.sent[0].text).toContain("Ready for review");
		const reviewed = completeRound();
		reviewed.leadSessionID = "doc";
		reviewed.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
		app.stored.set("review/acme/docs/1", reviewed.id);
		app.stored.set(`review-round/acme/docs/1/${reviewed.id}`, reviewed);
		const detail = await app.call("review_detail", { pr: pr.url }, "socket");
		expect(detail.content).toContain("No production load test.");
		expect(detail.content).toContain("Lead synthesis");
		await expect(app.call("review_detail", { pr: pr.url }, "renewal")).rejects.toThrow("different campaigns");
		await expect(app.call("review_detail", { pr: pr.url }, "helper", "pr-advisor")).rejects.toThrow("Advisors");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("untrack clears active review pointers and poller holds wakes while an advisor child is busy", async () => {
	const tools = commands();
	const pr = entries[0].pr;
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify({ url: pr.url, title: pr.title })}'; else printf '%s\\n' '${graphql}'; fi\n`, { mode: 0o700 });
	const stored = new Map<string, unknown>([
		["review/acme/docs/1", "round-1"],
		["review-recovery/acme/docs/1", { planID: "round-1", paused: false, reason: "active", updatedAt: 0 }],
	]);
	const app = await harness({ stored });
	try {
		await app.call("untrack", { pr: pr.url }, "socket");
		expect(app.removed).toContain("review/acme/docs/1");
		expect(app.removed).toContain("review-recovery/acme/docs/1");
	} finally { await app.cleanup?.(); tools.restore(); }

	// Active advisor child prevents observation digest wake until idle.
	const pollStored = migrated();
	pollStored.set(docCursor, baseline(parse(graphql, 2)[0]!));
	const comment = { id: "c1", author: { login: "alex" }, body: "Please check", url: "https://comments/c1", createdAt: "now" };
	const resp = JSON.stringify({ data: { viewer: { login: "ada" }, p0: { pullRequest: { ...pullRequest, comments: { nodes: [comment] } } } } });
	const pollTools = commands(undefined, resp);
	const busyChild = await harness({
		directory: HOME, entries: [entries[0]], tracking: true, stored: pollStored,
		running: new Set(["child-adv"]),
		children: [{ id: "child-adv", created: Date.now(), updated: Date.now() }],
	});
	try {
		await busyChild.settled();
		expect(busyChild.sent).toEqual([]);
	} finally { await busyChild.cleanup?.(); pollTools.restore(); }
});

test("non-lead origin subagents cannot call shepherd.send and do not see it in tools", async () => {
	const app = await harness({
		children: [{ id: "origin-worker", parentID: "socket", agent: "general", created: Date.now(), updated: Date.now() }],
	});
	try {
		const ctx = await app.modelContext("origin-worker", "general");
		expect(ctx.tools).not.toHaveProperty("shepherd_send");
		await expect(app.call("send", { sessionID: "doc", text: "Hi" }, "origin-worker", "general")).rejects.toThrow("Subagents return results");
	} finally { await app.cleanup?.(); }
});

test("shepherd.approve verifies user prompts and question answers, supports campaign policy, and blocks unverified relays", async () => {
	const tools = commands();
	const pr1 = entries[0].pr;
	const pr3 = { url: "https://github.com/acme/new/pull/3", title: "fix: new" };
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then\ncase "$3" in */pull/3) printf '%s\\n' '${JSON.stringify(pr3)}';; *) printf '%s\\n' '${JSON.stringify(pr1)}';; esac\nelse\nprintf '%s\\n' '${graphql}'\nfi\n`, { mode: 0o700 });
	const stored = new Map<string, unknown>([["pulse", Date.now()]]);
	const app = await harness({ stored, owner: "Madison" });
	try {
		// Fails when no user turn has been recorded.
		await expect(app.call("approve", { pr: pr1.url, scope: "merge" }, "socket")).rejects.toThrow("No verified Madison message");

		// Real user prompt enables single-PR merge approval (which covers ready + reviewers + merge).
		await app.userPrompt("approved, merge when atchad signs off", "socket", "msg_u1");
		const res = await app.call("approve", { pr: pr1.url, scope: "merge", reviewers: ["atchad"], note: "squash via queue" }, "socket");
		expect(res.content).toContain("Verified merge approval (msg_u1)");
		expect(app.sent[0]).toMatchObject({
			sessionID: "doc",
			metadata: { source: "pr-shepherd-approval", authority: "user-attested", messageID: "msg_u1", scope: "merge" },
		});
		expect(app.sent[0].text).toContain("verified approval from Madison");
		expect(app.sent[0].text).toContain('Madison wrote: "approved, merge when atchad signs off"');
		expect(app.sent[0].text).toContain("Reviewers: atchad");
		expect(app.sent[0].text).not.toContain("not approval");

		// After a lead tells origin, implicit approval is blocked until a new user turn or question answer.
		await app.call("tell_origin", { text: "Ready?" }, "doc");
		await expect(app.call("approve", { pr: pr1.url, scope: "ready" }, "socket")).rejects.toThrow("No verified Madison message");

		// Native question answer unlocks campaign standing policy and propagates to newly tracked PRs.
		await app.questionAnswer([["Approve all through merge (Recommended)"]], "socket", "msg_q1");
		const camp = await app.call("approve", { campaign: true, scope: "merge" }, "socket");
		expect(camp.content).toContain("Verified campaign merge approval (msg_q1)");
		await app.call("track", { pr: pr3.url }, "socket");
		const handoffMsg = app.sent.find((m) => m.sessionID === app.created[0].id);
		expect(handoffMsg?.text).toContain("Active verified campaign approvals");
		expect(handoffMsg?.text).toContain("msg_q1");

		// Revoke removes grant and notifies leads.
		await app.userPrompt("stop auto-merging", "socket", "msg_u2");
		const rev = await app.call("approve", { campaign: true, revoke: true }, "socket");
		expect(rev.content).toContain("Revoked campaign approval");
		expect(app.stored.has("approval/campaign/socket")).toBe(false);

		// Leads, advisors, and subagents cannot call or see shepherd.approve.
		expect((await app.modelContext("doc")).tools).not.toHaveProperty("shepherd_approve");
		expect((await app.modelContext("helper", "pr-advisor")).tools).not.toHaveProperty("shepherd_approve");
		await expect(app.call("approve", { pr: pr1.url, scope: "merge" }, "doc")).rejects.toThrow("parent session");
		await expect(app.before("shepherd_approve", {}, "doc")).rejects.toThrow("parent session");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("shepherd.status shows live lead activity, workspace health, cached GitHub state, advisor spawns, and approvals", async () => {
	const { stored, response } = stalledReview();
	stored.set("approval/campaign/socket", [{
		id: "g1", campaignID: "socket", originSessionID: "socket", target: "campaign", scope: "merge",
		messageID: "msg_u9", turnKind: "user", quote: "merge all", reviewers: ["atchad"], grantedAt: "2026-12-03T00:00:00Z",
	}]);
	const tools = commands(undefined, response);
	const app = await harness({
		entries: [entries[0]], stored, running: new Set(["doc"]),
		children: [{ id: "child-adv", created: Date.parse("2026-12-01T00:01Z"), updated: Date.now() }],
	});
	try {
		const out = (await app.call("status", {}, "socket")).content as string;
		expect(out).toContain("Lead: busy");
		expect(out).toContain("workspace ok");
		expect(out).toContain("GitHub (cached): ready, CI SUCCESS, review REVIEW_REQUIRED");
		expect(out).toContain("Approvals: merge (campaign; msg_u9; reviewers: atchad)");
		expect(out).toContain("0/2 reports (1 spawned, 0 running)");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("shepherd.status does not report a failed lead as idle", async () => {
	const tools = commands();
	const app = await harness({ entries: [entries[0]], leadOutcome: "failed" });
	try {
		const out = (await app.call("status", {}, "socket")).content as string;
		expect(out).toContain("Lead: failed");
		expect(out).not.toContain("Lead: idle");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("shepherd.ready and shepherd.merge enforce the advisor panel and execute gh safely", async () => {
	const tools = commands();
	const pr = entries[0].pr;
	const ghLog = join(state, "gh-actions.log");
	rmSync(ghLog, { force: true });
	const approvedGraph = JSON.stringify({
		data: {
			viewer: { login: "ada" },
			p0: {
				pullRequest: {
					...pullRequest,
					headRefOid: revision.head,
					baseRefOid: revision.base,
					reviewDecision: "APPROVED",
					latestOpinionatedReviews: { nodes: [{ author: { login: "alex" }, state: "APPROVED", body: "", submittedAt: "now" }] },
				},
			},
		},
	});
	writeFileSync(
		join(state, "gh"),
		`#!/bin/sh
printf '%s\\n' "$*" >> '${ghLog}'
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then printf '%s\\n' '${JSON.stringify({ ...pr, state: "OPEN", isDraft: true, headRefOid: revision.head, baseRefOid: revision.base })}'; exit 0; fi
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf '%s\\n' '{"squashMergeAllowed":true,"rebaseMergeAllowed":false,"mergeCommitAllowed":false}'; exit 0; fi
if [ "$1" = "api" ]; then printf '%s\\n' '${approvedGraph}'; exit 0; fi
exit 0
`,
		{ mode: 0o700 },
	);
	const stored = new Map<string, unknown>([
		[docCursor, baseline({ ...parse(approvedGraph, 1)[0]!, isDraft: true })],
	]);
	const app = await harness({ stored });
	try {
		// Blocked before panel completion.
		await expect(app.call("ready", { reviewers: ["alex"] }, "doc")).rejects.toThrow("Advisor panel incomplete");
		await expect(app.call("merge", {}, "doc")).rejects.toThrow("Advisor panel incomplete");
		await expect(app.call("ready", {}, "socket")).rejects.toThrow("owning PR lead");
		await expect(app.call("merge", {}, "socket")).rejects.toThrow("owning PR lead");

		const reviewed = completeRound();
		reviewed.leadSessionID = "doc";
		reviewed.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
		stored.set("review/acme/docs/1", reviewed.id);
		stored.set(`review-round/acme/docs/1/${reviewed.id}`, reviewed);

		const readyOut = await app.call("ready", { reviewers: ["alex", "sam"] }, "doc");
		expect(readyOut.content).toContain("Marked acme/docs#1 ready");
		expect(readyOut.content).toContain("requested reviewers: alex, sam");
		expect((stored.get(docCursor) as { expected?: { isDraft?: boolean } }).expected?.isDraft).toBe(false);

		const mergeOut = await app.call("merge", {}, "doc");
		expect(mergeOut.content).toContain("Merged acme/docs#1 (--squash");
		const ghCalls = readFileSync(ghLog, "utf8").trim().split("\n");
		expect(ghCalls).toContain(`pr ready ${pr.url}`);
		expect(ghCalls).toContain(`pr edit ${pr.url} --add-reviewer alex,sam`);
		expect(ghCalls).toContain(`pr merge ${pr.url} --squash --match-head-commit ${revision.head}`);

		// Shell guard also accepts variable expansion and chained ready + reviewer request once panel passes.
		const chained: PermissionEvent = {
			sessionID: "doc" as PermissionEvent["sessionID"],
			action: "shell",
			effect: "allow",
			resources: [`u=${pr.url}; gh pr ready "$u" && gh pr edit "$u" --add-reviewer alex`],
		};
		for (const hook of app.hooks) await hook(chained);
		expect(chained.effect).toBe("allow");

		// Standalone reviewer request on a draft is still blocked even with variable expansion.
		const draftOnly: PermissionEvent = {
			sessionID: "doc" as PermissionEvent["sessionID"],
			action: "shell",
			effect: "allow",
			resources: [`u=${pr.url}; gh pr edit "$u" --add-reviewer alex`],
		};
		for (const hook of app.hooks) await hook(draftOnly);
		expect(draftOnly.effect).toBe("deny");
		expect(draftOnly.message).toContain("is a draft");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("tell_origin coalesces rapid outcome updates into one batch digest", async () => {
	const twoDocs: Tracked[] = [
		entries[0],
		{ pr: { owner: "acme", repo: "web", number: 9, url: "https://github.com/acme/web/pull/9", title: "fix: web" }, sessionID: "core", origin: "socket", trackedAt: "2026-10-28" },
	];
	const app = await harness({ entries: twoDocs, outcomeCoalesceMs: 40 });
	try {
		const r1 = await app.call("tell_origin", { text: "Merged as aaa111 and cleaned up.", kind: "outcome" }, "doc");
		const r2 = await app.call("tell_origin", { text: "Closed without merge.", kind: "outcome" }, "core");
		expect(r1.content).toContain("Queued outcome");
		expect(r2.content).toContain("Queued outcome");
		expect(app.sent).toHaveLength(0);
		expect(await until(() => app.sent.length === 1)).toBe(true);
		expect(app.sent[0].sessionID).toBe("socket");
		expect(app.sent[0].text).toContain("batch outcomes (2 PRs)");
		expect(app.sent[0].text).toContain("Merged as aaa111");
		expect(app.sent[0].text).toContain("Closed without merge.");
	} finally { await app.cleanup?.(); }
});

test("handoff records a linked author worktree and tells the new lead to adopt it", async () => {
	const repo = mkdtempSync(join(state, "wt-main-"));
	const linked = join(state, "wt-linked-goal");
	const git = (cwd: string, ...args: string[]) => {
		const res = Bun.spawnSync(["git", ...args], { cwd });
		if (res.exitCode !== 0) throw new Error(res.stderr.toString());
	};
	git(repo, "init", "-q");
	writeFileSync(join(repo, "a.txt"), "hi\n");
	git(repo, "add", "a.txt");
	git(repo, "-c", "user.name=Test", "-c", "user.email=t@e.invalid", "commit", "-qm", "init");
	git(repo, "worktree", "add", "--detach", linked, "HEAD");

	const tools = commands();
	const pr = { url: "https://github.com/acme/wt/pull/5", title: "feat: linked" };
	writeFileSync(join(state, "gh"), `#!/bin/sh\nif [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify(pr)}'; else printf '%s\\n' '${graphql}'; fi\n`, { mode: 0o700 });
	const stored = new Map<string, unknown>([["pulse", Date.now()]]);
	const app = await harness({ stored, sessionDirectory: linked });
	try {
		await app.call("track", { pr: pr.url }, "socket");
		const saved = stored.get("pr/acme/wt/5") as Tracked;
		expect(saved.worktree).toBeTruthy();
		expect(app.sent[0].text).toContain("Parent linked worktree:");
		expect(app.sent[0].text).toContain("Adopt it directly");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("the owner option names the user in agent prompts and plugin messages", async () => {
	const app = await harness({ owner: "Ada" });
	try {
		expect((await app.modelContext("doc")).system).toEqual([{ type: "text", text: "The user is Ada." }]);
		expect((await app.modelContext("helper", "pr-advisor")).system).toEqual([{ type: "text", text: "The user is Ada." }]);
		const origin = (await app.modelContext("socket")).system;
		expect(origin).toHaveLength(1);
		expect(origin[0].text).toContain("Tell Ada");
		expect(origin[0].text).not.toContain("The user is Ada.");
		expect(app.toolDescription("send")).toContain("not Ada's approval");
		await app.call("send", { sessionID: "doc", text: "Check" });
		expect(app.sent[0].text).toContain("Not from Ada; not approval.");
	} finally { await app.cleanup?.(); }
	const generic = await harness();
	try {
		expect((await generic.modelContext("doc")).system).toEqual([]);
		expect(generic.toolDescription("send")).toContain("not the user's approval");
	} finally { await generic.cleanup?.(); }
});

const ghLog = join(state, "gh.log");
const emptySearch = JSON.stringify({ data: { viewer: { login: "ada" }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } });

// A fake gh that logs each call and answers every search with no requests.
function searchTools() {
	const tools = commands();
	rmSync(ghLog, { force: true });
	writeFileSync(join(state, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${ghLog}'\nprintf '%s\\n' '${emptySearch}'\n`, { mode: 0o700 });
	return { ...tools, gh: () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "") };
}

test("the poller searches for review requests even when no PR is tracked", async () => {
	const tools = searchTools();
	const app = await harness({ directory: HOME, reviews: true });
	try {
		expect(await until(() => tools.gh().includes("user-review-requested:@me"))).toBe(true);
		expect(app.created).toEqual([]);
		expect(app.toolDescription("review_request_post")).toContain("pr-reviewer only");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("a folder that is not the poller wakes it for review requests when no PR is tracked", async () => {
	const tools = searchTools();
	const stored = new Map<string, unknown>([["pulse", Date.now() - 10 * 60_000]]);
	const app = await harness({ stored, reviews: true });
	try {
		expect(await until(() => tools.calls().length > 0)).toBe(true);
		expect(tools.calls()).toEqual([wakeCall]);
		expect(tools.gh()).toBe("");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("turning off review requests removes the tool and the GitHub search", async () => {
	const tools = searchTools();
	const app = await harness({ directory: HOME });
	try {
		await Bun.sleep(300);
		expect(app.toolDescription("review_request_post")).toBeUndefined();
		expect(tools.gh()).not.toContain("user-review-requested");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("turning off PR leads removes tracking, takeover, origin rules, and lead polling", async () => {
	const tools = searchTools();
	const app = await harness({ directory: HOME, entries: [entries[0]], tracking: true, settings: { features: { prLeads: false, reviewRequests: false } } });
	try {
		await Bun.sleep(300);
		for (const name of ["track", "untrack", "send", "approve", "status", "ready", "merge", "work_status", "review_plan"]) expect(app.toolDescription(name)).toBeUndefined();
		expect(tools.gh()).toBe("");
		expect((await app.modelContext("socket")).system).toEqual([]);
		await app.after("gh pr create --draft", "socket");
		expect(app.created).toEqual([]);
		expect(app.sent).toEqual([]);
		const event: PermissionEvent = { sessionID: "doc" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [`gh pr merge ${entries[0].pr.url} --squash`] };
		for (const hook of app.hooks) await hook(event);
		expect(event.effect).toBe("allow");
	} finally { await app.cleanup?.(); tools.restore(); }
});

test("review agents get no PR lead origin rules, and a reviewer cannot ask or push", async () => {
	const app = await harness({ reviews: true });
	try {
		const reviewer = await app.modelContext("socket", "pr-reviewer");
		expect(reviewer.system).toEqual([]);
		expect(reviewer.tools).not.toHaveProperty("plannotator_inbox");
		expect(reviewer.tools).not.toHaveProperty("question");
		expect(reviewer.tools).not.toHaveProperty("shepherd_send");
		const writer = await app.modelContext("socket", "pr-review-writer");
		expect(Object.keys(writer.tools)).toEqual([]);
		app.stored.set("review-session/socket", { run: { owner: "acme", repo: "docs", number: 1, url: entries[0].pr.url, title: "", head: "a".repeat(40), base: "b".repeat(40), dryRun: false }, rules: { review: "", voice: "" } });
		const read: PermissionEvent = { sessionID: "socket" as PermissionEvent["sessionID"], action: "read", effect: "ask", resources: ["a.ts"] };
		for (const hook of app.hooks) await hook(read);
		expect(read.effect).toBe("allow");
		for (const command of ["git push origin HEAD", "gh pr review 1 --approve"]) {
			const event: PermissionEvent = { sessionID: "socket" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: [command] };
			for (const hook of app.hooks) await hook(event);
			expect(event.effect).toBe("deny");
			expect(event.message).toContain("review guard");
		}
		for (const tool of ["shepherd_track", "shepherd_send", "shepherd_approve", "question"]) await expect(app.before(tool, {}, "socket", "pr-reviewer")).rejects.toThrow("do not ask the user");
		await app.before("shepherd_review_request_post", {}, "socket", "pr-reviewer");
		await expect(app.before("shepherd_review_request_post", {}, "socket", "pr-review-finder")).rejects.toThrow("only shepherd.review_request_post");
		await app.before("shepherd_track", {}, "socket", "build");
		const other: PermissionEvent = { sessionID: "core" as PermissionEvent["sessionID"], action: "shell", effect: "allow", resources: ["git push origin HEAD"] };
		for (const hook of app.hooks) await hook(other);
		expect(other.effect).toBe("allow");
	} finally { await app.cleanup?.(); }
});

test("tell_assistant queues an understanding change for the assistant with the PR it knows", async () => {
	const app = await harness({ assistant: true });
	try {
		await app.call("tell_assistant", { title: "Retries moved", body: "Jobs now retry in the queue.", urgency: "urgent", paths: ["src/queue.ts"] }, "doc");
		const [event] = [...app.stored].filter(([key]) => key.startsWith("assistant/inbox/")).map(([, value]) => value);
		expect(event).toMatchObject({ source: "pr-lead", kind: "understanding_change", urgency: "urgent", repo: "acme/docs", pr: "https://github.com/acme/docs/pull/1", paths: ["src/queue.ts"] });
		await expect(app.call("tell_assistant", { title: "Status", body: "Still going", urgency: "digest" }, "socket")).rejects.toThrow("Only PR leads");
		await expect(app.call("tell_assistant", { title: "x", body: "y", urgency: "now" }, "doc")).rejects.toThrow("urgency");
	} finally { await app.cleanup?.(); }
});

test("the start tool is hidden from shepherd agents and rejected by the tool hook", async () => {
	const app = await harness({ reviews: true });
	try {
		expect(app.toolDescription("review_request_start")).toContain("Start a PR review now");
		for (const agent of ["pr-lead", "pr-planner", "pr-advisor", "assistant", "pr-reviewer"]) {
			expect(Object.keys((await app.modelContext("socket", agent)).tools)).not.toContain("shepherd_review_request_start");
			await expect(app.before("shepherd_review_request_start", {}, "socket", agent)).rejects.toThrow();
		}
		await app.before("shepherd_review_request_start", {}, "socket", "build");
	} finally { await app.cleanup?.(); }
});

test("a pr-reviewer can tell the assistant; its stage agents cannot", async () => {
	const app = await harness({ assistant: true, reviews: true });
	try {
		await app.call("tell_assistant", { title: "Queue contract changed", body: "Jobs now carry a version field.", urgency: "digest", repo: "acme/docs", pr: entries[0].pr.url }, "socket", "pr-reviewer");
		const [event] = [...app.stored].filter(([key]) => key.startsWith("assistant/inbox/")).map(([, value]) => value);
		expect(event).toMatchObject({ source: "pr-reviewer", kind: "understanding_change", repo: "acme/docs" });
		expect(Object.keys((await app.modelContext("socket", "pr-reviewer")).tools)).toContain("shepherd_tell_assistant");
		for (const agent of ["pr-review-finder", "pr-review-skeptic", "pr-review-writer"]) expect(Object.keys((await app.modelContext("socket", agent)).tools)).not.toContain("shepherd_tell_assistant");
	} finally { await app.cleanup?.(); }
});

test("with the assistant off, tell_assistant is not registered", async () => {
	const app = await harness();
	try {
		expect(app.toolDescription("tell_assistant")).toBeUndefined();
	} finally { await app.cleanup?.(); }
});

test("only PR agents see tell_assistant, and the assistant gets no shepherd tools or PR rules", async () => {
	const app = await harness({ assistant: true, owner: "Ada" });
	try {
		expect(app.toolDescription("tell_assistant")!.length).toBeLessThan(200);
		expect(Object.keys((await app.modelContext("socket", "build")).tools)).not.toContain("shepherd_tell_assistant");
		expect(Object.keys((await app.modelContext("doc", "pr-lead")).tools)).toContain("shepherd_tell_assistant");
		const assistant = await app.modelContext("socket", "assistant");
		expect(Object.keys(assistant.tools).filter((name) => name.startsWith("shepherd_"))).toEqual([]);
		expect(assistant.system.map((part) => part.text).join("\n")).toBe("The user is Ada.");
	} finally { await app.cleanup?.(); }
});

test("the poller tells the assistant session about an urgent event even when no PR is tracked", async () => {
	const tools = commands();
	const stored = new Map<string, unknown>();
	await emitAssistantEvent(stored as unknown as Parameters<typeof emitAssistantEvent>[0], { id: "e1", source: "pr-lead", kind: "understanding_change", urgency: "urgent", title: "Retries moved", body: "Jobs retry in the queue.", repo: "acme/docs" });
	const app = await harness({ directory: HOME, assistant: true, stored, entries: [] });
	try {
		expect(await until(() => app.sent.length === 1)).toBe(true);
		expect(app.created).toMatchObject([{ agent: "assistant" }]);
		expect(app.sent[0]).toMatchObject({ sessionID: app.created[0].id, type: "synthetic" });
		expect(app.sent[0].text).toContain("Retries moved");
		expect(stored.get("assistant/session")).toBe(app.created[0].id);
		expect([...stored.keys()].filter((key) => key.startsWith("assistant/inbox/"))).toEqual([]);
		expect(stored.has("assistant/work-model")).toBe(true);
		expect(tools.calls().some((call) => call.startsWith("api get /api/session?"))).toBe(true);
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});

test("with the assistant on, another folder loads a stopped poller even when no PR is tracked", async () => {
	const tools = commands();
	const app = await harness({ assistant: true, entries: [], stored: new Map([["pulse", Date.now() - 10 * 60_000]]) });
	try {
		expect(await until(() => tools.calls().length > 0)).toBe(true);
		expect(tools.calls()).toEqual([wakeCall]);
	} finally {
		await app.cleanup?.();
		tools.restore();
	}
});
