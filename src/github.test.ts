import { expect, test } from "bun:test";
import type { exec } from "./command";
import { parse, query, snapshots } from "./github";

const prs = [{ owner: "acme", repo: "core", number: 2 }];
const response = JSON.stringify({
	data: {
		viewer: { login: "ada" },
		p0: { pullRequest: { state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED", headRefOid: "abc1234", commits: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { totalCount: 0, nodes: [] } } },
	},
});

test("GitHub state keeps required checks separate from optional checks and legacy statuses", () => {
	const raw = JSON.parse(response);
	raw.data.p0.pullRequest.commits.nodes = [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: {
		nodes: [
			{ __typename: "CheckRun", id: "required", name: "test", isRequired: true, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://checks/test" },
			{ __typename: "CheckRun", id: "optional", name: "lint", isRequired: false, status: "IN_PROGRESS", conclusion: null },
			{ __typename: "StatusContext", id: "legacy", context: "deploy", isRequired: true, state: "ERROR", targetUrl: "https://checks/deploy" },
		], pageInfo: { hasNextPage: false, endCursor: null },
	} } } }];
	expect(parse(JSON.stringify(raw), 1)[0]).toMatchObject({
		checkRuns: [
			{ id: "required", name: "test", required: true, status: "COMPLETED", conclusion: "FAILURE", url: "https://checks/test" },
			{ id: "optional", name: "lint", required: false, status: "IN_PROGRESS", conclusion: null, url: null },
			{ id: "legacy", name: "deploy", required: true, status: "COMPLETED", conclusion: "ERROR", url: "https://checks/deploy" },
		],
		checksComplete: true,
	});
});

test("GitHub state includes merge requirements, conflicts, automation and stable thread IDs", () => {
	const raw = JSON.parse(response);
	Object.assign(raw.data.p0.pullRequest, {
		baseRefName: "main", mergeable: "CONFLICTING", autoMergeRequest: { enabledAt: "now" },
		mergeQueueEntry: { state: "UNMERGEABLE" },
		baseRef: { refUpdateRule: { requiredStatusCheckContexts: ["build", "test"], requiredApprovingReviewCount: 2, requiresCodeOwnerReviews: true, requiresConversationResolution: true } },
		reviewThreads: { totalCount: 1, nodes: [{ id: "thread-1", isResolved: false, isOutdated: false, path: "a.ts", comments: { nodes: [] } }] },
	});
	const snapshot = parse(JSON.stringify(raw), 1)[0]!;
	expect(snapshot).toMatchObject({ baseRefName: "main", mergeable: "CONFLICTING", autoMerge: true, queueState: "UNMERGEABLE", requiredContexts: ["build", "test"] });
	expect(snapshot.requirements).toContain('"requiredApprovingReviewCount":2');
	expect(snapshot.threads[0].id).toBe("thread-1");
});

test("check pagination reads failures beyond the first page without mixing commits", async () => {
	const run: typeof exec = async (_command, args) => {
		const next = args[3].includes('after: "page-2"');
		const raw = JSON.parse(response);
		raw.data.p0.pullRequest.commits.nodes = [{ commit: { statusCheckRollup: { state: "PENDING", contexts: {
			nodes: [{ __typename: "CheckRun", id: next ? "last" : "first", name: next ? "required-build" : "optional-lint", isRequired: next, status: next ? "COMPLETED" : "IN_PROGRESS", conclusion: next ? "FAILURE" : null }],
			pageInfo: { hasNextPage: !next, endCursor: next ? null : "page-2" },
		} } } }];
		return { code: 0, stdout: JSON.stringify(raw), stderr: "" };
	};
	const [snapshot] = await snapshots(prs, "/tmp", AbortSignal.timeout(1000), run);
	expect(snapshot?.checkRuns?.map((check) => check.id)).toEqual(["first", "last"]);
	expect(snapshot?.checksComplete).toBe(true);
});

test("active rulesets supply missing required contexts and stable readiness rules", () => {
	const raw = JSON.parse(response);
	const active = { type: "REQUIRED_STATUS_CHECKS", repositoryRuleset: { enforcement: "ACTIVE" }, parameters: { requiredStatusChecks: [{ context: "security", integrationId: 1 }] } };
	const disabled = { ...active, repositoryRuleset: { enforcement: "DISABLED" }, parameters: { requiredStatusChecks: [{ context: "retired", integrationId: 2 }] } };
	raw.data.p0.pullRequest.baseRef = { rules: { nodes: [active, disabled], pageInfo: { hasNextPage: false } } };
	const before = parse(JSON.stringify(raw), 1)[0]!;
	expect(before.requiredContexts).toEqual(["security"]);
	raw.data.p0.pullRequest.baseRef.rules.nodes.reverse();
	expect(parse(JSON.stringify(raw), 1)[0]?.requirements).toBe(before.requirements);
});

test("partial GraphQL errors do not turn unreadable requirements into a valid snapshot", () => {
	const raw = JSON.parse(response);
	raw.data.p1 = raw.data.p0;
	raw.errors = [{ message: "Cannot read branch rules", path: ["p0", "pullRequest", "baseRef", "rules"] }];
	const result = parse(JSON.stringify(raw), 2);
	expect(result[0]).toBeUndefined();
	expect(result[1]?.headOid).toBe("abc1234");
});

test("review thread pages are all observed, including a reopened thread after the first 100", async () => {
	const run: typeof exec = async (_command, args) => {
		const next = args[3].includes('after: "thread-page-2"');
		const raw = JSON.parse(response);
		raw.data.p0.pullRequest.reviewThreads = {
			totalCount: 2, pageInfo: { hasNextPage: !next, endCursor: next ? null : "thread-page-2" },
			nodes: [{ id: next ? "last" : "first", isResolved: !next, isOutdated: false, path: "a.ts", comments: { nodes: [] } }],
		};
		return { code: 0, stdout: JSON.stringify(raw), stderr: "" };
	};
	const [snapshot] = await snapshots(prs, "/tmp", AbortSignal.timeout(1000), run);
	expect(snapshot?.threads.map((thread) => thread.id)).toEqual(["first", "last"]);
});

test("a force-push during pagination defers only that PR instead of mixing check results", async () => {
	const run: typeof exec = async (_command, args) => {
		const next = args[3].includes('after: "page-2"');
		const raw = JSON.parse(response);
		raw.data.p1 = structuredClone(raw.data.p0);
		raw.data.p0.pullRequest.headRefOid = next ? "new-head" : "old-head";
		raw.data.p0.pullRequest.commits.nodes = [{ commit: { statusCheckRollup: { state: "PENDING", contexts: {
			nodes: [], pageInfo: { hasNextPage: !next, endCursor: next ? null : "page-2" },
		} } } }];
		return { code: 0, stdout: JSON.stringify(raw), stderr: "" };
	};
	const result = await snapshots([...prs, { ...prs[0], number: 3 }], "/tmp", AbortSignal.timeout(1000), run);
	expect(result[0]).toBeUndefined();
	expect(result[1]?.headOid).toBe("abc1234");
});

test("a stalled GitHub query times out, so the next poll can run", async () => {
	const stalled: typeof exec = (_command, _args, _cwd, signal) =>
		new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	const started = Date.now();
	await expect(snapshots(prs, "/tmp", new AbortController().signal, stalled, 20)).rejects.toThrow("did not answer within");
	expect(Date.now() - started).toBeLessThan(1000);
});

test("plugin unload still cancels a GitHub query", async () => {
	const controller = new AbortController();
	controller.abort(new Error("Plugin unloaded"));
	const run: typeof exec = async (_command, _args, _cwd, signal) => {
		signal.throwIfAborted();
		throw new Error("Child command should not start");
	};
	await expect(snapshots(prs, "/tmp", controller.signal, run)).rejects.toThrow("Plugin unloaded");
});

test("one failed PR query does not discard healthy PRs in the same or later batches", async () => {
	const many = Array.from({ length: 21 }, (_, number) => ({ owner: "acme", repo: "core", number }));
	const run: typeof exec = async (_command, args) => {
		const numbers = [...args[3].matchAll(/pullRequest\(number: (\d+)\)/g)].map((match) => Number(match[1]));
		if (numbers.includes(7)) return { code: 1, stdout: "<html>Gateway timeout</html>", stderr: "gh: HTTP 504" };
		const data = Object.fromEntries(numbers.map((number, index) => [`p${index}`, { pullRequest: { ...JSON.parse(response).data.p0.pullRequest, headRefOid: `head${number}` } }]));
		return { code: 0, stdout: JSON.stringify({ data: { viewer: { login: "ada" }, ...data } }), stderr: "" };
	};
	const results = await snapshots(many, "/tmp", AbortSignal.timeout(1000), run);
	expect(results.map((snapshot) => snapshot?.headOid)).toEqual([
		"head0", "head1", "head2", "head3", "head4", "head5", "head6", undefined,
		"head8", "head9", "head10", "head11", "head12", "head13", "head14",
		"head15", "head16", "head17", "head18", "head19", "head20",
	]);
});

test("a failed combined query recovers when each PR can be read on its own", async () => {
	const run: typeof exec = async (_command, args) => {
		const numbers = [...args[3].matchAll(/pullRequest\(number: (\d+)\)/g)].map((match) => match[1]);
		if (numbers.length > 1) return { code: 1, stdout: "", stderr: "gh: HTTP 504" };
		const raw = JSON.parse(response);
		raw.data.p0.pullRequest.headRefOid = `head${numbers[0]}`;
		return { code: 0, stdout: JSON.stringify(raw), stderr: "" };
	};
	const results = await snapshots([...prs, { ...prs[0], number: 3 }], "/tmp", AbortSignal.timeout(1000), run);
	expect(results.map((snapshot) => snapshot?.headOid)).toEqual(["head2", "head3"]);
});

test("a failed later batch does not discard earlier successful reads", async () => {
	const many = Array.from({ length: 21 }, (_, number) => ({ owner: "acme", repo: "core", number }));
	const run: typeof exec = async (_command, args) => {
		const numbers = [...args[3].matchAll(/pullRequest\(number: (\d+)\)/g)].map((match) => Number(match[1]));
		if (numbers.includes(20)) return { code: 1, stdout: "", stderr: "gh: HTTP 504" };
		const data = Object.fromEntries(numbers.map((_number, index) => [`p${index}`, JSON.parse(response).data.p0]));
		return { code: 0, stdout: JSON.stringify({ data: { viewer: { login: "ada" }, ...data } }), stderr: "" };
	};
	const results = await snapshots(many, "/tmp", AbortSignal.timeout(1000), run);
	expect(results).toHaveLength(21);
	expect(results.slice(0, 20).every((snapshot) => snapshot?.headOid === "abc1234")).toBe(true);
	expect(results[20]).toBeUndefined();
});

test("fallback reads share the original deadline and stop starting queries when it expires", async () => {
	let calls = 0;
	const run: typeof exec = async (_command, _args, _cwd, signal) => {
		calls++;
		if (calls === 1) return { code: 1, stdout: "", stderr: "gh: HTTP 504" };
		return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	};
	const started = Date.now();
	await expect(snapshots([...prs, { ...prs[0], number: 3 }], "/tmp", new AbortController().signal, run, 20)).rejects.toThrow("did not answer within");
	expect(calls).toBe(2);
	expect(Date.now() - started).toBeLessThan(1000);
});

test("plugin unload during fallback stops instead of marking PRs unreadable", async () => {
	const controller = new AbortController();
	let calls = 0;
	const run: typeof exec = async (_command, _args, _cwd, signal) => {
		calls++;
		if (calls === 1) return { code: 1, stdout: "", stderr: "gh: HTTP 504" };
		controller.abort(new Error("Plugin unloaded during fallback"));
		signal.throwIfAborted();
		throw new Error("Unreachable");
	};
	await expect(snapshots([...prs, { ...prs[0], number: 3 }], "/tmp", controller.signal, run)).rejects.toThrow("Plugin unloaded during fallback");
	expect(calls).toBe(2);
});

test("GitHub data comes back in input order across batches", async () => {
	const many = Array.from({ length: 21 }, (_, number) => ({ owner: "acme", repo: "core", number }));
	const queries: string[] = [];
	// Answer each batch with its first PR number as the head, so order is visible.
	const run: typeof exec = async (command, args) => {
		expect(command).toBe("gh");
		const query = args[3];
		queries.push(query);
		const numbers = [...query.matchAll(/pullRequest\(number: (\d+)\)/g)].map((match) => match[1]);
		const data = Object.fromEntries(numbers.map((number, index) => [`p${index}`, { pullRequest: { ...JSON.parse(response).data.p0.pullRequest, headRefOid: `head${number}` } }]));
		return { code: 0, stdout: JSON.stringify({ data: { viewer: { login: "ada" }, ...data } }), stderr: "" };
	};
	const results = await snapshots(many, "/tmp", AbortSignal.timeout(1000), run);
	expect(queries).toHaveLength(2);
	expect(results.map((snapshot) => snapshot?.headOid)).toEqual(many.map((pr) => `head${pr.number}`));
	expect(results[0]).toMatchObject({ viewer: "ada", reviewDecision: "REVIEW_REQUIRED" });
});

test("approvers come from latestOpinionatedReviews so a follow-up comment does not hide approval", () => {
	const gql = query(prs);
	expect(gql).toContain("latestOpinionatedReviews(last: 50)");
	expect(gql).not.toContain("latestReviews(last: 50)");
	const raw = JSON.parse(response);
	raw.data.p0.pullRequest.latestOpinionatedReviews = {
		nodes: [
			{ state: "APPROVED", author: { __typename: "User", login: "eric" } },
			{ state: "CHANGES_REQUESTED", author: { __typename: "User", login: "sam" } },
			{ state: "DISMISSED", author: { __typename: "User", login: "pat" } },
			{ state: "APPROVED", author: { __typename: "Bot", login: "coderabbitai" } },
		],
	};
	expect(parse(JSON.stringify(raw), 1)[0]?.approvers).toEqual(["eric"]);
});
