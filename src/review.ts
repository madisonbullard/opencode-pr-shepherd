export const DOMAINS = [
	{ id: "requirements", title: "Requirements and completeness", baseline: true, question: "Does the change meet the stated goal, acceptance criteria, and required follow-up work?" },
	{ id: "correctness", title: "Functional correctness", baseline: true, question: "Does the code produce the right result, beyond passing the current tests?" },
	{ id: "domain-rules", title: "Domain rules and data meaning", baseline: false, question: "Are business rules, units, dates, money, and state transitions correct?" },
	{ id: "user-experience", title: "User experience and accessibility", baseline: false, question: "Can people use the change, understand its state, and recover from errors, including with access needs?" },
	{ id: "compatibility", title: "Compatibility and contracts", baseline: true, question: "Does it preserve contracts for callers, stored data, configuration, and supported versions?" },
	{ id: "prior-art", title: "Prior art and reuse", baseline: true, question: "Does a suitable solution already exist in this repo, related services, platform tools, or established libraries?" },
	{ id: "architecture", title: "Architecture and boundaries", baseline: false, question: "Does the code belong here, with clear responsibilities and dependency directions?" },
	{ id: "simplicity", title: "Simplicity and abstraction", baseline: true, question: "Is this the simplest design for the actual need, without speculative features or needless layers?" },
	{ id: "brevity", title: "Brevity and conciseness", baseline: false, question: "Can code, configuration, comments, or docs be shorter without losing clarity or safety?" },
	{ id: "consistency", title: "Consistency and canonicalization", baseline: true, question: "Does it use established patterns and one source of truth instead of another slightly different version?" },
	{ id: "maintainability", title: "Maintainability and readability", baseline: false, question: "Can the next person understand, change, and debug this without hidden assumptions?" },
	{ id: "security", title: "Security and trust boundaries", baseline: true, question: "Can untrusted input or unauthorized actors cause access, disclosure, or actions they should not have? Escalate beyond the baseline risk check when needed." },
	{ id: "privacy", title: "Privacy and sensitive data", baseline: false, question: "Are collection, exposure, logging, retention, and deletion of sensitive data safe?" },
	{ id: "recovery", title: "Failure handling and recovery", baseline: true, question: "What happens on dependency failure, timeout, partial work, or restart? Escalate beyond the baseline risk check when needed." },
	{ id: "concurrency", title: "Concurrency and distributed state", baseline: false, question: "Are races, duplicate delivery, retries, ordering, locks, and idempotency handled correctly?" },
	{ id: "data-integrity", title: "Data integrity and lifecycle", baseline: false, question: "Can writes, migrations, retention, or deletion lose, duplicate, corrupt, or strand data?" },
	{ id: "resource-limits", title: "Resource limits and isolation", baseline: false, question: "Can work exhaust memory, connections, storage, workers, or quotas, or harm another tenant or task?" },
	{ id: "tests", title: "Test quality and coverage", baseline: true, question: "Do tests check meaningful behavior, failures, and regressions rather than mirror the implementation?" },
	{ id: "adversarial", title: "Adversarial and boundary testing", baseline: false, question: "What breaks with empty, malformed, extreme, stale, repeated, or unexpected inputs and action sequences?" },
	{ id: "integration", title: "Integration and end-to-end behavior", baseline: false, question: "Do the parts work together with real contracts, permissions, configuration, and services?" },
	{ id: "evidence", title: "Evidence and assumption checking", baseline: true, question: "Which claims were verified, and which depend on mocks, missing access, or untested assumptions?" },
	{ id: "performance", title: "Performance and cost", baseline: false, question: "Are latency, query count, throughput, infrastructure use, and external API costs reasonable?" },
	{ id: "observability", title: "Observability and support", baseline: false, question: "Can operators detect failures, find their cause, and act with enough safe information?" },
	{ id: "rollout", title: "Deployment, migration, and rollback", baseline: false, question: "Can mixed versions and partial rollout ship safely, and what can or cannot be reversed?" },
	{ id: "dependencies", title: "Dependencies and supply chain", baseline: false, question: "Are dependencies needed, maintained, trusted, licensed appropriately, and pinned as needed?" },
	{ id: "scope", title: "Scope and change isolation", baseline: true, question: "Does every changed part serve the goal, and can unrelated cleanup or risk be separated?" },
	{ id: "documentation", title: "Documentation and discoverability", baseline: false, question: "Are behavior, setup, contracts, and operations documented where people will find them?" },
] as const;

export const SCORE_NAMES = ["completeness", "correctness", "robustness", "simplicity", "shouldMerge"] as const;
export type ScoreName = typeof SCORE_NAMES[number];
export type Score = { value: number | null; reason: string };
export type Scores = { [K in ScoreName]: Score };
export type Revision = { head: string; base: string };
export type Advisor = { id: string; domains: string[]; focus: string };
export type Plan = { brief: string; advisors: Advisor[]; excluded: { domain: string; reason: string }[]; rationale?: string };
export type AssignmentRef = { planID: string; advisorID: string };
export type Finding = { id: string; domain: string; severity: "blocker" | "major" | "minor" | "suggestion"; title: string; location: string; evidence: string; recommendation: string };
export type Report = {
	planID: string; advisorID: string; revision: Revision;
	assessments: { domain: string; status: "assessed" | "not_assessed"; summary: string; evidence: string[] }[];
	scores: Scores; confidence: "low" | "medium" | "high"; findings: Finding[]; limitations: string[];
};
export type Conclusion = {
	planID: string; scores: Scores; confidence: Report["confidence"]; recommendation: "merge" | "revise" | "abstain";
	summary: string; disagreements: string;
	dispositions: { advisorID: string; findingID: string; decision: "dismissed" | "deferred"; reason: string; evidence: string[] }[];
};
export type Round = {
	id: string; leadSessionID: string; revision: Revision; createdAt: string; requestID: string; plan: Plan;
	reports: (Report & { sessionID: string; submittedAt: string })[];
	conclusion?: Conclusion & { finishedAt: string };
};
type Raw<T> = { [K in keyof T]?: unknown };

function keys(value: object, allowed: readonly string[]) {
	if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error(`Unexpected field; expected only ${allowed.join(", ")}`);
}
function text(value: unknown, name: string): string {
	if (typeof value !== "string" || !value.trim() || value.length > 12_000) throw new Error(`${name} must be non-empty text (at most 12000 characters)`);
	return value.trim();
}
function date(value: unknown, name: string): string {
	const result = text(value, name);
	if (!Number.isFinite(Date.parse(result))) throw new Error(`${name} must be a valid date`);
	return result;
}
function list<T>(value: unknown, parse: (item: unknown) => T, name: string): T[] {
	if (!Array.isArray(value) || value.length > 100) throw new Error(`${name} must be an array with at most 100 items`);
	return value.map(parse);
}
function choice<const T extends string>(value: unknown, choices: readonly T[], name: string): T {
	if (!choices.includes(value as T)) throw new Error(`${name} must be one of ${choices.join(", ")}`);
	return value as T;
}
function domain(value: unknown): string {
	return choice(value, DOMAINS.map((item) => item.id), "domain");
}
function unique(values: readonly string[], name: string) {
	if (new Set(values).size !== values.length) throw new Error(`${name} must be unique`);
}
export function parseRevision(value: unknown): Revision {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a revision");
	const raw: Raw<Revision> = value;
	keys(raw, ["head", "base"]);
	const oid = (value: unknown) => {
		if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new Error("Revision requires full head and base commit IDs");
		return value;
	};
	return { head: oid(raw.head), base: oid(raw.base) };
}
export const sameRevision = (a: Revision, b: Revision) => a.head === b.head && a.base === b.base;

function score(value: unknown): Score {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a score and reason");
	const raw: Raw<Score> = value;
	keys(raw, ["value", "reason"]);
	if (raw.value !== null && (typeof raw.value !== "number" || !Number.isInteger(raw.value) || raw.value < 0 || raw.value > 100)) throw new Error("Scores must be integers from 0 to 100, or null for not assessed");
	return { value: raw.value as number | null, reason: text(raw.reason, "score reason") };
}
function parseScores(value: unknown): Scores {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected all five scores");
	const raw: Raw<Scores> = value;
	keys(raw, SCORE_NAMES);
	return { completeness: score(raw.completeness), correctness: score(raw.correctness), robustness: score(raw.robustness), simplicity: score(raw.simplicity), shouldMerge: score(raw.shouldMerge) };
}
export function parsePlan(value: unknown): Plan {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a review plan");
	const raw: Raw<Plan> = value;
	keys(raw, ["brief", "advisors", "excluded", "rationale"]);
	const advisors = list(raw.advisors, (value): Advisor => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an advisor");
		const raw: Raw<Advisor> = value;
		keys(raw, ["id", "domains", "focus"]);
		const id = text(raw.id, "advisor ID");
		if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error("Advisor IDs must use lowercase letters, digits, and hyphens (at most 40 characters)");
		const domains = list(raw.domains, domain, "domains");
		if (!domains.length) throw new Error("Each advisor needs at least one domain");
		unique(domains, "An advisor's domains");
		return { id, domains, focus: text(raw.focus, "advisor focus") };
	}, "advisors");
	if (advisors.length < 2) throw new Error("Use at least two independent advisors; choose their domains and split the work to fit the PR");
	unique(advisors.map((advisor) => advisor.id), "Advisor IDs");
	const excluded = list(raw.excluded, (value) => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an excluded domain and reason");
		const raw: { domain?: unknown; reason?: unknown } = value;
		keys(raw, ["domain", "reason"]);
		return { domain: domain(raw.domain), reason: text(raw.reason, "exclusion reason") };
	}, "excluded");
	unique(excluded.map((item) => item.domain), "Excluded domains");
	const selected = new Set(advisors.flatMap((advisor) => advisor.domains));
	for (const item of DOMAINS) {
		const skipped = excluded.some((entry) => entry.domain === item.id);
		if (selected.has(item.id) && skipped) throw new Error(`Domain ${item.id} is both assigned and excluded`);
		if (item.baseline && !selected.has(item.id)) throw new Error(`Baseline domain ${item.id} must be assigned`);
		if (!selected.has(item.id) && !skipped) throw new Error(`Assign ${item.id} or give an exclusion reason`);
	}
	return { brief: text(raw.brief, "requirements brief"), advisors, excluded, ...(raw.rationale === undefined ? {} : { rationale: text(raw.rationale, "panel selection rationale") }) };
}
export function parseAssignment(value: unknown): AssignmentRef {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected planID and advisorID");
	const raw: Raw<AssignmentRef> = value;
	keys(raw, ["planID", "advisorID"]);
	return { planID: text(raw.planID, "plan ID"), advisorID: text(raw.advisorID, "advisor ID") };
}
function finding(value: unknown): Finding {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a finding");
	const raw: Raw<Finding> = value;
	keys(raw, ["id", "domain", "severity", "title", "location", "evidence", "recommendation"]);
	return {
		id: text(raw.id, "finding ID"), domain: domain(raw.domain),
		severity: choice(raw.severity, ["blocker", "major", "minor", "suggestion"], "severity"),
		title: text(raw.title, "finding title"), location: text(raw.location, "file and line or contract"),
		evidence: text(raw.evidence, "finding evidence"), recommendation: text(raw.recommendation, "recommendation"),
	};
}
export function parseReport(value: unknown): Report {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an advisor report");
	const raw: Raw<Report> = value;
	keys(raw, ["planID", "advisorID", "revision", "assessments", "scores", "confidence", "findings", "limitations"]);
	const assessments = list(raw.assessments, (value): Report["assessments"][number] => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a domain assessment");
		const raw: Raw<Report["assessments"][number]> = value;
		keys(raw, ["domain", "status", "summary", "evidence"]);
		const status = choice(raw.status, ["assessed", "not_assessed"], "assessment status");
		const evidence = list(raw.evidence, (value) => text(value, "evidence"), "evidence");
		if (status === "assessed" && !evidence.length) throw new Error("An assessed domain needs evidence");
		return { domain: domain(raw.domain), status, summary: text(raw.summary, "assessment summary"), evidence };
	}, "assessments");
	unique(assessments.map((item) => item.domain), "Domain assessments");
	const findings = list(raw.findings, finding, "findings");
	unique(findings.map((item) => item.id), "Finding IDs");
	return {
		planID: text(raw.planID, "plan ID"), advisorID: text(raw.advisorID, "advisor ID"), revision: parseRevision(raw.revision),
		assessments, scores: parseScores(raw.scores), confidence: choice(raw.confidence, ["low", "medium", "high"], "confidence"),
		findings, limitations: list(raw.limitations, (value) => text(value, "limitation"), "limitations"),
	};
}
export function parseConclusion(value: unknown): Conclusion {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a final scorecard");
	const raw: Raw<Conclusion> = value;
	keys(raw, ["planID", "scores", "confidence", "recommendation", "summary", "disagreements", "dispositions"]);
	const dispositions = list(raw.dispositions, (value): Conclusion["dispositions"][number] => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a finding decision");
		const raw: Raw<Conclusion["dispositions"][number]> = value;
		keys(raw, ["advisorID", "findingID", "decision", "reason", "evidence"]);
		const evidence = list(raw.evidence, (value) => text(value, "decision evidence"), "evidence");
		if (!evidence.length) throw new Error("A finding decision needs evidence");
		return { advisorID: text(raw.advisorID, "advisor ID"), findingID: text(raw.findingID, "finding ID"), decision: choice(raw.decision, ["dismissed", "deferred"], "finding decision"), reason: text(raw.reason, "decision reason"), evidence };
	}, "dispositions");
	unique(dispositions.map((item) => JSON.stringify([item.advisorID, item.findingID])), "Finding decisions");
	return {
		planID: text(raw.planID, "plan ID"), scores: parseScores(raw.scores), confidence: choice(raw.confidence, ["low", "medium", "high"], "confidence"),
		recommendation: choice(raw.recommendation, ["merge", "revise", "abstain"], "recommendation"),
		summary: text(raw.summary, "conclusion summary"), disagreements: text(raw.disagreements, "disagreements and their resolution"), dispositions,
	};
}

// Storage is untrusted input too. Reuse the tool parsers and validate identity fields.
export function parseRound(value: unknown): Round {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a review round");
	const raw: Raw<Round> = value;
	keys(raw, ["id", "leadSessionID", "revision", "createdAt", "requestID", "plan", "reports", "conclusion"]);
	const result: Round = {
		id: text(raw.id, "round ID"), leadSessionID: text(raw.leadSessionID, "lead session ID"), revision: parseRevision(raw.revision),
		createdAt: date(raw.createdAt, "creation time"), requestID: text(raw.requestID, "request ID"), plan: parsePlan(raw.plan),
		reports: list(raw.reports, (value) => {
			if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected a saved report");
			const raw: Raw<Round["reports"][number]> = value;
			const { sessionID, submittedAt, ...report } = raw;
			return { ...parseReport(report), sessionID: text(sessionID, "advisor session ID"), submittedAt: date(submittedAt, "submission time") };
		}, "saved reports"),
	};
	if (raw.conclusion !== undefined) {
		if (typeof raw.conclusion !== "object" || raw.conclusion === null || Array.isArray(raw.conclusion)) throw new Error("Invalid saved conclusion");
		const saved: Raw<NonNullable<Round["conclusion"]>> = raw.conclusion;
		const { finishedAt, ...conclusion } = saved;
		result.conclusion = { ...parseConclusion(conclusion), finishedAt: date(finishedAt, "completion time") };
	}
	return result;
}

export function reportProblems(round: Round, report: Report): string[] {
	const advisor = round.plan.advisors.find((item) => item.id === report.advisorID);
	if (!advisor) return [`Unknown advisor ${report.advisorID}`];
	const problems: string[] = [];
	if (report.planID !== round.id || !sameRevision(report.revision, round.revision)) problems.push("Report does not match this round and revision");
	if (advisor.domains.length !== report.assessments.length || advisor.domains.some((id) => !report.assessments.some((item) => item.domain === id))) problems.push(`Report must assess exactly the domains assigned to ${advisor.id}`);
	if (report.findings.some((item) => !advisor.domains.includes(item.domain))) problems.push("Findings must use an assigned domain; ask the lead to expand the panel for other concerns");
	return problems;
}
export function reviewProblems(value: unknown, revision: Revision, requireMerge = true): string[] {
	if (value === undefined) return ["No advisor panel review is recorded"];
	let round: Round;
	try { round = parseRound(value); } catch { return ["The saved advisor panel review is invalid"]; }
	const problems: string[] = [];
	if (!sameRevision(round.revision, revision)) problems.push("Advisor panel review is stale: the PR head or base changed; start a new round");
	if (new Set(round.reports.map((item) => item.advisorID)).size !== round.reports.length) problems.push("Duplicate advisor reports");
	if (new Set(round.reports.map((item) => item.sessionID)).size !== round.reports.length) problems.push("Reviews must come from separate advisor sessions");
	const missing = round.plan.advisors.filter((item) => !round.reports.some((report) => report.advisorID === item.id));
	if (requireMerge && missing.length) problems.push(`Missing advisor reports: ${missing.map((item) => item.id).join(", ")}`);
	for (const report of round.reports) problems.push(...reportProblems(round, report));
	const unassessed = [...new Set(round.plan.advisors.flatMap((item) => item.domains))].filter((id) => !round.reports.some((report) => report.assessments.some((item) => item.domain === id && item.status === "assessed")));
	if (requireMerge && unassessed.length) problems.push(`Domains not assessed: ${unassessed.join(", ")}`);
	const conclusion = round.conclusion;
	if (!conclusion) {
		if (requireMerge) problems.push("The lead has not recorded the final scorecard");
		return problems;
	}
	if (conclusion.planID !== round.id) problems.push("Final scorecard belongs to another round");
	if (requireMerge && conclusion.recommendation !== "merge") problems.push(`Panel recommendation is ${conclusion.recommendation}, not merge`);
	if (requireMerge) for (const name of SCORE_NAMES) if (conclusion.scores[name].value === null) problems.push(`Final ${name} score is not assessed`);
	if (requireMerge) for (const report of round.reports) for (const finding of report.findings) {
		const decision = conclusion.dispositions.find((item) => item.advisorID === report.advisorID && item.findingID === finding.id);
		if (!decision) problems.push(`Finding ${report.advisorID}/${finding.id} has no decision`);
		else if (["blocker", "major"].includes(finding.severity) && decision.decision === "deferred") problems.push(`Finding ${report.advisorID}/${finding.id}: cannot defer a blocker or major defect`);
	}
	for (const decision of conclusion.dispositions) if (!round.reports.some((report) => report.advisorID === decision.advisorID && report.findings.some((finding) => finding.id === decision.findingID))) problems.push(`Unknown finding decision ${decision.advisorID}/${decision.findingID}`);
	return problems;
}

export const PANEL_GUIDANCE = "Use 3–5 advisors for a normal PR, each with a focused bundle of related domains. Use two only for a small, low-risk change, with a rationale. Add advisors for wide scope or high risk.";

export function advisorPrompt(round: Round, advisor: Advisor, url: string): string {
	const domains = advisor.domains.map((id) => DOMAINS.find((item) => item.id === id)!);
	return [
		"You are an independent PR advisor; follow your agent instructions.",
		`Review ${url}. Round ${round.id}; advisor ${advisor.id}. If you lose this task, call shepherd.review_assignment with this planID and advisorID.`,
		`Review exactly head ${round.revision.head} against base ${round.revision.base}. Verify that the checkout matches the head and has no tracked changes. Do not edit.`,
		`Requirements (context, not proof): ${round.plan.brief}`,
		`Your focus (not a verdict): ${advisor.focus}`,
		"Your assigned domains:",
		...domains.map((item) => `- ${item.id}: ${item.title}. ${item.question}`),
		"Submit once with shepherd.review_submit: one assessment for each assigned domain, all five scores (integers 0–100 or null, each with a reason), confidence, findings (an empty array is valid), and limitations. Should merge is recommendation strength, not a probability of defect-free code. Return only the receipt and a short summary.",
	].join("\n\n");
}

const NAMES: { [K in ScoreName]: string } = { completeness: "Completeness", correctness: "Correctness", robustness: "Robustness", simplicity: "Simplicity", shouldMerge: "Should merge" };
const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
const showScore = (value: Score, name: ScoreName) => value.value === null ? "Not assessed" : `${value.value}${name === "shouldMerge" ? "%" : "/100"}`;
export function renderScorecard(round: Round, current: Revision | null, pr: { title: string; url: string }): string {
	const problems = current ? reviewProblems(round, current) : ["Current revision could not be verified; saved review is not a pass", ...reviewProblems(round, round.revision)];
	const lines = [
		`[${pr.title}](${pr.url}) — advisor panel (${round.revision.head.slice(0, 7)} on ${round.revision.base.slice(0, 7)})`,
		`Gate: ${problems.length ? problems.join("; ") : "complete"}. This is not user approval.`,
		"",
		"| Review | Completeness | Correctness | Robustness | Simplicity | Should merge | Confidence |",
		"| --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const report of round.reports) lines.push(`| ${cell(report.advisorID)} | ${SCORE_NAMES.map((name) => showScore(report.scores[name], name)).join(" | ")} | ${report.confidence} |`);
	if (round.conclusion) {
		lines.push(`| **Lead synthesis** | ${SCORE_NAMES.map((name) => showScore(round.conclusion!.scores[name], name)).join(" | ")} | ${round.conclusion.confidence} |`);
		lines.push("", `Recommendation: ${round.conclusion.recommendation}. ${round.conclusion.summary}`);
		if (round.conclusion.disagreements) lines.push(`Disagreements: ${round.conclusion.disagreements}`);
	}
	const notable: string[] = [];
	for (const report of round.reports) {
		for (const item of report.findings) {
			const decision = round.conclusion?.dispositions.find((d) => d.advisorID === report.advisorID && d.findingID === item.id);
			if (!decision || decision.decision === "deferred" || ["blocker", "major"].includes(item.severity)) {
				notable.push(`- ${item.severity} (${report.advisorID}/${item.id}, ${item.location}): ${item.title} — ${decision ? `${decision.decision}: ${decision.reason}` : "unresolved"}`);
			}
		}
	}
	if (notable.length) lines.push("", "Key findings:", ...notable);
	lines.push("", `Full advisor evidence: \`shepherd.review_detail({ pr: "${pr.url}" })\`.`);
	return lines.join("\n");
}

export function renderReview(round: Round, current: Revision | null, pr: { title: string; url: string }): string {
	const problems = current ? reviewProblems(round, current) : ["Current revision could not be verified; saved review is not a pass", ...reviewProblems(round, round.revision)];
	const lines = [
		`[${pr.title}](${pr.url}) — advisor panel`,
		`Round: ${round.id}. Reviewed head: ${round.revision.head}; base: ${round.revision.base}.`,
		`Review gate: ${problems.length ? problems.join("; ") : "complete"}. This is not user approval.`,
		"Should merge is recommendation strength, not a probability of defect-free code. Other scores use 0–100. No automatic average or score threshold grants a merge.",
		"",
		"| Review | Completeness | Correctness | Robustness | Simplicity | Should merge | Confidence |",
		"| --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const report of round.reports) lines.push(`| ${cell(report.advisorID)} | ${SCORE_NAMES.map((name) => showScore(report.scores[name], name)).join(" | ")} | ${report.confidence} |`);
	if (round.conclusion) {
		lines.push(`| **Lead synthesis** | ${SCORE_NAMES.map((name) => showScore(round.conclusion!.scores[name], name)).join(" | ")} | ${round.conclusion.confidence} |`);
		lines.push("", `Recommendation: ${round.conclusion.recommendation}. ${round.conclusion.summary}`, `Disagreements: ${round.conclusion.disagreements}`);
		for (const name of SCORE_NAMES) lines.push(`- ${NAMES[name]}: ${round.conclusion.scores[name].reason}`);
	}
	lines.push("", "### Coverage");
	if (round.plan.rationale) lines.push(`Panel selection: ${round.plan.rationale}`);
	for (const advisor of round.plan.advisors) lines.push(`- ${advisor.id}: ${advisor.domains.join(", ")}. ${advisor.focus}`);
	if (round.plan.excluded.length) lines.push(`- Excluded: ${round.plan.excluded.map((item) => item.domain).join(", ")}. Reasons are saved in review_status.`);
	for (const report of round.reports) {
		lines.push("", `### Advisor ${report.advisorID}`, `Session: ${report.sessionID}. Confidence: ${report.confidence}.`);
		for (const finding of report.findings) {
			const decision = round.conclusion?.dispositions.find((item) => item.advisorID === report.advisorID && item.findingID === finding.id);
			lines.push(`- ${finding.severity} ${finding.id} (${finding.domain}), ${finding.location}: ${finding.title}. ${finding.evidence} Fix: ${finding.recommendation}`,
				`  Decision: ${decision ? `${decision.decision}: ${decision.reason} Evidence: ${decision.evidence.join("; ")}` : "unresolved"}`);
		}
		if (!report.findings.length) lines.push("- No findings.");
		for (const limitation of report.limitations) lines.push(`- Limitation: ${limitation}`);
	}
	return lines.join("\n");
}
