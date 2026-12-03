import { expect, test } from "bun:test";
import { batchID, batchText, decodeRepos, digestDue, judge, localDay, plan, workModel, type WorkSession } from "./assistant";
import type { AssistantEvent } from "./assistant-events";

const DAY = 86_400_000;
const now = new Date(2026, 11, 3, 10, 0).getTime();
const at = (hour: number, day = 3) => new Date(2026, 11, day, hour, 0).getTime();

const sessions: WorkSession[] = [
	{ id: "a", title: "Fix billing", directory: "/w/core", repo: "Acme/Core", updated: now - DAY, paths: ["src/billing/invoice.ts", "src/billing/tax.ts", "README.md"] },
	{ id: "b", title: "Billing tests", directory: "/w/core2", repo: "acme/core", updated: now - 2 * DAY, paths: ["src/billing/invoice.ts", "./test/billing.test.ts"] },
	{ id: "c", title: "Old", directory: "/w/old", repo: "acme/old", updated: now - 30 * DAY, paths: ["x.ts"] },
	{ id: "d", title: "", directory: "/w/notes", updated: now - 3 * DAY, paths: [] },
];
const model = workModel(sessions, now, 14);

const event = (extra: Partial<AssistantEvent> = {}): AssistantEvent => ({ id: "e1", source: "review-requests", kind: "review_finished", urgency: "digest", title: "Review of acme/core#9", body: "Reviewed.", at: now, ...extra });

test("the work model keeps recent repos, ranks shared paths first, and drops old sessions", () => {
	expect(model.repos.map((repo) => repo.repo)).toEqual(["acme/core"]);
	expect(model.repos[0].paths.slice(0, 1)).toEqual(["src/billing/invoice.ts"]);
	expect(model.repos[0].paths).toContain("test/billing.test.ts");
	expect(model.folders.map((folder) => folder.directory)).toEqual(["/w/core", "/w/core2", "/w/notes"]);
	expect(model.titles.map((title) => title.title)).toEqual(["Fix billing", "Billing tests"]);
});

test("the work model stays small", () => {
	const many = Array.from({ length: 300 }, (_, index): WorkSession => ({ id: `s${index}`, title: "t".repeat(500), directory: `/w/${index}`, repo: `o/r${index}`, updated: now - index, paths: Array.from({ length: 500 }, (_, path) => `d${path}/f.ts`) }));
	const big = workModel(many, now, 14);
	expect(big.repos.length).toBeLessThanOrEqual(30);
	expect(big.repos[0].paths.length).toBeLessThanOrEqual(80);
	expect(big.folders.length).toBeLessThanOrEqual(30);
	expect(big.titles.length).toBeLessThanOrEqual(15);
	expect(big.titles[0].title.length).toBe(80);
});

test("an event is relevant when its repo and paths overlap recent work", () => {
	expect(judge(event({ repo: "Acme/Core", paths: ["src/billing/invoice.ts"] }), model)?.reason).toContain("src/billing/invoice.ts");
	expect(judge(event({ repo: "acme/core", paths: ["src/billing/new.ts"] }), model)?.reason).toContain("src/billing");
	expect(judge(event({ repo: "acme/core" }), model)?.reason).toBe("You recently worked in acme/core.");
});

test("an event is not relevant without overlap", () => {
	expect(judge(event({ repo: "acme/core", paths: ["src/search/index.ts"] }), model)).toBeUndefined();
	expect(judge(event({ repo: "acme/other", paths: ["src/billing/invoice.ts"] }), model)).toBeUndefined();
	expect(judge(event({ repo: "acme/old" }), model)).toBeUndefined();
	expect(judge(event({ paths: ["src/billing/invoice.ts"] }), model)).toBeUndefined();
	expect(judge(event({ repo: "acme/core", paths: ["a.ts"] }), workModel([{ ...sessions[0], paths: ["x/y.ts"] }], now, 14))).toBeUndefined();
	expect(judge(event({ repo: "acme/core", paths: ["a.ts"] }), workModel([{ ...sessions[0], paths: ["b.ts"] }], now, 14))).toBeUndefined();
});

test("an understanding change is always relevant", () => {
	expect(judge(event({ kind: "understanding_change", repo: "acme/other" }), model)?.reason).toBe("It changes how a system works.");
	expect(judge(event({ kind: "understanding_change" }), undefined)).toBeDefined();
	expect(judge(event({ kind: "review_posted", repo: "acme/other" }), model)).toBeDefined();
});

test("a model without paths matches on the repo alone", () => {
	expect(judge(event({ repo: "acme/core", paths: ["a/b.ts"] }), workModel([{ ...sessions[0], paths: [] }], now, 14))?.reason).toContain("acme/core");
});

test("the digest is due once a day at the digest hour", () => {
	expect(digestDue(undefined, at(8), 9)).toBe(false);
	expect(digestDue(undefined, at(9), 9)).toBe(true);
	expect(digestDue(localDay(at(9)), at(15), 9)).toBe(false);
	expect(digestDue(localDay(at(9, 2)), at(9), 9)).toBe(true);
	expect(digestDue(undefined, at(0), 0)).toBe(true);
});

test("the plan sends urgent events now, holds digest events, and drops unrelated ones", () => {
	const urgent = event({ id: "u", urgency: "urgent", kind: "understanding_change", at: 2 });
	const held = event({ id: "d", repo: "acme/core", at: 1 });
	const other = event({ id: "x", repo: "acme/other", at: 3 });
	const early = plan([urgent, held, other], model, at(8), 9, undefined);
	expect(early.urgent.map((item) => item.event.id)).toEqual(["u"]);
	expect(early.digest.map((item) => item.event.id)).toEqual(["d"]);
	expect(early.digestDue).toBe(false);
	expect(early.drop.map((item) => item.id)).toEqual(["x"]);
	expect(plan([held], model, at(9), 9, undefined).digestDue).toBe(true);
	expect(plan([held], model, at(9), 9, localDay(at(9))).digestDue).toBe(false);
});

test("an unrelated urgent review is dropped, not sent", () => {
	const result = plan([event({ urgency: "urgent", repo: "acme/other" })], model, now, 9, undefined);
	expect(result.urgent).toEqual([]);
	expect(result.drop).toHaveLength(1);
});

test("with no work model nothing is dropped", () => {
	const result = plan([event({ id: "a", urgency: "urgent" }), event({ id: "b" })], undefined, now, 9, undefined);
	expect(result.drop).toEqual([]);
	expect(result.urgent).toHaveLength(1);
	expect(result.digest).toHaveLength(1);
});

test("batch text is short and names the PR, the paths, and the reason", () => {
	const text = batchText("urgent", [{ event: event({ title: "Retry logic changed", body: "x".repeat(5000), repo: "acme/core", pr: "https://github.com/acme/core/pull/9", paths: ["a", "b", "c", "d", "e", "f", "g", "h"] }), reason: "You recently worked in acme/core." }], "Ada");
	expect(text).toContain("urgent batch, 1 item");
	expect(text).toContain("Tell Ada");
	expect(text).toContain("1. Retry logic changed (acme/core https://github.com/acme/core/pull/9)");
	expect(text).toContain("and 2 more");
	expect(text).toContain("Why it may matter: You recently worked in acme/core.");
	expect(text.length).toBeLessThan(2000);
	expect(batchText("digest", [], "the user")).toContain("daily digest, 0 items");
});

test("batch IDs are stable for the same events and differ by label and events", () => {
	const a = event({ id: "a" });
	const b = event({ id: "b" });
	expect(batchID("urgent", [a, b])).toBe(batchID("urgent", [b, a]));
	expect(batchID("urgent", [a, b])).not.toBe(batchID("digest", [a, b]));
	expect(batchID("urgent", [a])).not.toBe(batchID("urgent", [a, b]));
	expect(batchID("urgent", [a])).toMatch(/^msg_assistant_[0-9a-f]{24}$/);
});

test("a stored model decodes to its repos and rejects bad data", () => {
	expect(decodeRepos(JSON.parse(JSON.stringify(model)))?.repos[0].repo).toBe("acme/core");
	expect(decodeRepos({ repos: [{ repo: 1 }] })).toBeUndefined();
	expect(decodeRepos("x")).toBeUndefined();
	expect(decodeRepos(undefined)).toBeUndefined();
});
