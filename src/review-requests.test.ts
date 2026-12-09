import { expect, test } from "bun:test";
import {
	afterEnd, decodeState, diffLines, failure, GRACE_MS, MAX_RUN_MS, inOrgs, parseReview, parseSearch, pick, prKey, renderReview, renderReport,
	reviewerWrite, reviewTask, searchQuery, settle, verdict, wantsReview, worktreePath, type Candidate, type Review, type Run, type State,
} from "./review-requests";

const sha = (char: string) => char.repeat(40);
const candidate = (number: number, head = sha("a"), owner = "acme"): Candidate => ({ owner, repo: "core", number, url: `https://github.com/${owner}/core/pull/${number}`, title: `PR ${number}`, head, base: sha("b") });
const node = (number: number, extra: object = {}) => ({ number, url: `https://github.com/acme/core/pull/${number}`, title: "t", isDraft: false, state: "OPEN", headRefOid: sha("a"), baseRefOid: sha("b"), repository: { name: "core", owner: { login: "acme" } }, ...extra });
const search = (nodes: object[], page = { hasNextPage: false, endCursor: null as string | null }) => JSON.stringify({ data: { viewer: { login: "ada" }, search: { pageInfo: page, nodes } } });

test("the search asks for open, ready PRs that name the owner, and pages with a cursor", () => {
	expect(searchQuery()).toContain("is:pr is:open draft:false user-review-requested:@me");
	expect(searchQuery()).not.toContain("after:");
	expect(searchQuery("abc")).toContain('after: "abc"');
});

test("search results keep only open, ready PRs with full commit IDs", () => {
	const result = parseSearch(search([node(1), node(2, { isDraft: true }), node(3, { state: "CLOSED" }), node(4, { headRefOid: "abc" }), {}, node(5, { repository: null })], { hasNextPage: true, endCursor: "next" }));
	expect(result.candidates.map((item) => item.number)).toEqual([1]);
	expect(result.next).toBe("next");
	expect(parseSearch(search([])).next).toBeUndefined();
	expect(() => parseSearch(JSON.stringify({ data: { viewer: { login: "ada" } } }))).toThrow("no search results");
});

test("an empty org list allows every owner; otherwise only listed owners, ignoring case", () => {
	expect(inOrgs(candidate(1, sha("a"), "Acme"), [])).toBe(true);
	expect(inOrgs(candidate(1, sha("a"), "Acme"), ["acme"])).toBe(true);
	expect(inOrgs(candidate(1, sha("a"), "other"), ["acme"])).toBe(false);
});

test("a PR needs a review when it is new or its head changed, and never while one runs", () => {
	const running: State = { requestedAt: 1, running: { session: "s", at: 0, worktree: "w", run: { ...candidate(1), dryRun: false } } };
	expect(wantsReview(candidate(1), undefined)).toBe(true);
	expect(wantsReview(candidate(1), { requestedAt: 1 })).toBe(true);
	expect(wantsReview(candidate(1), { requestedAt: 1, reviewed: sha("a") })).toBe(false);
	expect(wantsReview(candidate(1, sha("c")), { requestedAt: 1, reviewed: sha("a") })).toBe(true);
	expect(wantsReview(candidate(1), running)).toBe(false);
});

test("a head that failed twice waits for a new head", () => {
	let state: State = { requestedAt: 1 };
	state = failure(state, sha("a"));
	expect(wantsReview(candidate(1), state)).toBe(true);
	state = failure(state, sha("a"));
	expect(state.failed).toEqual({ head: sha("a"), count: 2 });
	expect(wantsReview(candidate(1), state)).toBe(false);
	expect(wantsReview(candidate(1, sha("c")), state)).toBe(true);
	expect(failure(state, sha("c")).failed).toEqual({ head: sha("c"), count: 1 });
});

test("a review that ended on a provider limit waits for the reset without using up the head's failures", () => {
	const run: Run = { ...candidate(1), dryRun: false };
	const running: State = { requestedAt: 1, running: { session: "s", at: 0, worktree: "w", run } };
	const reset = Date.parse("2026-12-04T00:00:00.000Z");
	const limit = { at: reset - 60_000, type: "provider.auth", message: "Key limit exceeded (daily limit). $1002 of $1000 used; resets 2026-12-04T00:00:00.000Z." };
	let state = afterEnd(running, "failed", limit);
	expect(state).toEqual({ requestedAt: 1, waiting: { head: run.head, count: 1, until: reset + 60_000 } });
	expect(wantsReview(candidate(1), state, reset)).toBe(false);
	expect(wantsReview(candidate(1, sha("c")), state, reset)).toBe(true);
	expect(wantsReview(candidate(1), state, reset + 60_000)).toBe(true);
	for (let retry = 2; retry <= 6; retry++) state = afterEnd({ ...state, running: running.running }, "failed", limit);
	expect(state.waiting?.count).toBe(6);
	expect(state.failed).toBeUndefined();
	expect(afterEnd({ ...state, running: running.running }, "failed", limit)).toEqual({ requestedAt: 1, failed: { head: run.head, count: 1 } });
	expect(afterEnd({ ...state, running: running.running, reviewed: run.head }, "done")).toEqual({ requestedAt: 1, reviewed: run.head });
	expect(decodeState(JSON.parse(JSON.stringify(state)))).toEqual(state);
});

test("one pulse starts the oldest waiting request", () => {
	const states = new Map<string, State | undefined>([
		[prKey(candidate(1)), { requestedAt: 30 }],
		[prKey(candidate(2)), { requestedAt: 10 }],
		[prKey(candidate(3)), { requestedAt: 5, reviewed: sha("a") }],
	]);
	expect(pick([candidate(1), candidate(2), candidate(3)], states)?.number).toBe(2);
	expect(pick([candidate(3)], states)).toBeUndefined();
	expect(pick([], states)).toBeUndefined();
});

test("a review ends as done only when its head was posted, and only after the grace period", () => {
	const run: Run = { ...candidate(1), dryRun: false };
	const state: State = { requestedAt: 1, running: { session: "s", at: 1000, worktree: "w", run } };
	expect(settle(state, 1000 + GRACE_MS - 1, false)).toBe("running");
	expect(settle(state, 1000 + GRACE_MS, true)).toBe("running");
	expect(settle(state, 1000 + MAX_RUN_MS - 1, true)).toBe("running");
	expect(settle(state, 1000 + MAX_RUN_MS, true)).toBe("failed");
	expect(settle({ ...state, reviewed: run.head }, 1000 + MAX_RUN_MS, true)).toBe("done");
	expect(settle(state, 1000 + GRACE_MS, false)).toBe("failed");
	expect(settle({ ...state, reviewed: run.head }, 1000 + GRACE_MS, false)).toBe("done");
	expect(settle({ ...state, reviewed: sha("c") }, 1000 + GRACE_MS, false)).toBe("failed");
	expect(afterEnd({ ...state, reviewed: run.head }, "done")).toEqual({ requestedAt: 1, reviewed: run.head });
	expect(afterEnd(state, "failed")).toEqual({ requestedAt: 1, failed: { head: run.head, count: 1 } });
});

test("saved state survives a round trip and rejects bad data", () => {
	const run: Run = { ...candidate(1), last: sha("c"), dryRun: true };
	const state: State = { requestedAt: 5, reviewed: sha("c"), running: { session: "s", at: 9, worktree: "/w", run }, failed: { head: sha("a"), count: 1 } };
	expect(decodeState(JSON.parse(JSON.stringify(state)))).toEqual(state);
	expect(decodeState({ reviewed: "x" })).toBeUndefined();
	expect(decodeState(null)).toBeUndefined();
	expect(decodeState({ requestedAt: 1, running: { session: "s" } })).toEqual({ requestedAt: 1 });
});

test("the verdict follows the spec rules", () => {
	expect(verdict([])).toBe("APPROVE");
	expect(verdict([{ severity: "major", sure: true }])).toBe("REQUEST_CHANGES");
	expect(verdict([{ severity: "critical", sure: true }, { severity: "nit", sure: true }])).toBe("REQUEST_CHANGES");
	expect(verdict([{ severity: "critical", sure: false }])).toBe("COMMENT");
	expect(verdict([{ severity: "minor", sure: true }, { severity: "nit", sure: false }])).toBe("APPROVE");
	expect(verdict([{ severity: "major", sure: false }, { severity: "minor", sure: true }])).toBe("COMMENT");
});

const score = (value = 8) => ({ score: value, reason: "Reason." });
const input = (findings: object[] = []) => ({ findings, summary: "Looks fine.", scores: { completeness: score(), correctness: score(), robustness: score(), simplicity: score() } });
const finding = (extra: object = {}) => ({ path: "src/a.ts", line: 10, severity: "major", confidence: "sure", title: "Bad thing", body: "This breaks the save.", ...extra });

test("a structured review needs valid findings, a summary, and valid scores when provided", () => {
	expect(parseReview(input()).findings).toEqual([]);
	expect(parseReview({ findings: [], summary: "Looks fine." })).toEqual({ findings: [], summary: "Looks fine." });
	expect(parseReview(input([finding({ start_line: 8, confidence: "unsure", severity: "minor" })])).findings[0]).toMatchObject({ path: "src/a.ts", line: 10, start: 8, sure: false, severity: "minor" });
	for (const bad of [
		{ ...input(), findings: "none" },
		{ ...input(), summary: " " },
		input([finding({ severity: "blocker" })]),
		input([finding({ confidence: "maybe" })]),
		input([finding({ confidence: "unsure", severity: "major" })]),
		input([finding({ confidence: "unsure", severity: "critical" })]),
		input([finding({ line: 0 })]),
		input([finding({ line: 1.5 })]),
		input([finding({ start_line: 10 })]),
		input([finding({ body: "" })]),
		input(Array.from({ length: 21 }, () => finding())),
		{ ...input(), scores: { ...input().scores, correctness: score(11) } },
		{ ...input(), scores: { ...input().scores, correctness: score(0) } },
		{ ...input(), scores: { ...input().scores, simplicity: { score: 5, reason: "" } } },
		{ ...input(), scores: { completeness: score() } },
		"text",
	]) expect(() => parseReview(bad)).toThrow();
});

test("an unsure finding is at most minor; the error says how to fix it", () => {
	expect(() => parseReview(input([finding({ confidence: "unsure", severity: "major" })]))).toThrow("at most minor");
	expect(parseReview(input([finding({ confidence: "unsure", severity: "minor" }), finding({ confidence: "unsure", severity: "nit", line: 3 })])).findings).toHaveLength(2);
});

test("an explicit verdict cannot bypass the evidence needed to request changes or hide a confirmed blocker", () => {
	expect(() => parseReview({ ...input(), verdict: "LGTM" })).toThrow(/verdict/);
	expect(() => parseReview({ ...input([finding({ severity: "minor", confidence: "unsure" })]), verdict: "REQUEST_CHANGES" })).toThrow(/sure.*major.*critical/);
	for (const verdict of ["APPROVE", "COMMENT"]) {
		expect(() => parseReview({ ...input([finding()]), verdict })).toThrow("REQUEST_CHANGES");
	}
	expect(parseReview({ ...input([finding()]), verdict: "REQUEST_CHANGES" }).verdict).toBe("REQUEST_CHANGES");
});

test("diff lines are the new-side lines in a patch's hunks", () => {
	const patch = "@@ -1,3 +1,4 @@ fn\n keep\n+added\n-removed\n keep2\n\\ No newline at end of file\n@@ -20,2 +30,2 @@\n a\n+b";
	expect([...diffLines(patch)]).toEqual([1, 2, 3, 30, 31]);
	expect(diffLines("").size).toBe(0);
});

const diff = new Map([["src/a.ts", new Set([9, 10, 11])]]);
const review = (findings: object[]): Review => parseReview(input(findings));

test("the rendered review has the verdict, inline comments without forced prefixes, one short AI footer, no scorecard, and the head marker", () => {
	const rendered = renderReview(review([finding(), finding({ line: 99, title: "Far away", body: "Not in the diff." }), finding({ line: 11, start_line: 9, severity: "nit", confidence: "unsure", body: "Maybe rename?" }), finding({ path: "other.ts", line: 3, title: "Other file", body: "Also bad." })]), sha("a"), diff);
	expect(rendered.event).toBe("REQUEST_CHANGES");
	expect(rendered.comments).toEqual([
		{ path: "src/a.ts", line: 10, side: "RIGHT", body: "This breaks the save." },
		{ path: "src/a.ts", line: 11, side: "RIGHT", start_line: 9, start_side: "RIGHT", body: "Maybe rename?" },
	]);
	expect(rendered.body).toContain("Couldn't attach these inline:");
	expect(rendered.body).toContain("`src/a.ts:99` **Far away**: Not in the diff.");
	expect(rendered.body).toContain("`other.ts:3` **Other file**: Also bad.");
	expect(rendered.body).not.toContain("Scorecard");
	expect(rendered.body).not.toContain("Completeness:");
	expect(rendered.body.match(/_AI-assisted review_/g)).toHaveLength(1);
	expect(rendered.body.trimEnd().endsWith(`<!-- pr-shepherd-review:${sha("a")} -->`)).toBe(true);
	expect(rendered.body).not.toMatch(/\n{3,}/);
});

test("a ranged comment drops its start when that line is outside the diff, and an empty review approves", () => {
	const ranged = renderReview(review([finding({ start_line: 2 })]), sha("a"), diff);
	expect(ranged.comments[0]).not.toHaveProperty("start_line");
	const clean = renderReview(review([]), sha("a"), diff);
	expect(clean).toMatchObject({ event: "APPROVE", comments: [] });
	expect(clean.body).toContain("Looks fine.");
});

test("the report says it is a dry run, includes the scorecard when given, and lists every inline comment", () => {
	const run: Run = { ...candidate(7), dryRun: true };
	const parsed = review([finding()]);
	const report = renderReport(run, renderReview(parsed, run.head, diff), "ses_1", parsed.scores);
	expect(report).toContain("dry run, nothing posted");
	expect(report).toContain("Verdict: REQUEST_CHANGES");
	expect(report).toContain("## Scorecard");
	for (const name of ["Completeness: 8. Reason.", "Correctness: 8.", "Robustness: 8.", "Simplicity: 8."]) expect(report).toContain(name);
	expect(report).toContain("### src/a.ts:10");
	expect(report).toContain("Since: whole PR");
});

test("the task names the PR, head, base, last review, dry run, and policy folder", () => {
	const run: Run = { ...candidate(7), last: sha("c"), dryRun: true };
	const task = reviewTask(run, "/policy");
	for (const part of [run.url, `Head: ${run.head}`, `Base: ${run.base}`, `Last reviewed head: ${sha("c")}`, "Dry run: yes", "Policy folder: /policy"]) expect(task).toContain(part);
	const first = reviewTask({ ...candidate(7), dryRun: false }, undefined);
	expect(first).toContain("Last reviewed head: none");
	expect(first).toContain("Dry run: no");
	expect(first).toContain("none (built-in default rules)");
});

test("worktree folders hold the repo, PR number, and a short head", () => {
	expect(worktreePath("/home", candidate(7))).toBe(`/home/review-worktrees/acme-core-7-${sha("a").slice(0, 12)}`);
});

test("review sessions cannot write to GitHub except through the post tool", () => {
	for (const command of [
		"gh pr review 5 --approve",
		"gh pr comment 5 --body hi",
		"gh pr merge 5 --squash",
		"gh pr edit 5 --add-reviewer x",
		"gh pr close 5",
		"gh issue comment 3 -b hi",
		"gh api repos/o/r/pulls/5/reviews -X POST",
		"gh api repos/o/r/pulls/5/reviews --method=POST",
		"gh api -XPATCH repos/o/r/pulls/5",
		"gh api repos/o/r/issues/5/comments -f body=hi",
		"gh api repos/o/r/issues/5/comments -F body=@file",
		"gh api repos/o/r/pulls/5/reviews --input review.json",
		"gh api graphql -f query='mutation { addComment(input: {}) { id } }'",
		"git push origin HEAD",
		"git -C /tmp/x push --force",
		"git status && git push",
		"cd x; FOO=1 gh pr merge 5",
		"echo $(gh pr merge 5)",
		"bash -c 'gh pr review 5 --approve'",
		"curl -X POST https://api.github.com/repos/o/r/issues/5/comments -d '{}'",
		"gh workflow run ci.yml",
		"gh release create v1",
		"gh repo delete o/r",
		"opencode api post /api/session",
	]) expect(reviewerWrite(command), command).toBeDefined();
	for (const command of [
		"gh pr view 5 --json title",
		"gh pr diff 5",
		"gh pr checks 5",
		"gh api repos/o/r/pulls/5/comments",
		"gh api repos/o/r/pulls/5/comments -X GET",
		"gh api --paginate repos/o/r/pulls/5/files",
		"gh api graphql -f query='query { viewer { login } }'",
		"gh search code foo",
		"gh run view 123",
		"git log --oneline origin/main..HEAD",
		"git -C /tmp/x diff HEAD~1",
		"git show HEAD:src/a.ts",
		"git grep -n push",
		"rg 'gh pr merge' docs",
		"opencode api get /api/session/active",
		"bun test",
	]) expect(reviewerWrite(command), command).toBeUndefined();
});
