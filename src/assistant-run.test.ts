import { expect, test } from "bun:test";
import { assistant, MODEL_KEY, parseChanged, parseSessions, SESSION_KEY, STATE_KEY, type Deps } from "./assistant-run";
import { emitAssistantEvent, type AssistantEvent } from "./assistant-events";

const at = (hour: number, day = 3) => new Date(2026, 11, day, hour, 0).getTime();
const DAY = 86_400_000;

type Item = { id: string; agent?: string; title?: string; updated: number; directory: string; parentID?: string; files?: string[] };

function fake(items: Item[], options: { now?: number; digestHour?: number; fail?: () => boolean } = {}) {
	const stored = new Map<string, unknown>();
	const calls: string[] = [];
	const sent: { id: string; sessionID: string; text: string }[] = [];
	const created: string[] = [];
	const reports: string[] = [];
	const state = { now: options.now ?? at(8), alive: new Set<string>(), archived: new Set<string>(), sendFails: false, getError: undefined as unknown, items };
	const deps: Deps = {
		storage: {
			async get(key) { return stored.get(key); },
			async set(key, value) { stored.set(key, JSON.parse(JSON.stringify(value))); },
			async remove(key) { stored.delete(key); },
			async scan({ prefix }) { return { entries: [...stored].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ key, value })) }; },
		},
		settings: { digestHour: options.digestHour ?? 9, workWindowDays: 14 },
		user: "Ada",
		now: () => state.now,
		async api(path) {
			calls.push(path);
			if (options.fail?.()) throw new Error("server down");
			if (path.startsWith("/api/session?")) {
				const data = state.items.filter((item) => !item.parentID).sort((a, b) => b.updated - a.updated).map((item) => ({ id: item.id, agent: item.agent ?? "build", title: item.title, time: { updated: item.updated }, location: { directory: item.directory } }));
				return JSON.stringify({ data, cursor: {} });
			}
			const id = /\/api\/session\/([^/]+)\/message/.exec(path)?.[1];
			const item = state.items.find((item) => item.id === id);
			return JSON.stringify({ data: [{ time: { created: item?.updated }, snapshot: { files: item?.files ?? [] } }], cursor: {} });
		},
		async repoOf(directory) { return directory.startsWith("/w/core") ? "acme/core" : undefined; },
		sessions: {
			async get(id) {
				if (state.getError) throw state.getError;
				if (!state.alive.has(id)) throw Object.assign(new Error("gone"), { _tag: "Session.NotFoundError" });
				return { archived: state.archived.has(id) };
			},
			missing: (error) => typeof error === "object" && error !== null && "_tag" in error && error._tag === "Session.NotFoundError",
			async create() { const id = `ses_assistant_${created.length}`; created.push(id); state.alive.add(id); return id; },
			async unarchive(id) { state.archived.delete(id); },
			async send(input) { if (state.sendFails) throw new Error("send failed"); sent.push(input); },
		},
		report: (message) => { reports.push(message); },
	};
	return { deps, stored, calls, sent, created, reports, state };
}

const work: Item[] = [
	{ id: "s1", title: "Fix billing", updated: at(7, 2), directory: "/w/core", files: ["src/billing/invoice.ts"] },
	{ id: "s2", title: "Other", updated: at(7, 1), directory: "/w/elsewhere", files: ["a.ts"] },
	{ id: "lead", agent: "pr-lead", title: "PR", updated: at(7), directory: "/w/core", files: ["src/lead.ts"] },
	{ id: "old", title: "Old", updated: at(7, 3) - 40 * DAY, directory: "/w/core", files: ["old.ts"] },
	{ id: "child", parentID: "s1", title: "Child", updated: at(7), directory: "/w/core", files: ["child.ts"] },
];

async function emit(app: ReturnType<typeof fake>, extra: Partial<AssistantEvent> & { id: string }) {
	await emitAssistantEvent(app.deps.storage, { source: "review-requests", kind: "review_finished", urgency: "digest", title: `Title ${extra.id}`, body: "Body", ...extra });
}

const inboxKeys = (app: ReturnType<typeof fake>) => [...app.stored.keys()].filter((key) => key.startsWith("assistant/inbox/"));

test("the work model comes from the owner's own recent sessions only", async () => {
	const app = fake(work);
	await assistant(app.deps).pulse();
	const model = app.stored.get(MODEL_KEY) as { repos: { repo: string; paths: string[] }[]; titles: { title: string }[] };
	expect(model.repos).toEqual([expect.objectContaining({ repo: "acme/core", paths: ["src/billing/invoice.ts"] })]);
	expect(model.titles.map((title) => title.title)).toEqual(["Fix billing", "Other"]);
	expect(app.calls.every((call) => !call.includes("lead") && !call.includes("old") && !call.includes("child"))).toBe(true);
});

test("the assistant's own session is not the owner's work", async () => {
	const app = fake([...work, { id: "ses_x", title: "Assistant", updated: at(7), directory: "/home/u", files: ["notes.md"] }]);
	app.stored.set(SESSION_KEY, "ses_x");
	await assistant(app.deps).pulse();
	expect((app.stored.get(MODEL_KEY) as { titles: { title: string }[] }).titles.map((title) => title.title)).not.toContain("Assistant");
});

test("a session is read again only after it changes", async () => {
	const app = fake(work);
	const run = assistant(app.deps);
	await run.pulse();
	const first = app.calls.filter((call) => call.includes("/message")).length;
	expect(first).toBe(2);
	app.state.now += 6 * 60_000;
	await run.pulse();
	expect(app.calls.filter((call) => call.includes("/message"))).toHaveLength(first);
	app.state.items = app.state.items.map((item) => item.id === "s1" ? { ...item, updated: at(8), files: ["src/billing/tax.ts"] } : item);
	app.state.now += 6 * 60_000;
	await run.pulse();
	expect(app.calls.filter((call) => call.includes("/message"))).toHaveLength(first + 1);
	expect((app.stored.get(MODEL_KEY) as { repos: { paths: string[] }[] }).repos[0].paths.sort()).toEqual(["src/billing/invoice.ts", "src/billing/tax.ts"]);
});

test("a rebuild reads the changes of a few sessions and fills in the rest later", async () => {
	const many = Array.from({ length: 25 }, (_, index): Item => ({ id: `m${index}`, title: `T${index}`, updated: at(7) - index, directory: "/w/core", files: [`d${index}/f.ts`] }));
	const app = fake(many);
	const run = assistant(app.deps);
	const reads = () => app.calls.filter((call) => call.includes("/message")).length;
	await run.pulse();
	expect(reads()).toBe(10);
	app.state.now += 6 * 60_000;
	await run.pulse();
	expect(reads()).toBe(20);
	app.state.now += 6 * 60_000;
	await run.pulse();
	expect(reads()).toBe(25);
	expect((app.stored.get(MODEL_KEY) as { repos: { paths: string[] }[] }).repos[0].paths).toHaveLength(25);
});

test("the model is rebuilt every five minutes, or at once when events wait", async () => {
	const app = fake(work);
	const run = assistant(app.deps);
	await run.pulse();
	const lists = () => app.calls.filter((call) => call.startsWith("/api/session?")).length;
	expect(lists()).toBe(1);
	app.state.now += 60_000;
	await run.pulse();
	expect(lists()).toBe(1);
	await emit(app, { id: "d1", repo: "acme/core" });
	await run.pulse();
	expect(lists()).toBe(2);
	app.state.now += 5 * 60_000;
	await run.pulse();
	expect(lists()).toBe(3);
});

test("work saved for sessions that left the window is removed", async () => {
	const app = fake(work);
	app.stored.set("assistant/work/gone", { updated: at(7) - 40 * DAY, paths: [] });
	await assistant(app.deps).pulse();
	expect(app.stored.has("assistant/work/gone")).toBe(false);
	expect(app.stored.has("assistant/work/s1")).toBe(true);
});

test("an urgent relevant event goes to a new assistant session and leaves the inbox after delivery", async () => {
	const app = fake(work);
	await emit(app, { id: "u1", urgency: "urgent", kind: "understanding_change", title: "Retries moved", repo: "acme/other" });
	await emit(app, { id: "u2", urgency: "urgent", repo: "acme/core", paths: ["src/billing/invoice.ts"], pr: "https://github.com/acme/core/pull/4" });
	await assistant(app.deps).pulse();
	expect(app.created).toEqual(["ses_assistant_0"]);
	expect(app.stored.get(SESSION_KEY)).toBe("ses_assistant_0");
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0]).toMatchObject({ sessionID: "ses_assistant_0" });
	expect(app.sent[0].text).toContain("urgent batch, 2 items");
	expect(app.sent[0].text).toContain("Retries moved");
	expect(app.sent[0].text).toContain("pull/4");
	expect(inboxKeys(app)).toEqual([]);
});

test("a failed delivery keeps the events and the next pulse sends the same batch", async () => {
	const app = fake(work);
	await emit(app, { id: "u1", urgency: "urgent", kind: "understanding_change" });
	const run = assistant(app.deps);
	app.state.sendFails = true;
	await run.pulse();
	expect(inboxKeys(app)).toHaveLength(1);
	expect(app.reports).toContain("could not send urgent assistant events");
	app.state.sendFails = false;
	await run.pulse();
	expect(inboxKeys(app)).toEqual([]);
	expect(app.sent).toHaveLength(1);
	expect(app.created).toHaveLength(1);
});

test("unrelated events are removed without a message", async () => {
	const app = fake(work);
	await emit(app, { id: "x1", urgency: "urgent", repo: "acme/other", paths: ["a.ts"] });
	await emit(app, { id: "x2", repo: "acme/other" });
	await assistant(app.deps).pulse();
	expect(inboxKeys(app)).toEqual([]);
	expect(app.sent).toEqual([]);
	expect(app.created).toEqual([]);
});

test("digest events wait for the digest hour, go out once a day, and survive a restart", async () => {
	const app = fake(work, { now: at(8) });
	await emit(app, { id: "d1", repo: "acme/core" });
	await assistant(app.deps).pulse();
	expect(app.sent).toEqual([]);
	expect(inboxKeys(app)).toHaveLength(1);
	app.state.now = at(9);
	await assistant(app.deps).pulse();
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0].text).toContain("daily digest, 1 item");
	expect(inboxKeys(app)).toEqual([]);
	await emit(app, { id: "d2", repo: "acme/core" });
	app.state.now = at(15);
	await assistant(app.deps).pulse();
	expect(app.sent).toHaveLength(1);
	expect(inboxKeys(app)).toHaveLength(1);
	app.state.now = at(9, 4);
	await assistant(app.deps).pulse();
	expect(app.sent).toHaveLength(2);
	expect(app.sent[1].text).toContain("Title d2");
});

test("nothing is sent when the digest is due and nothing is held", async () => {
	const app = fake(work, { now: at(10) });
	const run = assistant(app.deps);
	await run.pulse();
	await run.pulse();
	expect(app.sent).toEqual([]);
	expect(app.created).toEqual([]);
	expect(app.stored.get(STATE_KEY)).toEqual({ day: "2026-12-03" });
});

test("a failed digest is tried again on the next pulse and keeps its day open", async () => {
	const app = fake(work, { now: at(9) });
	await emit(app, { id: "d1", repo: "acme/core" });
	const run = assistant(app.deps);
	app.state.sendFails = true;
	await run.pulse();
	expect(app.stored.has(STATE_KEY)).toBe(false);
	app.state.sendFails = false;
	await run.pulse();
	expect(app.sent).toHaveLength(1);
	expect(app.stored.has(STATE_KEY)).toBe(true);
});

test("urgent and digest events go in separate messages in one pulse", async () => {
	const app = fake(work, { now: at(9) });
	await emit(app, { id: "u", urgency: "urgent", kind: "understanding_change" });
	await emit(app, { id: "d", repo: "acme/core" });
	await assistant(app.deps).pulse();
	expect(app.sent.map((message) => message.text.includes("urgent batch"))).toEqual([true, false]);
	expect(new Set(app.sent.map((message) => message.id)).size).toBe(2);
});

test("a missing assistant session is created again; an archived one is restored", async () => {
	const app = fake(work);
	app.stored.set(SESSION_KEY, "ses_gone");
	await emit(app, { id: "u1", urgency: "urgent", kind: "understanding_change" });
	await assistant(app.deps).pulse();
	expect(app.stored.get(SESSION_KEY)).toBe("ses_assistant_0");
	app.state.archived.add("ses_assistant_0");
	await emit(app, { id: "u2", urgency: "urgent", kind: "understanding_change" });
	await assistant(app.deps).pulse();
	expect(app.state.archived.has("ses_assistant_0")).toBe(false);
	expect(app.created).toHaveLength(1);
});

test("a session lookup that fails for another reason makes no second session", async () => {
	const app = fake(work);
	app.stored.set(SESSION_KEY, "ses_known");
	app.state.getError = new Error("network");
	await emit(app, { id: "u1", urgency: "urgent", kind: "understanding_change" });
	await assistant(app.deps).pulse();
	expect(app.created).toEqual([]);
	expect(app.sent).toEqual([]);
	expect(inboxKeys(app)).toHaveLength(1);
});

test("when sessions cannot be read, the last saved model decides and an empty one drops nothing", async () => {
	let down = false;
	const app = fake(work, { fail: () => down });
	const run = assistant(app.deps);
	await run.pulse();
	await emit(app, { id: "u1", urgency: "urgent", repo: "acme/core", paths: ["src/billing/invoice.ts"] });
	await emit(app, { id: "x1", urgency: "urgent", repo: "acme/other" });
	down = true;
	await run.pulse();
	expect(app.sent).toHaveLength(1);
	expect(app.sent[0].text).toContain("Title u1");
	expect(app.sent[0].text).not.toContain("Title x1");
	expect(inboxKeys(app)).toEqual([]);
	expect(app.reports).toEqual(["could not read recent sessions"]);
	app.stored.delete(MODEL_KEY);
	await emit(app, { id: "u2", urgency: "urgent", repo: "acme/other" });
	await run.pulse();
	expect(app.sent).toHaveLength(2);
	expect(app.reports).toEqual(["could not read recent sessions"]);
});

test("session and message pages parse into the fields the model needs", () => {
	expect(parseSessions(JSON.stringify({ data: [{ id: "a", agent: "build", time: { updated: 5 }, location: { directory: "/x" } }, { id: 1 }], cursor: { next: "c" } }))).toEqual({ items: [{ id: "a", agent: "build", time: { updated: 5 }, location: { directory: "/x" } }], next: "c" });
	expect(parseChanged(JSON.stringify({ data: [{ time: { created: 7 }, snapshot: { files: ["a.ts", "node_modules/x/y.js", 3] } }, { time: { created: 8 } }], cursor: {} }))).toEqual({ items: [{ created: 7, files: ["a.ts"] }, { created: 8, files: [] }] });
});
