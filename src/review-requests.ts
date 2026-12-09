import { join } from "node:path";
import { label, segments, words } from "./core";
import { MAX_RETRIES, retryAt, type ProviderFailure } from "./provider-retry";

export const REVIEWER = "pr-reviewer";
export const REVIEW_AGENTS: readonly string[] = [REVIEWER, "pr-review-finder", "pr-review-skeptic"];
export const SEARCH = "is:pr is:open draft:false user-review-requested:@me";
export const STATE = "review-request/";
export const SESSION = "review-session/";
export const RULES = "review-rules/";
// A new session may be idle for a moment before its first turn. Do not call it failed in that time.
export const GRACE_MS = 2 * 60_000;
// A review that runs longer is aborted and counts as failed.
export const MAX_RUN_MS = 45 * 60_000;
export const MAX_FAILURES = 2;
const MAX_FINDINGS = 20;

export type Candidate = { owner: string; repo: string; number: number; url: string; title: string; head: string; base: string };

export const prKey = (pr: Pick<Candidate, "owner" | "repo" | "number">) => `${pr.owner}/${pr.repo}/${pr.number}`.toLowerCase();
const SHA = /^[a-f0-9]{40}$/;

export function searchQuery(after?: string): string {
	return `query { viewer { login } search(query: ${JSON.stringify(SEARCH)}, type: ISSUE, first: 50${after ? `, after: ${JSON.stringify(after)}` : ""}) { pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { number url title isDraft state headRefOid baseRefOid repository { name owner { login } } } } } }`;
}

type RawNode = {
	number?: unknown; url?: unknown; title?: unknown; isDraft?: unknown; state?: unknown; headRefOid?: unknown; baseRefOid?: unknown;
	repository?: { name?: unknown; owner?: { login?: unknown } };
};

export function parseSearch(stdout: string): { candidates: Candidate[]; next: string | undefined } {
	const data: { data?: { search?: { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: unknown } } } = JSON.parse(stdout);
	const search = data.data?.search;
	if (!search || !Array.isArray(search.nodes)) throw new Error(`GitHub returned no search results: ${stdout.slice(0, 200)}`);
	const candidates: Candidate[] = [];
	for (const node of search.nodes) {
		if (typeof node !== "object" || node === null) continue;
		const raw: RawNode = node;
		const owner = raw.repository?.owner?.login;
		const repo = raw.repository?.name;
		if (typeof owner !== "string" || typeof repo !== "string" || typeof raw.number !== "number" || typeof raw.url !== "string") continue;
		if (raw.isDraft === true || raw.state !== "OPEN" || typeof raw.headRefOid !== "string" || !SHA.test(raw.headRefOid) || typeof raw.baseRefOid !== "string" || !SHA.test(raw.baseRefOid)) continue;
		candidates.push({ owner, repo, number: raw.number, url: raw.url, title: typeof raw.title === "string" ? raw.title : "", head: raw.headRefOid, base: raw.baseRefOid });
	}
	const { hasNextPage, endCursor } = search.pageInfo ?? {};
	return { candidates, next: hasNextPage === true && typeof endCursor === "string" ? endCursor : undefined };
}

export function inOrgs(candidate: Pick<Candidate, "owner">, orgs: readonly string[]): boolean {
	return orgs.length === 0 || orgs.includes(candidate.owner.toLowerCase());
}

export type Run = Candidate & { last?: string; dryRun: boolean };

export type State = {
	// When the plugin first saw the request. Older requests start first.
	requestedAt: number;
	// The last head that has a posted review (or a dry-run report).
	reviewed?: string;
	// A running review: its session, start time, worktree folder, and task.
	running?: { session: string; at: number; worktree: string; run: Run };
	failed?: { head: string; count: number };
	// Reviews that ended on a provider error (such as a spend limit) wait for the provider, not a new head.
	waiting?: { head: string; count: number; until: number };
};

export function decodeState(value: unknown): State | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw: { requestedAt?: unknown; reviewed?: unknown; running?: unknown; failed?: { head?: unknown; count?: unknown } | null; waiting?: { head?: unknown; count?: unknown; until?: unknown } | null } = value;
	if (typeof raw.requestedAt !== "number") return undefined;
	const failed = raw.failed && typeof raw.failed.head === "string" && typeof raw.failed.count === "number" ? { head: raw.failed.head, count: raw.failed.count } : undefined;
	const waiting = raw.waiting && typeof raw.waiting.head === "string" && typeof raw.waiting.count === "number" && typeof raw.waiting.until === "number"
		? { head: raw.waiting.head, count: raw.waiting.count, until: raw.waiting.until } : undefined;
	const running = decodeRunning(raw.running);
	return {
		requestedAt: raw.requestedAt,
		...(typeof raw.reviewed === "string" ? { reviewed: raw.reviewed } : {}),
		...(running ? { running } : {}),
		...(failed ? { failed } : {}),
		...(waiting ? { waiting } : {}),
	};
}

function decodeRunning(value: unknown): State["running"] {
	if (typeof value !== "object" || value === null) return undefined;
	const raw: { session?: unknown; at?: unknown; worktree?: unknown; run?: Partial<Run> | null } = value;
	const run = raw.run;
	if (typeof raw.session !== "string" || typeof raw.at !== "number" || typeof raw.worktree !== "string" || !run) return undefined;
	if (typeof run.owner !== "string" || typeof run.repo !== "string" || typeof run.number !== "number" || typeof run.url !== "string" || typeof run.head !== "string" || typeof run.base !== "string") return undefined;
	return {
		session: raw.session, at: raw.at, worktree: raw.worktree,
		run: { owner: run.owner, repo: run.repo, number: run.number, url: run.url, title: typeof run.title === "string" ? run.title : "", head: run.head, base: run.base, dryRun: run.dryRun === true, ...(typeof run.last === "string" ? { last: run.last } : {}) },
	};
}

export function wantsReview(candidate: Candidate, state: State | undefined, now = Date.now()): boolean {
	if (state?.running) return false;
	if (state?.reviewed === candidate.head) return false;
	if (state?.waiting?.head === candidate.head && now < state.waiting.until) return false;
	return !(state?.failed?.head === candidate.head && state.failed.count >= MAX_FAILURES);
}

// At most one start per pulse: the oldest request that wants a review.
export function pick(candidates: readonly Candidate[], states: ReadonlyMap<string, State | undefined>): Candidate | undefined {
	return candidates
		.filter((candidate) => wantsReview(candidate, states.get(prKey(candidate))))
		.sort((a, b) => (states.get(prKey(a))?.requestedAt ?? Infinity) - (states.get(prKey(b))?.requestedAt ?? Infinity))[0];
}

// "running" while the session tree works. Afterwards the posted head tells success from failure.
export function settle(state: State, now: number, busy: boolean): "running" | "done" | "failed" {
	const running = state.running;
	if (!running) return "running";
	const age = now - running.at;
	if (age < MAX_RUN_MS && (busy || age < GRACE_MS)) return "running";
	return state.reviewed === running.run.head ? "done" : "failed";
}

export const failure = (state: State, head: string): State => ({ ...state, failed: { head, count: state.failed?.head === head ? state.failed.count + 1 : 1 } });

// A provider failure waits for `retryAt` instead of counting, up to MAX_RETRIES times for one head.
export function afterEnd(state: State, outcome: "done" | "failed", provider?: ProviderFailure): State {
	const { running, waiting, ...rest } = state;
	if (outcome === "done" || !running) return rest;
	const head = running.run.head;
	const count = waiting?.head === head ? waiting.count + 1 : 1;
	if (provider && count <= MAX_RETRIES) return { ...rest, waiting: { head, count, until: retryAt(provider, count - 1) } };
	return failure(rest, head);
}

export function reviewTask(run: Run, policyDir: string | undefined): string {
	const incremental = run.last
		? `Last reviewed head: ${run.last}. Review only the changes since then (git diff ${run.last} ${run.head}). If that commit is not an ancestor of the head, a force-push happened: review the whole PR.`
		: "Last reviewed head: none. Review the whole PR.";
	return [
		`Review ${label(run)} (${run.url}) as the pr-reviewer.`,
		`Head: ${run.head}`,
		`Base: ${run.base}`,
		incremental,
		`Dry run: ${run.dryRun ? "yes (the post tool writes a local report)" : "no"}`,
		`Policy folder: ${policyDir ?? "none (built-in default rules)"}`,
		"Your working directory is a detached checkout of the head. Do not change it.",
	].join("\n");
}

export const worktreePath = (home: string, run: Pick<Candidate, "owner" | "repo" | "number" | "head">) =>
	join(home, "review-worktrees", `${run.owner}-${run.repo}-${run.number}-${run.head.slice(0, 12)}`.toLowerCase());
export const clonePath = (home: string, run: Pick<Candidate, "owner" | "repo">) => join(home, "review-clones", `${run.owner}-${run.repo}.git`.toLowerCase());
export const reportPath = (home: string, run: Pick<Candidate, "owner" | "repo" | "number" | "head">) =>
	join(home, "review-requests", `${run.owner}-${run.repo}-${run.number}-${run.head}.md`.toLowerCase());

export type Severity = "critical" | "major" | "minor" | "nit";
export type Finding = { path: string; line: number; start?: number; severity: Severity; sure: boolean; title: string; body: string };
export const SCORES = ["completeness", "correctness", "robustness", "simplicity"] as const;
export type Scores = { [K in typeof SCORES[number]]: { score: number; reason: string } };
export const VERDICTS = ["APPROVE", "COMMENT", "REQUEST_CHANGES"] as const;
export type Verdict = typeof VERDICTS[number];
export type Review = { verdict?: Verdict; findings: Finding[]; summary: string; scores?: Scores };

export function verdict(findings: readonly Pick<Finding, "severity" | "sure">[]): Verdict {
	if (findings.every((finding) => finding.severity === "minor" || finding.severity === "nit")) return "APPROVE";
	return findings.some((finding) => finding.sure && (finding.severity === "major" || finding.severity === "critical")) ? "REQUEST_CHANGES" : "COMMENT";
}

const text = (value: unknown, name: string, max = 4000): string => {
	if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
	if (value.length > max) throw new Error(`${name} is too long (limit ${max} characters)`);
	return value.trim();
};
const lineNumber = (value: unknown, name: string): number => {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
	return value;
};

export function parseReview(input: unknown): Review {
	if (typeof input !== "object" || input === null) throw new Error("Expected a structured review");
	const raw: { verdict?: unknown; findings?: unknown; summary?: unknown; scores?: unknown } = input;
	const requested = VERDICTS.find((event) => event === raw.verdict);
	if (raw.verdict !== undefined && requested === undefined) throw new Error(`verdict must be ${VERDICTS.join(", ")}`);
	if (!Array.isArray(raw.findings)) throw new Error("findings must be an array (empty when nothing is kept)");
	if (raw.findings.length > MAX_FINDINGS) throw new Error(`Too many findings (limit ${MAX_FINDINGS}). Keep only the most consequential ones.`);
	const findings = raw.findings.map((item, index): Finding => {
		if (typeof item !== "object" || item === null) throw new Error(`findings[${index}] must be an object`);
		const finding: { path?: unknown; line?: unknown; start_line?: unknown; severity?: unknown; confidence?: unknown; title?: unknown; body?: unknown } = item;
		const severity = (["critical", "major", "minor", "nit"] as const).find((name) => name === finding.severity);
		if (!severity) throw new Error(`findings[${index}].severity must be critical, major, minor, or nit`);
		if (finding.confidence !== "sure" && finding.confidence !== "unsure") throw new Error(`findings[${index}].confidence must be sure or unsure`);
		if (finding.confidence === "unsure" && (severity === "critical" || severity === "major")) throw new Error(`findings[${index}]: an unsure finding can be at most minor. A ${severity} finding must be sure; confirm it from the code, or lower it to minor, or drop it.`);
		const line = lineNumber(finding.line, `findings[${index}].line`);
		const start = finding.start_line === undefined ? undefined : lineNumber(finding.start_line, `findings[${index}].start_line`);
		if (start !== undefined && start >= line) throw new Error(`findings[${index}].start_line must be less than line`);
		return {
			path: text(finding.path, `findings[${index}].path`, 500), line, ...(start === undefined ? {} : { start }), severity, sure: finding.confidence === "sure",
			title: text(finding.title, `findings[${index}].title`, 200), body: text(finding.body, `findings[${index}].body`, 2000),
		};
	});
	if (requested !== undefined && (requested === "REQUEST_CHANGES") !== (verdict(findings) === "REQUEST_CHANGES")) {
		throw new Error("Use REQUEST_CHANGES if and only if there is a sure major or critical finding.");
	}
	let scores: Scores | undefined;
	if (raw.scores !== undefined) {
		const given: { [name: string]: { score?: unknown; reason?: unknown } | undefined } = typeof raw.scores === "object" && raw.scores !== null ? Object.fromEntries(Object.entries(raw.scores)) : {};
		const score = (name: typeof SCORES[number]) => {
			const value = given[name];
			if (typeof value?.score !== "number" || !Number.isInteger(value.score) || value.score < 1 || value.score > 10) throw new Error(`scores.${name}.score must be an integer from 1 to 10`);
			return { score: value.score, reason: text(value.reason, `scores.${name}.reason`, 400) };
		};
		scores = { completeness: score("completeness"), correctness: score("correctness"), robustness: score("robustness"), simplicity: score("simplicity") };
	}
	return { ...(requested === undefined ? {} : { verdict: requested }), findings, summary: text(raw.summary, "summary"), ...(scores === undefined ? {} : { scores }) };
}

// The new-side line numbers that a patch shows. GitHub accepts inline comments only on these.
export function diffLines(patch: string): Set<number> {
	const lines = new Set<number>();
	let right = 0;
	for (const line of patch.split("\n")) {
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			right = Number(hunk[1]);
			continue;
		}
		if (right === 0 || line.startsWith("\\") || line.startsWith("-")) continue;
		lines.add(right++);
	}
	return lines;
}

export const MARKER = (head: string) => `<!-- pr-shepherd-review:${head} -->`;
const FOOTER = "_AI-assisted review_";

export type Comment = { path: string; line: number; side: "RIGHT"; body: string; start_line?: number; start_side?: "RIGHT" };
export type Rendered = { event: Verdict; body: string; comments: Comment[] };

const scoreLines = (scores: Scores) => SCORES.map((name) => `- ${name[0].toUpperCase()}${name.slice(1)}: ${scores[name].score}. ${scores[name].reason.replace(/\s+/g, " ")}`);

export function renderReview(review: Review, head: string, diff: ReadonlyMap<string, ReadonlySet<number>>): Rendered {
	const comments: Comment[] = [];
	const outside: Finding[] = [];
	for (const finding of review.findings) {
		const lines = diff.get(finding.path);
		if (!lines?.has(finding.line)) {
			outside.push(finding);
			continue;
		}
		const ranged = finding.start !== undefined && lines.has(finding.start);
		comments.push({
			path: finding.path, line: finding.line, side: "RIGHT",
			...(ranged ? { start_line: finding.start, start_side: "RIGHT" as const } : {}),
			body: finding.body,
		});
	}
	const aside = outside.length
		? ["", "Couldn't attach these inline:", "", ...outside.map((finding) => `- \`${finding.path}:${finding.line}\` **${finding.title}**: ${finding.body.replace(/\s+/g, " ")}`)].join("\n")
		: "";
	return {
		event: review.verdict ?? verdict(review.findings),
		comments,
		body: `${review.summary}\n${aside}\n\n${FOOTER}\n${MARKER(head)}`.replace(/\n{3,}/g, "\n\n"),
	};
}

export function renderReport(run: Run, rendered: Rendered, sessionID?: string, scores?: Scores): string {
	return [
		`# Review${run.dryRun ? " (dry run, nothing posted)" : ""}: ${label(run)}`,
		"",
		`- PR: ${run.url}`,
		...(sessionID ? [`- OpenCode session: \`${sessionID}\``] : []),
		`- Head: ${run.head}`,
		`- Base: ${run.base}`,
		`- Since: ${run.last ?? "whole PR"}`,
		`- Verdict: ${rendered.event}`,
		"",
		"## Body",
		"",
		rendered.body,
		...(scores ? ["", "## Scorecard", "", ...scoreLines(scores)] : []),
		"",
		`## Inline comments (${rendered.comments.length})`,
		...rendered.comments.flatMap((comment) => ["", `### ${comment.path}:${comment.start_line ? `${comment.start_line}-` : ""}${comment.line}`, "", comment.body]),
		"",
	].join("\n");
}

const READ_VERBS = ["view", "list", "diff", "checks", "status"];

// A mistake guard for review sessions, not a sandbox. It returns the reason to block a command.
export function reviewerWrite(command: string): string | undefined {
	if (/\b(?:curl|wget)\b[^\n]*api\.github\.com/.test(command) && /\s(?:-X|--request|-d|--data\S*|-F|--form|--json)\b/.test(command)) return "GitHub API writes by curl";
	for (const segment of segments(command.replace(/\$\(|[`()]/g, ";"))) {
		let args = words(segment);
		while (["env", "command", "time", "nohup", "sudo"].includes(args[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0] ?? "")) args = args.slice(1);
		const [program, first, second] = args;
		if (["bash", "sh", "zsh"].includes(program) && first === "-c" && second) {
			const inner = reviewerWrite(second);
			if (inner) return inner;
		}
		if (program === "git") {
			const rest = args.slice(1);
			let at = 0;
			while (at < rest.length && rest[at].startsWith("-")) at += ["-C", "-c", "--git-dir", "--work-tree"].includes(rest[at]) ? 2 : 1;
			if (rest[at] === "push") return "git push";
		} else if (program === "opencode" && first === "api" && second !== "get") {
			return "opencode api writes";
		} else if (program === "gh") {
			if (first === "api") {
				const rest = args.slice(2);
				const at = rest.findIndex((arg) => /^(?:-X|--method)/.test(arg));
				const value = at === -1 ? undefined : rest[at].replace(/^(?:-X|--method)=?/, "") || rest[at + 1];
				if (value !== undefined && value.toUpperCase() !== "GET") return "gh api with a write method";
				if (rest.some((arg) => /^--input(?:=|$)/.test(arg))) return "gh api with --input";
				const graphql = rest[0] === "graphql";
				if (graphql && /\bmutation\b/i.test(segment)) return "GraphQL mutations";
				if (!graphql && rest.some((arg) => /^(?:-f|-F|--field|--raw-field)/.test(arg))) return "gh api with fields (they make it a write)";
			} else if (first === "search" || (first === "auth" && second === "status")) {
				continue;
			} else if (!(["pr", "issue", "repo", "run", "release", "workflow", "label", "gist"].includes(first) && READ_VERBS.includes(second))) {
				return `gh ${first ?? ""} ${second ?? ""}`.trim();
			}
		}
	}
	return undefined;
}
