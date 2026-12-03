import { createHash } from "node:crypto";
import { isPullRequestURL, summary, words } from "./core";
import type { Check, Post, Snapshot } from "./github";

export const MARKER = "<!-- pr-shepherd -->";
const passing = (check: Check) => check.status === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion ?? "");
const requiredPass = (checks: readonly Check[], contexts: readonly string[] = []) =>
	(checks.some((check) => check.required) || contexts.length > 0) &&
	contexts.every((name) => checks.some((check) => check.required && check.name === name && passing(check))) &&
	checks.filter((check) => check.required).every(passing);
const finished = (checks: readonly Check[], contexts: readonly string[] = []) =>
	checks.length > 0 && contexts.every((name) => checks.some((check) => check.required && check.name === name)) &&
	checks.every((check) => check.status === "COMPLETED");
const checkResult = (checks: readonly Check[]) => JSON.stringify(checks.map((check) => `${check.id}:${check.conclusion}`).sort());

export type Item = { text: string; url: string | null; threadIds?: string[] };

export type Cursor = {
	seen: string[];
	checks: string | null;
	reviewDecision: string | null;
	state: string;
	headOid: string;
	checkRuns?: Check[];
	checksComplete?: boolean;
	requiredContexts?: string[];
	details?: Pick<Snapshot, "isDraft" | "baseRefName" | "requirements" | "mergeable" | "autoMerge" | "queueState">;
	openThreads?: string[];
	delivery?: { id: string; text: string };
	expected?: { headOid?: string; isDraft?: boolean; autoMerge?: boolean; resolvedThreads?: string[] };
	pending: Item[];
};

export type Step = {
	cursor: Cursor;
	deliver: Item[];
};

const BOT_COUNTS: [RegExp, (count: string) => string][] = [
	[/\*\*Actionable comments posted:\s*(\d+)\*\*/i, (count) => `${count} actionable`],
	[/found\s+(\d+)\s+potential issues?/i, (count) => `${count} potential issues`],
];

function hint(body: string): string {
	for (const [pattern, format] of BOT_COUNTS) {
		const match = pattern.exec(body);
		if (match) return ` [${format(match[1])}]`;
	}
	return "";
}

// Compare content, not edit times. Keep review state too: a dismissal can have the same body.
function content(body: string): string {
	// Do not normalize code: whitespace and Markdown characters can be part of a fix.
	return body.trim().split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g)
		.map((part, index) => index % 2 ? part : part.replace(/\*\*|__/g, "").replace(/^#{1,6}\s+/gm, "").replace(/\s+/g, " ")).join("");
}
const version = (post: Post, normalize = true) => `${post.id}@${createHash("sha256").update(JSON.stringify([post.author, normalize ? content(post.body) : post.body.trim(), "state" in post ? post.state : null])).digest("hex")}`;
const id = (seenVersion: string) => seenVersion.slice(0, seenVersion.lastIndexOf("@"));

function noFindings(post: Post): boolean {
	if (!post.bot || ("state" in post && post.state !== "COMMENTED")) return false;
	const clean = post.body.trim().replace(/[*_`]/g, "");
	// Match only the whole message. A zero count followed by other feedback still needs review.
	return /^(?:no new (?:comments|findings)|no issues found|no actionable comments(?: were generated(?: in the recent review)?)?|actionable comments posted:\s*0|(?:review in progress|still reviewing)(?:\s*\(\d+\/\d+\))?)[.!…]?$/i.test(clean);
}

// Sticky bot status/summary comments (CodeRabbit [!NOTE]/Walkthrough, SureSpect headers,
// Wiz/Socket/Blacksmith/Mintlify dashboards) are edited repeatedly per push without new findings.
const STICKY_BOT_SUMMARY = /^(?:\[!(?:note|tip|important|caution|warning)\]|(?:summary(?:\s+by\s+\w+)?|walkthrough|sequence\s+diagram|poem|finishing\s+touches|surespect\s+review|wiz\s+scan\s+summary|socket\s+security|review\s+the\s+following\s+changes|no\s+actionable\s+comments|actionable\s+comments\s+posted:\s*0|review\s+in\s+progress|still\s+reviewing|blacksmith|mintlify|deployment\s+preview)\b)/i;

function hasPositiveFindings(body: string): boolean {
	for (const [pattern] of BOT_COUNTS) {
		const match = pattern.exec(body);
		if (match && Number(match[1]) > 0) return true;
	}
	return false;
}

function stickyBotEdit(post: Post, edited: boolean): boolean {
	if (!post.bot || !edited) return false;
	if (hasPositiveFindings(post.body)) return false;
	return STICKY_BOT_SUMMARY.test(summary(post.body));
}

function posts(snapshot: Snapshot): Post[] {
	return [...snapshot.reviews, ...snapshot.comments, ...snapshot.threads.flatMap((thread) => thread.comments)];
}

export function baseline(snapshot: Snapshot): Cursor {
	return {
		seen: posts(snapshot).map((post) => version(post)),
		checks: snapshot.checks,
		reviewDecision: snapshot.reviewDecision,
		state: snapshot.state,
		headOid: snapshot.headOid,
		checkRuns: snapshot.checkRuns,
		checksComplete: snapshot.checksComplete,
		requiredContexts: snapshot.requiredContexts,
		details: { isDraft: snapshot.isDraft, baseRefName: snapshot.baseRefName, requirements: snapshot.requirements, mergeable: snapshot.mergeable, autoMerge: snapshot.autoMerge, queueState: snapshot.queueState },
		openThreads: snapshot.threads.filter((thread) => !thread.resolved && !thread.outdated && thread.id).map((thread) => thread.id!),
		pending: [],
	};
}

// Pure mediator: unchanged observations never reach the agent delivery service.
export function step(previous: Cursor, snapshot: Snapshot, _now?: number): Step {
	const seen = new Set(previous.seen);
	const seenIds = new Set(previous.seen.map(id));
	const items: Item[] = [];

	const consider = (post: Post, describe: (verb: string) => string | null) => {
		// Recognize old timestamp cursors on their first pulse; do not replay unchanged history.
		if (seen.has(version(post)) || seen.has(version(post, false)) || seen.has(`${post.id}@${post.edited ?? ""}`)) return;
		if (post.author === snapshot.viewer && post.body.includes(MARKER)) return;
		if (noFindings(post)) return;
		const text = describe(seenIds.has(post.id) ? "edited" : "new");
		if (text) items.push({ text, url: post.url || null });
	};
	const who = (post: Post) => (post.author === snapshot.viewer ? `${post.author} (you)` : post.author);

	for (const review of snapshot.reviews) {
		consider(review, (verb) => {
			const decisive = ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state);
			if (!review.body.trim() && !decisive) return null;
			const body = review.body.trim() ? `: ${summary(review.body)}${hint(review.body)}` : "";
			return `${verb} review by ${who(review)} (${review.state})${body}`;
		});
	}
	for (const comment of snapshot.comments) {
		consider(comment, (verb) => {
			if (stickyBotEdit(comment, verb === "edited")) return null;
			return `${verb} comment by ${who(comment)}: ${summary(comment.body)}${hint(comment.body)}`;
		});
	}
	for (const thread of snapshot.threads) {
		for (const comment of thread.comments) {
			consider(comment, (verb) => `${verb} thread comment by ${who(comment)} on ${thread.path}: ${summary(comment.body)}`);
		}
	}

	for (const check of snapshot.checkRuns ?? []) {
		const failed = check.status === "COMPLETED" && check.conclusion !== null && !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion);
		const known = previous.headOid === snapshot.headOid && previous.checkRuns?.some((old) => old.id === check.id && old.conclusion === check.conclusion && old.required);
		if (check.required && failed && !known && previous.checkRuns) {
			items.push({ text: `required check ${check.name} ${check.conclusion} on ${snapshot.headOid.slice(0, 7)}`, url: check.url });
		}
	}
	if (previous.checkRuns && snapshot.checkRuns && snapshot.checksComplete) {
		const sameHead = previous.headOid === snapshot.headOid;
		const ready = requiredPass(snapshot.checkRuns, snapshot.requiredContexts);
		const newlyReady = ready && !(sameHead && previous.checksComplete && requiredPass(previous.checkRuns, previous.requiredContexts));
		const done = finished(snapshot.checkRuns, snapshot.requiredContexts);
		if (done && !(sameHead && previous.checksComplete && finished(previous.checkRuns, previous.requiredContexts) && checkResult(previous.checkRuns) === checkResult(snapshot.checkRuns))) {
			items.push({ text: `all CI checks finished on ${snapshot.headOid.slice(0, 7)}${ready ? "; all required checks pass" : ""}: ${snapshot.checkRuns.map((check) => `${check.name}: ${check.conclusion}`).join(", ")}`, url: null });
		} else if (newlyReady) {
			items.push({ text: `all required checks pass on ${snapshot.headOid.slice(0, 7)}`, url: null });
		}
	}
	if (snapshot.reviewDecision !== previous.reviewDecision) {
		items.push({ text: `review decision is now ${snapshot.reviewDecision ?? "unset"}`, url: null });
	}
	if (snapshot.state !== previous.state) {
		items.push({ text: `PR is now ${snapshot.state}`, url: null });
	}
	if (previous.headOid !== snapshot.headOid && previous.expected?.headOid !== snapshot.headOid) items.push({ text: `PR head changed to ${snapshot.headOid.slice(0, 7)}`, url: null });
	const old = previous.details;
	if (old) {
		const add = (text: string) => items.push({ text, url: null });
		if (old.baseRefName !== undefined && old.baseRefName !== snapshot.baseRefName) add(`base branch is now ${snapshot.baseRefName}`);
		if (old.isDraft !== snapshot.isDraft && previous.expected?.isDraft !== snapshot.isDraft) add(snapshot.isDraft ? "PR changed to draft" : "PR marked ready for review");
		if (old.requirements !== undefined && old.requirements !== snapshot.requirements) add("merge requirements changed");
		if (old.mergeable !== snapshot.mergeable && snapshot.mergeable === "CONFLICTING") add("merge conflict detected");
		if (old.mergeable === "CONFLICTING" && snapshot.mergeable === "MERGEABLE") add("merge conflict cleared");
		if (old.autoMerge === true && snapshot.autoMerge === false && snapshot.state === "OPEN" && previous.expected?.autoMerge !== false) add("auto-merge disabled");
		if (old.queueState && snapshot.queueState === null && snapshot.state === "OPEN") add("PR removed from merge queue");
		if (old.queueState !== snapshot.queueState && snapshot.queueState === "UNMERGEABLE") add("merge queue UNMERGEABLE");
	}
	if (previous.openThreads) {
		const open = snapshot.threads.filter((thread) => !thread.resolved && !thread.outdated);
		for (const thread of open) {
			if (thread.id && !previous.openThreads.includes(thread.id) && thread.comments.every((post) => seen.has(version(post)))) {
				items.push({ text: `review thread reopened on ${thread.path}`, url: thread.comments[0]?.url ?? null });
			}
		}
		if (previous.openThreads.length > 0 && open.length === 0 && snapshot.threadCount === snapshot.threads.length &&
			previous.openThreads.every((id) => snapshot.threads.some((thread) => thread.id === id && thread.resolved)) &&
			!previous.openThreads.every((id) => previous.expected?.resolvedThreads?.includes(id))) {
			items.push({ text: "last blocking review thread resolved", url: null, threadIds: previous.openThreads });
		}
	}

	const pending = [
		// Old delayed rollup alerts cannot distinguish optional failures.
		...previous.pending.filter((item) => previous.checkRuns !== undefined || !/^checks (?:SUCCESS|FAILURE|ERROR) on /.test(item.text)),
		...items,
	];
	const next = baseline(snapshot);
	if (snapshot.mergeable === "UNKNOWN" && next.details && previous.details?.mergeable) {
		next.details.mergeable = previous.details.mergeable;
	}

	return {
		cursor: {
			...next,
			...(previous.delivery ? { delivery: previous.delivery } : {}),
		},
		deliver: pending,
	};
}

export function digest(label: string, url: string, items: readonly Item[]): string {
	return [
		`PR shepherd: new activity on ${label} (${url})`,
		"",
		...items.map((item) => `- ${item.text}${item.url ? ` (${item.url})` : ""}`),
		"",
		"Summary only. Read the full state with gh before you act.",
	].join("\n");
}

export function mergeProblems(snapshot: Snapshot, auto: boolean): string[] {
	const problems: string[] = [];
	if (snapshot.state !== "OPEN") problems.push(`the PR is ${snapshot.state}`);
	if (snapshot.isDraft) problems.push("the PR is a draft");
	if (!snapshot.approvers.some((login) => login !== snapshot.viewer)) problems.push("no approval from another person");
	if (snapshot.reviewDecision === "CHANGES_REQUESTED" || snapshot.reviewDecision === "REVIEW_REQUIRED") {
		problems.push(`review decision is ${snapshot.reviewDecision}`);
	}
	if (snapshot.threadCount > snapshot.threads.length) {
		problems.push(`the PR has ${snapshot.threadCount} review threads, more than the guard can check`);
	}
	// A human may keep a thread open after the agent answers it. A bot thread must be resolved.
	const blocking = snapshot.threads.filter((thread) => {
		if (thread.resolved || thread.outdated) return false;
		if (thread.comments[0]?.bot) return true;
		return thread.comments.at(-1)?.author !== snapshot.viewer;
	}).length;
	if (blocking > 0) problems.push(`${blocking} open review thread${blocking === 1 ? "" : "s"} that need an answer or a fix`);
	const failed = snapshot.checks === "FAILURE" || snapshot.checks === "ERROR";
	if (failed || (!auto && snapshot.checks !== null && snapshot.checks !== "SUCCESS")) {
		problems.push(`checks are ${snapshot.checks}${failed ? "" : " (use --auto to merge when they pass)"}`);
	}
	return problems;
}

export type MergeCommand =
	| { type: "merge"; pr: string | null; repo: string | null; auto: boolean; head?: string }
	| { type: "other-merge" };

const VALUED = new Set(["-t", "--subject", "-b", "--body", "-F", "--body-file", "-A", "--author-email", "--match-head-commit"]);

export function mergeCommand(command: string): MergeCommand | undefined {
	const all = words(command);
	const start = all.findIndex((word, index) => word === "gh" && all[index + 1] === "pr" && all[index + 2] === "merge");
	if (start === -1) {
		const api = all.findIndex((word, index) => word === "gh" && all[index + 1] === "api");
		return api !== -1 && all.slice(api).some((word) => /\/pulls\/\d+\/merge\b|mergePullRequest|enablePullRequestAutoMerge/.test(word))
			? { type: "other-merge" }
			: undefined;
	}
	const rest = all.slice(start + 3);
	if (rest.includes("--disable-auto")) return undefined;
	const merge: MergeCommand = { type: "merge", pr: null, repo: null, auto: rest.includes("--auto") };
	for (let index = 0; index < rest.length; index++) {
		const word = rest[index];
		if (word === "-R" || word === "--repo") merge.repo = rest[++index] ?? null;
		else if (word.startsWith("--repo=")) merge.repo = word.slice("--repo=".length);
		else if (word === "--match-head-commit") merge.head = rest[++index] ?? "";
		else if (word.startsWith("--match-head-commit=")) merge.head = word.slice("--match-head-commit=".length);
		else if (VALUED.has(word)) index++;
		else if (!word.startsWith("-") && merge.pr === null) merge.pr = word;
	}
	return merge;
}

export type ReviewerCommand =
	| { type: "draft-create" }
	| { type: "request"; pr: string | null; repo: string | null }
	| { type: "api" };

// Keep ready/draft transitions separate from reviewer requests: marking a draft
// ready is valid, while adding reviewers to a draft is not.
export function readyCommand(command: string): { type: "ready"; pr: string | null; repo: string | null } | { type: "api" } | undefined {
	const all = words(command);
	const start = all.findIndex((word, index) => word === "gh" && all[index + 1] === "pr" && all[index + 2] === "ready");
	if (start === -1) return /\bmarkPullRequestReadyForReview\b/.test(command) && all.some((word, index) => word === "gh" && all[index + 1] === "api") ? { type: "api" } : undefined;
	const rest = all.slice(start + 3);
	if (rest.includes("--undo")) return undefined;
	const result: { type: "ready"; pr: string | null; repo: string | null } = { type: "ready", pr: null, repo: null };
	for (let index = 0; index < rest.length; index++) {
		const word = rest[index];
		if (word === "-R" || word === "--repo") result.repo = rest[++index] ?? null;
		else if (word.startsWith("--repo=")) result.repo = word.slice("--repo=".length);
		else if (!word.startsWith("-") && result.pr === null) result.pr = word;
	}
	return result;
}

const flag = (rest: readonly string[], ...names: string[]) =>
	rest.some((word) => names.includes(word) || names.some((name) => name.startsWith("--") && word.startsWith(`${name}=`)));

// Reviewers are only for PRs that are ready for review, so find every way to request them.
export function reviewerCommand(command: string): ReviewerCommand | undefined {
	const all = words(command);
	const at = (...sequence: string[]) =>
		all.findIndex((_, index) => sequence.every((word, offset) => all[index + offset] === word));
	const create = at("gh", "pr", "create");
	if (create !== -1) {
		const rest = all.slice(create + 3);
		return flag(rest, "--draft", "-d") && flag(rest, "--reviewer", "-r") ? { type: "draft-create" } : undefined;
	}
	const edit = at("gh", "pr", "edit");
	if (edit !== -1) {
		const rest = all.slice(edit + 3);
		if (!flag(rest, "--add-reviewer")) return undefined;
		const request: ReviewerCommand = { type: "request", pr: null, repo: null };
		for (let index = 0; index < rest.length; index++) {
			const word = rest[index];
			if (word === "-R" || word === "--repo") request.repo = rest[++index] ?? null;
			else if (word.startsWith("--repo=")) request.repo = word.slice("--repo=".length);
			else if (word.startsWith("-")) {
				if (!word.includes("=")) index++;
			} else if (request.pr === null) request.pr = word;
		}
		return request;
	}
	const api = at("gh", "api");
	if (api === -1) return undefined;
	const rest = all.slice(api + 2);
	if (rest.some((word) => word.includes("requestReviews"))) return { type: "api" };
	const path = rest.map((word) => /repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/requested_reviewers/.exec(word)).find(Boolean);
	if (!path) return undefined;
	const method = rest[rest.findIndex((word) => word === "-X" || word === "--method") + 1]?.toUpperCase();
	const writes = method === "POST" || (method === undefined && flag(rest, "-f", "-F", "--field", "--raw-field", "--input"));
	return writes ? { type: "request", pr: `https://github.com/${path[1]}/${path[2]}/pull/${path[3]}`, repo: null } : undefined;
}

export function prTarget(pr: string | null, repo: string | null): string | null {
	if (pr && isPullRequestURL(pr)) return pr;
	if (pr && /^\d+$/.test(pr) && repo) return `https://github.com/${repo}/pull/${pr}`;
	return null;
}

export function decodeCursor(value: unknown): Cursor | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const cursor: Partial<Cursor> = value;
	if (!Array.isArray(cursor.seen) || !Array.isArray(cursor.pending)) return undefined;
	if (typeof cursor.state !== "string" || typeof cursor.headOid !== "string") return undefined;
	const text = (field: unknown) => (typeof field === "string" ? field : null);
	return {
		seen: cursor.seen.filter((entry) => typeof entry === "string"),
		checks: text(cursor.checks),
		reviewDecision: text(cursor.reviewDecision),
		state: cursor.state,
		headOid: cursor.headOid,
		checkRuns: cursor.checkRuns,
		checksComplete: cursor.checksComplete,
		requiredContexts: cursor.requiredContexts,
		details: cursor.details,
		openThreads: cursor.openThreads,
		...(cursor.delivery ? { delivery: cursor.delivery } : {}),
		...(cursor.expected ? { expected: cursor.expected } : {}),
		pending: cursor.pending
			.filter((item) => typeof item?.text === "string")
			.map((item) => ({ text: item.text, url: text(item.url), ...(item.threadIds ? { threadIds: item.threadIds } : {}) })),
	};
}
