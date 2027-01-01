import { describe as group, expect, test } from "bun:test";
import {
	createdPullRequest,
	decodeTracked,
	describe,
	expandSimpleVars,
	formatChangeSignal,
	isPullRequestURL,
	key,
	parseDiffStat,
	parsePullRequest,
	prArgument,
	summary,
	type Tracked,
} from "./core";

const pr = { owner: "Acme", repo: "claims", number: 42, url: "https://github.com/Acme/claims/pull/42", title: "fix: x" };
const entry: Tracked = { pr, sessionID: "ses_1", origin: "ses_0", trackedAt: "2026-10-14T10:00:00.000Z" };

group("parsePullRequest", () => {
	test("reads owner, repo, and number from the URL", () => {
		expect(parsePullRequest(JSON.stringify({ url: pr.url, title: "fix: x" }))).toEqual(pr);
	});
	test("rejects output without a pull request URL", () => {
		expect(() => parsePullRequest(JSON.stringify({ url: "https://github.com/Acme/claims/issues/1" }))).toThrow();
	});
});

group("diff baseline and change_request signal", () => {
	test("parses non-negative integer diff stats and ignores partial or malformed output", () => {
		expect(parseDiffStat(JSON.stringify({ additions: 1124, deletions: 4532 }))).toEqual({ additions: 1124, deletions: 4532 });
		expect(parseDiffStat(JSON.stringify({ additions: 0, deletions: 0 }))).toEqual({ additions: 0, deletions: 0 });
		expect(parseDiffStat(JSON.stringify({ url: pr.url, title: "fix: x" }))).toBeUndefined();
		expect(parseDiffStat(JSON.stringify({ additions: -1, deletions: 2 }))).toBeUndefined();
		expect(parseDiffStat("not json")).toBeUndefined();
	});
	test("formats diff growth and change_request count concisely", () => {
		expect(formatChangeSignal({ additions: 6841, deletions: 4245 }, { additions: 1124, deletions: 4532 }, 4))
			.toBe("diff +6841/-4245, was +1124/-4532 at handoff; change_request #4");
		expect(formatChangeSignal({ additions: 50, deletions: 10 }, undefined, 1))
			.toBe("diff +50/-10; change_request #1");
		expect(formatChangeSignal(undefined, undefined, 2)).toBe("change_request #2");
	});
	test("decodeTracked preserves valid baseline and drops malformed baseline", () => {
		expect(decodeTracked({ ...entry, baseline: { additions: 10, deletions: 20 } })?.baseline).toEqual({ additions: 10, deletions: 20 });
		expect(decodeTracked({ ...entry, baseline: { additions: "bad" } })?.baseline).toBeUndefined();
	});
});

test("isPullRequestURL", () => {
	expect(isPullRequestURL(pr.url)).toBe(true);
	expect(isPullRequestURL("42")).toBe(false);
});

test("key is case-insensitive", () => {
	expect(key(pr)).toBe("acme/claims/42");
	expect(key({ ...pr, owner: "acme" })).toBe(key(pr));
});

group("prArgument", () => {
	test("trims the value", () => expect(prArgument({ pr: " 42 " })).toBe("42"));
	test("rejects empty or missing values", () => {
		expect(() => prArgument({ pr: "" })).toThrow();
		expect(() => prArgument({})).toThrow();
		expect(() => prArgument(null)).toThrow();
	});
});

group("createdPullRequest", () => {
	const output = "Creating pull request for feat/x into main in o/r\n\nhttps://github.com/o/r/pull/12\n";
	test("reads the URL that gh pr create prints", () => {
		expect(createdPullRequest("gh pr create --title 'feat: x' --body-file b.md", output)).toBe("https://github.com/o/r/pull/12");
		expect(createdPullRequest("cd repo && git push -u origin HEAD && gh pr create --fill", output)).toBe("https://github.com/o/r/pull/12");
	});
	test("ignores other commands and output without a PR URL", () => {
		expect(createdPullRequest("gh pr view 12", output)).toBeUndefined();
		expect(createdPullRequest("echo gh pr create", "gh pr create")).toBeUndefined();
		expect(createdPullRequest(`opencode run "Run this: gh() { echo x; }; gh pr create --fill" | tail`, output)).toBeUndefined();
		expect(createdPullRequest(`echo 'a; gh pr create'`, output)).toBeUndefined();
		expect(createdPullRequest("gh pr create --fill", "a pull request for branch x already exists")).toBeUndefined();
	});
});

group("summary", () => {
	test("uses the first line with text", () => expect(summary("\n## Ready for your review\nmore")).toBe("Ready for your review"));
	test("skips question fences and the marker", () => {
		expect(summary(":::question\nMerge now?\n:::")).toBe("Merge now?");
		expect(summary("<!-- pr-shepherd -->\nFixed")).toBe("Fixed");
	});
	test("drops HTML from bot posts", () => {
		expect(summary("<details>\n<summary>Walkthrough</summary>\nAdds a guard")).toBe("Walkthrough");
		expect(summary('<a href="https://x">Review stack</a> &amp; more')).toBe("Review stack & more");
		expect(summary("<!-- comment -->\n<p></p>\nReal text")).toBe("Real text");
	});
	test("truncates long lines", () => expect(summary("x".repeat(200), 10)).toBe(`${"x".repeat(9)}…`));
	test("has a default", () => expect(summary("  \n")).toBe("Needs your attention"));
});

group("storage codecs", () => {
	test("tracked entries round-trip and reject broken values", () => {
		expect(decodeTracked(JSON.parse(JSON.stringify(entry)))).toEqual(entry);
		const withTree = { ...entry, worktree: "/tmp/wt-goal" };
		expect(decodeTracked(JSON.parse(JSON.stringify(withTree)))).toEqual(withTree);
		const { origin: _, ...old } = entry;
		expect(decodeTracked(old)).toEqual({ ...entry, origin: null });
		expect(decodeTracked({ ...entry, sessionID: 1 })).toBeUndefined();
		expect(decodeTracked({ ...entry, pr: { ...pr, number: "42" } })).toBeUndefined();
		expect(decodeTracked("x")).toBeUndefined();
	});
});

test("expandSimpleVars expands literal assignments without touching single quotes or command substitutions", () => {
	expect(expandSimpleVars('u=https://github.com/o/r/pull/1; gh pr ready "$u" && gh pr edit "$u" --add-reviewer alex')).toBe(
		'u=https://github.com/o/r/pull/1; gh pr ready "https://github.com/o/r/pull/1"; gh pr edit "https://github.com/o/r/pull/1" --add-reviewer alex',
	);
	expect(expandSimpleVars("url='https://github.com/o/r/pull/2'; gh pr ready ${url}; echo '$url'")).toBe(
		"url='https://github.com/o/r/pull/2'; gh pr ready https://github.com/o/r/pull/2; echo '$url'",
	);
	expect(expandSimpleVars('u=$(evil); gh pr ready "$u"')).toBe('u=$(evil); gh pr ready "$u"');
});

test("describe is PR inventory without waiting or work-state claims", () => {
	const other = { ...entry, pr: { ...pr, number: 7 }, waiting: { reason: "review", since: "2026-10-14T10:30:00.000Z" } };
	const text = describe([entry, other]);
	expect(text).toContain("#7");
	expect(text).toContain("#42");
	expect(text).not.toContain("WAITING");
	expect(text).not.toContain("agent working");
	expect(describe([])).toBe("No tracked pull requests.");
});
