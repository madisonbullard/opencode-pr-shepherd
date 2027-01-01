import { describe as group, expect, test } from "bun:test";
import { parse, query, type Post, type Snapshot, type Thread } from "./github";
import {
	baseline,
	decodeCursor,
	digest,
	MARKER,
	step,
} from "./pulse";
import { words } from "./core";

const T0 = Date.parse("2026-10-14T12:00:00.000Z");
const SETTLE_MS = 120_000;

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
	return {
		viewer: "ada",
		state: "OPEN",
		isDraft: false,
		reviewDecision: null,
		headOid: "aaaaaaaaaa",
		checks: "PENDING",
		approvers: [],
		reviews: [],
		comments: [],
		threads: [],
		threadCount: 0,
		mergedAt: null,
		mergeOid: null,
		...overrides,
	};
}

function post(id: string, author: string, body: string, extra: Partial<Post> = {}): Post {
	return { id, author, bot: author.endsWith("[bot]"), body, at: "2026-10-14T12:00:00Z", edited: null, url: `https://x/${id}`, ...extra };
}

function thread(comments: Post[], extra: Partial<Thread> = {}): Thread {
	return { resolved: false, outdated: false, path: "a.ts", comments, ...extra };
}

const texts = (items: { text: string }[]) => items.map((item) => item.text);

group("step", () => {
	test("delivers material comments on the first poll, then stays quiet", () => {
		const base = baseline(snapshot());
		const comments = [post("c1", "coderabbitai[bot]", "**Actionable comments posted: 3**")];
		const first = step(base, snapshot({ comments }), T0);
		expect(texts(first.deliver)).toEqual(["new comment by coderabbitai[bot]: Actionable comments posted: 3 [3 actionable]"]);
		expect(first.cursor.pending).toHaveLength(0);
		const later = step(first.cursor, snapshot({ comments }), T0 + SETTLE_MS);
		expect(later.deliver).toEqual([]);
		expect(later.cursor.pending).toEqual([]);
		expect(step(later.cursor, snapshot({ comments }), T0 + 2 * SETTLE_MS).deliver).toEqual([]);
	});

	test("each poll delivers only its new material items, without waiting for a quiet period", () => {
		let cursor = baseline(snapshot());
		const comments: Post[] = [];
		let delivered = 0;
		for (let minute = 0; minute <= 10; minute++) {
			comments.push(post(`c${minute}`, "bot", "more"));
			const result = step(cursor, snapshot({ comments: [...comments] }), T0 + minute * 60_000);
			delivered += result.deliver.length;
			cursor = result.cursor;
		}
		expect(delivered).toBe(11);
	});

	test("an edited comment is delivered at once", () => {
		const original = post("c1", "coderabbitai[bot]", "Review in progress");
		const base = baseline(snapshot({ comments: [original] }));
		const edited = { ...original, body: "**Actionable comments posted: 2**", edited: "2026-10-14T12:05:00Z" };
		const result = step(base, snapshot({ comments: [edited] }), T0);
		expect(texts(result.deliver)).toEqual(["edited comment by coderabbitai[bot]: Actionable comments posted: 2 [2 actionable]"]);
	});

	test("timestamp-only comment edits stay quiet across stored cursor reloads", () => {
		const original = post("c1", "coderabbitai[bot]", "Review complete");
		const base = decodeCursor(JSON.parse(JSON.stringify(baseline(snapshot({ comments: [original] })))))!;
		const edited = { ...original, edited: "2026-10-14T12:05:00Z" };
		const result = step(base, snapshot({ comments: [edited] }), T0);
		expect(result.cursor.pending).toEqual([]);
		expect(step(result.cursor, snapshot({ comments: [edited] }), T0 + SETTLE_MS).deliver).toEqual([]);
	});

	test("standalone bot no-findings updates stay quiet but human and mixed feedback still arrives", () => {
		const current = snapshot({ comments: [
			post("bot", "coderabbitai[bot]", "No new comments."),
			post("zero", "coderabbitai[bot]", "**Actionable comments posted: 0**"),
			post("human", "alex", "No new comments."),
			post("mixed", "coderabbitai[bot]", "No new comments. Deployment requires approval."),
			post("finding", "cursor[bot]", "Found an unsafe retry"),
		] });
		const first = step(baseline(snapshot()), current, T0);
		expect(texts(first.deliver)).toEqual([
			"new comment by alex: No new comments.",
			"new comment by coderabbitai[bot]: No new comments. Deployment requires approval.",
			"new comment by cursor[bot]: Found an unsafe retry",
		]);
	});

	test("sticky bot status comment edits stay quiet unless they report positive findings", () => {
		const comments = [
			post("cr", "coderabbitai[bot]", "> [!NOTE]\n> Review in progress"),
			post("ss", "surespect[bot]", "## SureSpect review\nRunning checks"),
			post("wiz", "wiz-7ac2d0dfd6[bot]", "### Wiz Scan Summary\nScanning..."),
			post("sock", "socket-security[bot]", "Review the following changes in direct dependencies"),
		];
		const base = baseline(snapshot({ comments }));
		const noisyEdits = [
			{ ...comments[0], body: "> [!NOTE]\n> Finishing touches applied", edited: "2026-10-14T12:01:00Z" },
			{ ...comments[1], body: "## SURESPECT REVIEW\nNo issues yet", edited: "2026-10-14T12:01:00Z" },
			{ ...comments[2], body: "### Wiz Scan Summary\n0 vulnerabilities found", edited: "2026-10-14T12:01:00Z" },
			{ ...comments[3], body: "Review the following changes in direct dependencies: updated", edited: "2026-10-14T12:01:00Z" },
			post("cr-zero", "coderabbitai[bot]", "No actionable comments were generated in the recent review."),
		];
		const quiet = step(base, snapshot({ comments: noisyEdits }), T0);
		expect(quiet.deliver).toEqual([]);
		const withFindings = [
			{ ...noisyEdits[0], body: "> [!NOTE]\n> **Actionable comments posted: 2**", edited: "2026-10-14T12:02:00Z" },
			...noisyEdits.slice(1),
		];
		const loud = step(quiet.cursor, snapshot({ comments: withFindings }), T0 + 60_000);
		expect(texts(loud.deliver)).toEqual(["edited comment by coderabbitai[bot]: [!NOTE] [2 actionable]"]);
	});

	test("legacy cursors upgrade without replaying history and still deliver later real edits", () => {
		const original = post("c1", "coderabbitai[bot]", "Two findings");
		const current = snapshot({ comments: [original] });
		const legacy = { ...baseline(current), seen: ["c1@"] };
		const upgraded = step(legacy, current, T0);
		expect(upgraded.cursor.pending).toEqual([]);
		expect(decodeCursor(JSON.parse(JSON.stringify(upgraded.cursor)))).toEqual(upgraded.cursor);
		const edited = snapshot({ comments: [{ ...original, body: "Three findings", edited: "2026-10-14T12:05:00Z" }] });
		const next = step(upgraded.cursor, edited, T0 + SETTLE_MS);
		expect(texts(next.deliver)).toEqual(["edited comment by coderabbitai[bot]: Three findings"]);
	});

	test("review state changes survive unchanged bodies and no-findings text", () => {
		const review = { ...post("r1", "coderabbitai[bot]", "No new comments."), state: "COMMENTED" };
		const original = snapshot({ reviews: [review] });
		const approved = snapshot({ reviews: [{ ...review, state: "APPROVED" }] });
		const first = step(baseline(original), approved, T0);
		expect(texts(first.deliver)).toEqual(["edited review by coderabbitai[bot] (APPROVED): No new comments."]);
		const dismissed = snapshot({ reviews: [{ ...review, state: "DISMISSED" }] });
		const second = step(baseline(approved), dismissed, T0);
		expect(texts(second.deliver)).toEqual(["edited review by coderabbitai[bot] (DISMISSED): No new comments."]);
	});

	test("skips the agent's marked posts but treats unmarked viewer posts as the user", () => {
		const result = step(
			baseline(snapshot()),
			snapshot({
				comments: [post("a1", "ada", `Fixed.\n\n${MARKER}`), post("m1", "ada", "Please rename this", { at: "2026-10-14T12:05:00Z" })],
			}),
			T0,
		);
		expect(texts(result.deliver)).toEqual(["new comment by ada (you): Please rename this"]);
	});

	test("reports decisive reviews and thread comments, not empty review shells", () => {
		const result = step(
			baseline(snapshot()),
			snapshot({
				reviews: [
					{ ...post("r1", "alex", ""), state: "COMMENTED" },
					{ ...post("r2", "sam", ""), state: "APPROVED" },
				],
				threads: [thread([post("tc1", "alex", "Why?")])],
			}),
			T0,
		);
		expect(texts(result.deliver)).toEqual(["new review by sam (APPROVED)", "new thread comment by alex on a.ts: Why?"]);
	});

	test("delivers human edits and follow-up replies in an existing thread", () => {
		const original = post("human", "alex", "Please rename this");
		const base = baseline(snapshot({ threads: [thread([original])] }));
		const edited = { ...original, body: "Please remove this", edited: "2026-10-14T12:01:00Z" };
		const current = snapshot({ threads: [thread([edited, post("follow-up", "alex", "Also update the test")])] });
		const first = step(base, current, T0);
		const delivered = first;
		expect(texts(delivered.deliver)).toEqual([
			"edited thread comment by alex on a.ts: Please remove this",
			"new thread comment by alex on a.ts: Also update the test",
		]);
		expect(step(delivered.cursor, current, T0 + 2 * SETTLE_MS).deliver).toEqual([]);
	});

	test("delivers a human request for changes even without a review body", () => {
		const current = snapshot({ reviews: [{ ...post("review", "alex", ""), state: "CHANGES_REQUESTED" }] });
		const first = step(baseline(snapshot()), current, T0);
		expect(texts(first.deliver)).toEqual([
			"new review by alex (CHANGES_REQUESTED)",
		]);
	});

	test("aggregate CI failures alone do not wake; head, decision and state changes do", () => {
		const failed = step(baseline(snapshot()), snapshot({ checks: "FAILURE" }), T0);
		expect(failed.deliver).toEqual([]);
		const same = step(failed.cursor, snapshot({ checks: "FAILURE" }), T0 + 1);
		expect(same.deliver).toHaveLength(0);
		const rerun = step(same.cursor, snapshot({ checks: "FAILURE", headOid: "bbbbbbbbbb" }), T0 + 2);
		expect(rerun.deliver).toHaveLength(1);
		const merged = step(rerun.cursor, snapshot({ checks: "FAILURE", headOid: "bbbbbbbbbb", reviewDecision: "APPROVED", state: "MERGED" }), T0 + 3);
		expect(merged.deliver).toHaveLength(2);
	});

	test("the cursor survives storage", () => {
		const cursor = step(baseline(snapshot()), snapshot({ checks: "FAILURE" }), T0).cursor;
		expect(decodeCursor(JSON.parse(JSON.stringify(cursor)))).toEqual(cursor);
		expect(decodeCursor({ seen: [] })).toBeUndefined();
	});
});

test("digest names the PR, lists items, and stays short", () => {
	const text = digest("o/r#1", "https://u", [{ text: "checks FAILURE on aaaaaaa", url: null }]);
	expect(text).toContain("o/r#1");
	expect(text).toContain("- checks FAILURE on aaaaaaa\n");
	expect(text.length).toBeLessThan(200);
});

group("pr-lead.md", () => {
	const read = () => Bun.file(new URL("../agents/pr-lead.md", import.meta.url)).text();
	test("the lead owns planning and final review with lifecycle safeguards", async () => {
		const text = await read();
		expect(text.split(/\s+/).length).toBeLessThan(2800);
		expect(text).not.toContain("pr-planner");
		expect(text).not.toContain("resource: general");
		for (const rule of [
			"shepherd.tell_origin", "Never ask the user for input", "never approval",
			"Do not send progress", "end your turn without a message", "Never wait or poll",
			MARKER, "rate limiting", "Its existing findings, required checks, and human approvals still apply",
			"pr-advisor", "simplicity and prior art", "Skip it for straightforward", "without converging",
			"do not re-run it after routine review fixes", "stays simple and faithful to its approved goal",
			"The user must explicitly approve", "A draft never gets reviewers",
			"--match-head-commit", "reports `MERGED`", "force: false", "Leave this session archived", "Never delete a session or archive another one",
			"detached worktree", "Never ask questions of human reviewers", "Never silently ignore", 'kind: "outcome"', "parent linked worktree",
		]) expect(text).toContain(rule);
	});
	test("requires follow-up review after addressing human feedback", async () => {
		const text = await read();
		expect(text).toContain("Re-request review from every human reviewer whose feedback you addressed");
		expect(text).toContain("already requested or has reviewed the changes");
		expect(text).toContain("all required re-requests have been sent");
	});
	test("removes every worktree and Rift the PR created and drops retired channels", async () => {
		const text = await read();
		expect(text).toContain("each worktree and Rift this PR created");
		expect(text).toContain("Compose stacks, containers, dev servers");
		expect(text).toContain("closes without merging");
		for (const stale of ["Preserve legacy Rift", "Inbox", "shepherd.ask", "guided review", "native form"]) expect(text).not.toContain(stale);
	});
	test("pr-reviewer cleans up containers and background processes before ending", async () => {
		const text = await Bun.file(new URL("../agents/pr-reviewer.md", import.meta.url)).text();
		expect(text).toContain("stop any containers, Compose stacks, background processes");
	});
});

group("github", () => {
	test("query aliases each PR", () => {
		const text = query([{ owner: "o", repo: "r", number: 1 }, { owner: "o", repo: "s", number: 2 }]);
		expect(text).toContain('p0: repository(owner: "o", name: "r") { pullRequest(number: 1)');
		expect(text).toContain("p1: repository");
	});
	test("parses a response, keeps missing PRs as undefined, and drops bot approvals", () => {
		const pr = {
			state: "OPEN",
			isDraft: false,
			reviewDecision: "APPROVED",
			headRefOid: "abc",
			commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
			latestOpinionatedReviews: {
				nodes: [
					{ state: "APPROVED", author: { __typename: "User", login: "sam" } },
					{ state: "APPROVED", author: { __typename: "Bot", login: "coderabbitai" } },
				],
			},
			reviews: { nodes: [{ id: "r", body: "ok", url: "ru", author: { login: "sam" }, state: "APPROVED", submittedAt: "s" }] },
			comments: { nodes: [{ id: "c", body: "b", url: "cu", author: null, createdAt: "c1", lastEditedAt: "e1" }] },
			reviewThreads: {
				totalCount: 1,
				nodes: [{ isResolved: true, isOutdated: false, path: "p", comments: { nodes: [{ id: "t", author: { __typename: "Bot", login: "b" } }] } }],
			},
		};
		const output = JSON.stringify({ data: { viewer: { login: "me" }, p0: { pullRequest: pr }, p1: null }, errors: [{ message: "p1 not found" }] });
		const [first, second] = parse(output, 2);
		expect(second).toBeUndefined();
		expect(first?.checks).toBe("SUCCESS");
		expect(first?.approvers).toEqual(["sam"]);
		expect(first?.comments[0]).toMatchObject({ author: "ghost", edited: "e1" });
		expect(first?.reviews[0].at).toBe("s");
		expect(first?.threads[0].comments[0].bot).toBe(true);
		expect(first?.threadCount).toBe(1);
	});
	test("throws when the whole query fails", () => {
		expect(() => parse(JSON.stringify({ errors: [{ message: "bad" }] }), 1)).toThrow("bad");
	});
});
