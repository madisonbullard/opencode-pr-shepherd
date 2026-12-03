import { exec } from "./command";
import type { PullRequest } from "./core";

const BATCH = 20;
const TIMEOUT_MS = 60_000;

export type Post = {
	id: string;
	author: string;
	bot: boolean;
	body: string;
	at: string;
	edited: string | null;
	url: string;
};

export type Review = Post & { state: string };

export type Thread = {
	id?: string;
	resolved: boolean;
	outdated: boolean;
	path: string;
	comments: Post[];
};

export type Check = {
	id: string;
	name: string;
	required: boolean;
	status: string;
	conclusion: string | null;
	url: string | null;
};

export type Snapshot = {
	viewer: string;
	state: string;
	isDraft: boolean;
	reviewDecision: string | null;
	headOid: string;
	baseOid?: string;
	checks: string | null;
	checkRuns?: Check[];
	checksComplete?: boolean;
	checksCursor?: string | null;
	baseRefName?: string;
	requiredContexts?: string[];
	requirements?: string;
	mergeable?: string;
	autoMerge?: boolean;
	queueState?: string | null;
	approvers: string[];
	reviews: Review[];
	comments: Post[];
	threads: Thread[];
	threadCount: number;
	threadsCursor?: string | null;
	mergedAt: string | null;
	mergeOid: string | null;
};

const AUTHOR = "author { __typename login }";
const POST = `id body url createdAt lastEditedAt ${AUTHOR}`;
const pullRequest = (number: number, after?: string, threadsAfter?: string) => `
	state isDraft reviewDecision headRefOid baseRefOid mergedAt mergeCommit { oid }
	baseRefName mergeable autoMergeRequest { enabledAt } mergeQueueEntry { state }
	baseRef {
		refUpdateRule { requiredStatusCheckContexts requiredApprovingReviewCount requiresCodeOwnerReviews requiresConversationResolution }
		branchProtectionRule { dismissesStaleReviews requireLastPushApproval requiresStrictStatusChecks requiredStatusChecks { context app { id } } }
		rules(first: 100) {
			pageInfo { hasNextPage }
			nodes { type repositoryRuleset { enforcement } parameters {
				... on PullRequestParameters { requiredApprovingReviewCount requireCodeOwnerReview dismissStaleReviewsOnPush requireLastPushApproval requiredReviewThreadResolution }
				... on RequiredStatusChecksParameters { strictRequiredStatusChecksPolicy requiredStatusChecks { context integrationId } }
				... on WorkflowsParameters { workflows { path ref repositoryId sha } }
				... on RequiredDeploymentsParameters { requiredDeploymentEnvironments }
			} }
		}
	}
	commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100${after ? `, after: ${JSON.stringify(after)}` : ""}) {
		pageInfo { hasNextPage endCursor }
		nodes {
			__typename
			... on CheckRun { id name status conclusion detailsUrl isRequired(pullRequestNumber: ${number}) }
			... on StatusContext { id context state targetUrl isRequired(pullRequestNumber: ${number}) }
		}
	} } } } }
	latestOpinionatedReviews(last: 50) { nodes { state ${AUTHOR} } }
	reviews(last: 50) { nodes { ${POST} state submittedAt } }
	comments(last: 50) { nodes { ${POST} } }
	reviewThreads(first: 100${threadsAfter ? `, after: ${JSON.stringify(threadsAfter)}` : ""}) {
		totalCount pageInfo { hasNextPage endCursor }
		nodes { id isResolved isOutdated path comments(last: 30) { nodes { ${POST} } } }
	}
`;

export function query(prs: readonly Pick<PullRequest, "owner" | "repo" | "number">[], after?: string, threadsAfter?: string): string {
	const parts = prs.map(
		(pr, index) =>
			`p${index}: repository(owner: ${JSON.stringify(pr.owner)}, name: ${JSON.stringify(pr.repo)}) { pullRequest(number: ${pr.number}) { ${pullRequest(pr.number, after, threadsAfter)} } }`,
	);
	return `query { viewer { login } ${parts.join("\n")} }`;
}

type RawAuthor = { __typename?: string; login?: string } | null | undefined;

type RawPost = {
	id: string;
	body?: string;
	url?: string;
	author?: RawAuthor;
	createdAt?: string;
	submittedAt?: string | null;
	lastEditedAt?: string | null;
	state?: string;
};

type RawPullRequest = {
	state: string;
	isDraft: boolean;
	reviewDecision: string | null;
	headRefOid: string;
	baseRefOid?: string;
	mergedAt?: string | null;
	mergeCommit?: { oid: string } | null;
	baseRefName?: string;
	mergeable?: string;
	autoMergeRequest?: { enabledAt: string } | null;
	mergeQueueEntry?: { state: string } | null;
	baseRef?: {
		refUpdateRule?: { requiredStatusCheckContexts: string[]; requiredApprovingReviewCount: number; requiresCodeOwnerReviews: boolean; requiresConversationResolution: boolean } | null;
		branchProtectionRule?: { dismissesStaleReviews: boolean; requireLastPushApproval: boolean; requiresStrictStatusChecks: boolean; requiredStatusChecks: { context: string; app: { id: string } | null }[] } | null;
		rules?: { nodes: RawRule[]; pageInfo: { hasNextPage: boolean } };
	} | null;
	commits: { nodes: { commit: { statusCheckRollup: {
		state: string;
		contexts?: { nodes: RawCheck[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
	} | null } }[] };
	latestOpinionatedReviews: { nodes: { state: string; author?: RawAuthor }[] };
	reviews: { nodes: RawPost[] };
	comments: { nodes: RawPost[] };
	reviewThreads: {
		totalCount: number;
		pageInfo?: { hasNextPage: boolean; endCursor: string | null };
		nodes: { id?: string; isResolved: boolean; isOutdated: boolean; path: string; comments: { nodes: RawPost[] } }[];
	};
};

type RawRule = {
	type: string;
	repositoryRuleset: { enforcement: string } | null;
	parameters: {
		requiredApprovingReviewCount?: number;
		requireCodeOwnerReview?: boolean;
		dismissStaleReviewsOnPush?: boolean;
		requireLastPushApproval?: boolean;
		requiredReviewThreadResolution?: boolean;
		strictRequiredStatusChecksPolicy?: boolean;
		requiredStatusChecks?: { context: string; integrationId: number | null }[];
		workflows?: { path: string; ref: string | null; repositoryId: number; sha: string | null }[];
		requiredDeploymentEnvironments?: string[];
	} | null;
};

type RawCheck =
	| { __typename: "CheckRun"; id: string; name: string; status: string; conclusion: string | null; detailsUrl?: string; isRequired: boolean }
	| { __typename: "StatusContext"; id: string; context: string; state: string; targetUrl?: string; isRequired: boolean };

function check(raw: RawCheck): Check {
	return raw.__typename === "CheckRun"
		? { id: raw.id, name: raw.name, required: raw.isRequired, status: raw.status, conclusion: raw.conclusion, url: raw.detailsUrl ?? null }
		: { id: raw.id, name: raw.context, required: raw.isRequired, status: raw.state === "PENDING" || raw.state === "EXPECTED" ? "IN_PROGRESS" : "COMPLETED", conclusion: raw.state === "PENDING" || raw.state === "EXPECTED" ? null : raw.state, url: raw.targetUrl ?? null };
}

type RawResponse = {
	data?: { [alias: string]: { login?: string; pullRequest?: RawPullRequest | null } | null | undefined } | null;
	errors?: { message: string; path?: (string | number)[] }[];
};

function post(raw: RawPost): Post {
	return {
		id: raw.id,
		author: raw.author?.login ?? "ghost",
		bot: raw.author?.__typename === "Bot",
		body: raw.body ?? "",
		at: raw.submittedAt ?? raw.createdAt ?? "",
		edited: raw.lastEditedAt ?? null,
		url: raw.url ?? "",
	};
}

// One entry per input PR, in order. A PR that GitHub did not return is undefined, so one bad PR
// does not hide the others. Throws only when the whole query failed.
export function parse(output: string, count: number): (Snapshot | undefined)[] {
	const response: RawResponse = JSON.parse(output);
	const viewer = response.data?.viewer?.login;
	if (!response.data || !viewer) {
		const reason = response.errors?.map((error) => error.message).join("; ") ?? output.slice(0, 200);
		throw new Error(`GitHub query failed: ${reason}`);
	}
	const data = response.data;
	return Array.from({ length: count }, (_, index) => {
		if (response.errors?.some((error) => error.path?.[0] === `p${index}`)) return undefined;
		const raw = data[`p${index}`]?.pullRequest;
		if (!raw) return undefined;
		const rollup = raw.commits.nodes[0]?.commit.statusCheckRollup;
		const rules = (raw.baseRef?.rules?.nodes ?? []).filter((rule) => rule.repositoryRuleset?.enforcement === "ACTIVE");
		if (raw.baseRef?.rules?.pageInfo.hasNextPage) return undefined;
		return {
			viewer,
			state: raw.state,
			isDraft: raw.isDraft,
			reviewDecision: raw.reviewDecision,
			headOid: raw.headRefOid,
			baseOid: raw.baseRefOid,
			checks: raw.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
			checkRuns: rollup?.contexts?.nodes.map(check) ?? [],
			checksComplete: rollup == null || rollup.contexts?.pageInfo.hasNextPage === false,
			checksCursor: rollup?.contexts?.pageInfo.endCursor ?? null,
			baseRefName: raw.baseRefName,
			requiredContexts: [...new Set([
				...(raw.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? []),
				...rules.flatMap((rule) => rule.parameters?.requiredStatusChecks?.map((check) => check.context) ?? []),
			])].sort(),
			requirements: JSON.stringify({
				...raw.baseRef?.refUpdateRule,
				requiredStatusCheckContexts: [...(raw.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? [])].sort(),
				...raw.baseRef?.branchProtectionRule,
				requiredStatusChecks: raw.baseRef?.branchProtectionRule?.requiredStatusChecks?.map((check) => `${check.context}:${check.app?.id ?? ""}`).sort() ?? [],
				rules: rules.map((rule) => JSON.stringify({
					type: rule.type, ...rule.parameters,
					requiredStatusChecks: rule.parameters?.requiredStatusChecks?.map((check) => `${check.context}:${check.integrationId ?? ""}`).sort(),
					workflows: rule.parameters?.workflows?.map((workflow) => JSON.stringify(workflow)).sort(),
					requiredDeploymentEnvironments: rule.parameters?.requiredDeploymentEnvironments?.toSorted(),
				})).sort(),
			}),
			mergeable: raw.mergeable,
			autoMerge: Boolean(raw.autoMergeRequest),
			queueState: raw.mergeQueueEntry?.state ?? null,
			approvers: raw.latestOpinionatedReviews.nodes
				.filter((review) => review.state === "APPROVED" && review.author?.__typename !== "Bot")
				.map((review) => review.author?.login ?? "ghost"),
			reviews: raw.reviews.nodes.map((review) => ({ ...post(review), state: review.state ?? "" })),
			comments: raw.comments.nodes.map(post),
			threads: raw.reviewThreads.nodes.map((thread) => ({
				id: thread.id,
				resolved: thread.isResolved,
				outdated: thread.isOutdated,
				path: thread.path,
				comments: thread.comments.nodes.map(post),
			})),
			threadCount: raw.reviewThreads.totalCount,
			threadsCursor: raw.reviewThreads.pageInfo?.hasNextPage ? raw.reviewThreads.pageInfo.endCursor : null,
			mergedAt: raw.mergedAt ?? null,
			mergeOid: raw.mergeCommit?.oid ?? null,
		};
	});
}

// gh exits nonzero when one PR in a batch fails, but still prints the data for the others.
// Each request has a time limit: one stalled request must not stop the poller for good.
export async function snapshots(
	prs: readonly Pick<PullRequest, "owner" | "repo" | "number">[],
	cwd: string,
	signal: AbortSignal,
	run = exec,
	timeout = TIMEOUT_MS,
): Promise<(Snapshot | undefined)[]> {
	const results: (Snapshot | undefined)[] = [];
	let failure: unknown;
	async function fetch(batch: typeof prs, budget: AbortSignal, after?: string, threadsAfter?: string) {
		const { stdout, stderr } = await run("gh", ["api", "graphql", "-f", `query=${query(batch, after, threadsAfter)}`], cwd, AbortSignal.any([signal, budget])).catch((error) => {
			if (budget.aborted && !signal.aborted) throw new Error(`gh api graphql did not answer within ${timeout / 1000} seconds`);
			throw error;
		});
		if (!stdout.trim()) throw new Error(`gh api graphql failed: ${stderr.trim()}`);
		return parse(stdout, batch.length);
	}
	async function recover(batch: typeof prs, budget: AbortSignal): Promise<(Snapshot | undefined)[]> {
		signal.throwIfAborted();
		if (budget.aborted) return batch.map(() => undefined);
		try {
			return await fetch(batch, budget);
		} catch (error) {
			signal.throwIfAborted();
			failure = error;
			if (batch.length === 1 || budget.aborted) return batch.map(() => undefined);
			// A failed combined query must not hide readable PRs. Split only failures,
			// and share the original time limit rather than starting a new one.
			const middle = Math.floor(batch.length / 2);
			return [...await recover(batch.slice(0, middle), budget), ...await recover(batch.slice(middle), budget)];
		}
	}
	for (let start = 0; start < prs.length; start += BATCH) {
		const batch = prs.slice(start, start + BATCH);
		const budget = AbortSignal.timeout(timeout);
		const page = await recover(batch, budget);
		for (const [index, snapshot] of page.entries()) {
			if (!snapshot) continue;
			try {
				const cursors = new Set<string>();
				while (!snapshot.checksComplete && snapshot.checksCursor) {
					const after = snapshot.checksCursor;
					if (cursors.has(after)) throw new Error("GitHub repeated a check page cursor");
					cursors.add(after);
					const [next] = await fetch([batch[index]], budget, after);
					if (!next || next.headOid !== snapshot.headOid) throw new Error("PR head changed while reading check pages; retry next poll");
					snapshot.checkRuns = [...(snapshot.checkRuns ?? []), ...(next.checkRuns ?? [])];
					snapshot.checksComplete = next.checksComplete;
					snapshot.checksCursor = next.checksCursor;
				}
				const threadCursors = new Set<string>();
				while (snapshot.threadsCursor) {
					const after = snapshot.threadsCursor;
					if (threadCursors.has(after)) throw new Error("GitHub repeated a review thread page cursor");
					threadCursors.add(after);
					const [next] = await fetch([batch[index]], budget, undefined, after);
					if (!next || next.headOid !== snapshot.headOid) throw new Error("PR head changed while reading thread pages; retry next poll");
					snapshot.threads.push(...next.threads);
					snapshot.threadsCursor = next.threadsCursor;
					snapshot.threadCount = next.threadCount;
				}
			} catch {
				signal.throwIfAborted();
				// Never combine commits or let one incomplete PR hide the others.
				page[index] = undefined;
			}
		}
		results.push(...page);
	}
	if (failure && results.every((snapshot) => snapshot === undefined)) throw failure;
	return results;
}
