import { expect, test } from "bun:test";
import type { Check, Snapshot } from "./github";
import { baseline, step } from "./pulse";

const current = (checkRuns: Check[] = []): Snapshot => ({
	viewer: "ada", state: "OPEN", isDraft: false, reviewDecision: null, headOid: "abcdef123",
	checks: "PENDING", checkRuns, checksComplete: true,
	approvers: [], reviews: [], comments: [], threads: [], threadCount: 0, mergedAt: null, mergeOid: null,
});
const check = (name: string, required: boolean, conclusion: string | null = null): Check => ({
	id: name, name, required, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, url: null,
});
const text = (result: ReturnType<typeof step>) => result.deliver.map((item) => item.text).join("\n");

test("a required failure wakes immediately while other checks still run; optional failures stay quiet", () => {
	const before = current([check("test", true), check("lint", false), check("build", true)]);
	const optional = { ...before, checks: "FAILURE", checkRuns: [check("test", true), check("lint", false, "FAILURE"), check("build", true)] };
	const quiet = step(baseline(before), optional, 0);
	expect(quiet.deliver).toEqual([]);
	const failed = step(quiet.cursor, { ...optional, checkRuns: [check("test", true, "FAILURE"), check("lint", false, "FAILURE"), check("build", true)] }, 1);
	expect(text(failed)).toContain("required check test FAILURE");
	expect(step(failed.cursor, { ...optional, checkRuns: [check("test", true, "FAILURE"), check("lint", false, "FAILURE"), check("build", true)] }, 2).deliver).toEqual([]);
});

test("individual passes stay quiet; required readiness and the final CI result each wake once", () => {
	let snapshot = current([check("test", true), check("build", true), check("lint", false)]);
	let cursor = baseline(snapshot);
	snapshot = { ...snapshot, checkRuns: [check("test", true, "SUCCESS"), check("build", true), check("lint", false)] };
	let result = step(cursor, snapshot, 1);
	expect(result.deliver).toEqual([]);
	snapshot = { ...snapshot, checkRuns: [check("test", true, "SUCCESS"), check("build", true, "SKIPPED"), check("lint", false)] };
	result = step(result.cursor, snapshot, 2);
	expect(text(result)).toContain("all required checks pass");
	expect(text(result)).not.toContain("all CI checks finished");
	snapshot = { ...snapshot, checkRuns: [check("test", true, "SUCCESS"), check("build", true, "SKIPPED"), check("lint", false, "FAILURE")] };
	result = step(result.cursor, snapshot, 3);
	expect(result.deliver).toHaveLength(1);
	expect(text(result)).toContain("all CI checks finished");
	expect(text(result)).toContain("lint: FAILURE");
	expect(step(result.cursor, snapshot, 4).deliver).toEqual([]);
});

test("missing required checks and incomplete check pages cannot report required readiness", () => {
	const before = { ...current([check("test", true)]), requiredContexts: ["test", "build"] };
	const next = { ...before, checkRuns: [check("test", true, "SUCCESS")] };
	expect(step(baseline(before), next, 1).deliver).toEqual([]);
	expect(step(baseline(before), { ...next, checksComplete: false }, 1).deliver).toEqual([]);
});

test("external changes to the head, base, draft, rules, conflicts and merge automation wake the lead", () => {
	const before = { ...current(), baseRefName: "main", requirements: "old", mergeable: "MERGEABLE", autoMerge: true, queueState: "QUEUED" };
	for (const [change, message] of [
		[{ headOid: "987654321" }, "PR head changed"],
		[{ baseRefName: "release" }, "base branch"],
		[{ isDraft: true }, "draft"],
		[{ requirements: "new" }, "merge requirements changed"],
		[{ mergeable: "CONFLICTING" }, "merge conflict"],
		[{ autoMerge: false }, "auto-merge disabled"],
		[{ queueState: null }, "removed from merge queue"],
		[{ queueState: "UNMERGEABLE" }, "merge queue UNMERGEABLE"],
	] as const) {
		expect(text(step(baseline(before), { ...before, ...change }, 1))).toContain(message);
	}
	expect(step(baseline(before), { ...before, mergeable: "UNKNOWN", queueState: "MERGEABLE" }, 1).deliver).toEqual([]);
});

test("thread reopen and last blocking thread resolution wake without a new comment", () => {
	const thread = { id: "thread-1", resolved: false, outdated: false, path: "a.ts", comments: [] };
	const before = { ...current(), threads: [thread], threadCount: 1 };
	const resolved = { ...before, threads: [{ ...thread, resolved: true }] };
	expect(text(step(baseline(before), resolved, 1))).toContain("last blocking review thread resolved");
	expect(text(step(baseline(resolved), before, 2))).toContain("review thread reopened");
});

test("format-only edits and standalone bot progress stay quiet without hiding code or review changes", () => {
	const comment = { id: "c", author: "alex", bot: false, body: "**Fix retries**", at: "", edited: null, url: "" };
	const before = { ...current(), comments: [comment] };
	expect(step(baseline(before), { ...before, comments: [{ ...comment, body: "Fix retries\n" }] }, 1).deliver).toEqual([]);
	const progress = { ...comment, id: "bot", author: "review-bot", bot: true, body: "Review in progress (3/10)." };
	expect(step(baseline(before), { ...before, comments: [comment, progress] }, 1).deliver).toEqual([]);
	const code = { ...comment, body: "Use `a_b`" };
	expect(step(baseline({ ...before, comments: [code] }), { ...before, comments: [{ ...code, body: "Use `ab`" }] }, 1).deliver).toHaveLength(1);
	const review = { ...comment, body: "", state: "APPROVED" };
	expect(text(step(baseline({ ...before, reviews: [review] }), { ...before, reviews: [{ ...review, state: "DISMISSED" }] }, 1))).toContain("DISMISSED");
});

test("confirmed lead actions do not wake it or hide other feedback in the same poll", () => {
	const before = { ...current([check("test", true)]), isDraft: true, autoMerge: true };
	const comment = { id: "c", author: "alex", bot: false, body: "Fix the race", at: "", edited: null, url: "" };
	const next = { ...before, headOid: "987654321", isDraft: false, autoMerge: false, comments: [comment], checkRuns: [check("test", true, "FAILURE")] };
	const result = step({ ...baseline(before), expected: { headOid: next.headOid, isDraft: false, autoMerge: false } }, next, 1);
	expect(text(result)).not.toContain("PR head changed");
	expect(text(result)).not.toContain("marked ready");
	expect(text(result)).not.toContain("auto-merge disabled");
	expect(text(result)).toContain("Fix the race");
	expect(text(result)).toContain("required check test FAILURE");
	expect(result.cursor.expected).toBeUndefined();
});

test("a conflict clearing still alerts after GitHub briefly reports UNKNOWN", () => {
	const before = { ...current(), mergeable: "CONFLICTING" };
	const unknown = step(baseline(before), { ...before, mergeable: "UNKNOWN" }, 1);
	expect(unknown.deliver).toEqual([]);
	expect(text(step(unknown.cursor, { ...before, mergeable: "MERGEABLE" }, 2))).toContain("merge conflict cleared");
});

test("loss of review approval alerts even when GitHub returns no replacement decision", () => {
	const before = { ...current(), reviewDecision: "APPROVED" };
	expect(text(step(baseline(before), { ...before, reviewDecision: null }, 1))).toContain("review decision is now unset");
});

test("a rerun that finishes between polls still reports its final result once", () => {
	const before = current([check("test", true, "SUCCESS"), check("lint", false, "FAILURE")]);
	const after = current([check("test", true, "SUCCESS"), { ...check("lint", false, "SUCCESS"), id: "lint-attempt-2" }]);
	const result = step(baseline(before), after, 1);
	expect(text(result)).toContain("all CI checks finished");
	expect(step(result.cursor, after, 2).deliver).toEqual([]);
});

test("a confirmed own thread resolution or an outdated thread does not cause a wake", () => {
	const thread = { id: "thread-1", resolved: false, outdated: false, path: "a.ts", comments: [] };
	const before = { ...current(), threads: [thread], threadCount: 1 };
	const cursor = { ...baseline(before), expected: { resolvedThreads: ["thread-1"] } };
	expect(step(cursor, { ...before, threads: [{ ...thread, resolved: true }] }, 1).deliver).toEqual([]);
	expect(step(baseline(before), { ...before, threads: [{ ...thread, outdated: true }] }, 1).deliver).toEqual([]);
});

test("an optional check with the same name cannot satisfy a required check from another app", () => {
	const before = { ...current([check("test", true), check("build", false, "SUCCESS")]), requiredContexts: ["build", "test"] };
	const after = { ...before, checkRuns: [check("test", true, "SUCCESS"), check("build", false, "SUCCESS")] };
	expect(text(step(baseline(before), after, 1))).not.toContain("all required checks pass");
});

test.each(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STALE", "STARTUP_FAILURE"])("required %s alerts while CI is still running", (conclusion) => {
	const before = current([check("test", true), check("build", true)]);
	const result = step(baseline(before), current([check("test", true, conclusion), check("build", true)]));
	expect(text(result)).toContain(`required check test ${conclusion}`);
});

test("stored state upgrades without replaying old CI failures and metadata", () => {
	const snapshot = { ...current([check("test", true, "FAILURE")]), mergeable: "CONFLICTING", baseRefName: "main" };
	const old = { seen: [], checks: "FAILURE", reviewDecision: null, state: "OPEN", headOid: snapshot.headOid, pending: [{ text: "checks FAILURE on abcdef1", url: null }] };
	const result = step(old, snapshot);
	expect(result.deliver).toEqual([]);
	expect(step(result.cursor, snapshot).deliver).toEqual([]);
});
