import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { exec } from "./command";
import { key, type Tracked } from "./core";
import { serial } from "./lock";
import { routing } from "./routing";
import {
	advisorPrompt, DOMAINS, PANEL_GUIDANCE, parseAssignment, parseConclusion, parsePlan, parseReport, parseRevision, parseRound,
	renderReview, renderScorecard, reportProblems, reviewProblems, sameRevision, SCORE_NAMES, type Revision, type Round,
} from "./review";

const string = { type: "string", minLength: 1, maxLength: 12_000 } as const;
const domain = { type: "string", enum: DOMAINS.map((item) => item.id) } as const;
const strings = { type: "array", items: string, maxItems: 100 } as const;
const confidence = { type: "string", enum: ["low", "medium", "high"] } as const;
const revisionSchema = {
	type: "object", properties: { head: string, base: string }, required: ["head", "base"], additionalProperties: false,
} as const;
const score = {
	type: "object", properties: { value: { anyOf: [{ type: "integer", minimum: 0, maximum: 100 }, { type: "null" }] }, reason: string },
	required: ["value", "reason"], additionalProperties: false,
} as const;
const scores = {
	type: "object", properties: Object.fromEntries(SCORE_NAMES.map((name) => [name, score])),
	required: SCORE_NAMES, additionalProperties: false,
} as const;
const empty = { type: "object", properties: {}, additionalProperties: false } as const;
const planSchema = {
	type: "object", properties: {
		brief: { ...string, description: "Neutral requirements and acceptance criteria, not a verdict, preferred design, or desired score" },
		rationale: { ...string, description: "Why this panel fits the PR, for exceptions to the normal size" },
		advisors: { type: "array", description: PANEL_GUIDANCE, minItems: 2, maxItems: 100, items: {
			type: "object", properties: { id: string, domains: { type: "array", items: domain, minItems: 1, maxItems: 27 }, focus: string },
			required: ["id", "domains", "focus"], additionalProperties: false,
		} },
		excluded: { type: "array", maxItems: 27, items: {
			type: "object", properties: { domain, reason: string }, required: ["domain", "reason"], additionalProperties: false,
		} },
	}, required: ["brief", "advisors", "excluded"], additionalProperties: false,
} as const;
const assignmentSchema = {
	type: "object", properties: { planID: string, advisorID: string }, required: ["planID", "advisorID"], additionalProperties: false,
} as const;
const reportSchema = {
	type: "object", properties: {
		planID: string, advisorID: string, revision: revisionSchema,
		assessments: { type: "array", maxItems: 27, items: {
			type: "object", properties: { domain, status: { type: "string", enum: ["assessed", "not_assessed"] }, summary: string, evidence: strings },
			required: ["domain", "status", "summary", "evidence"], additionalProperties: false,
		} },
		scores, confidence,
		findings: { type: "array", maxItems: 100, items: {
			type: "object", properties: {
				id: string, domain, severity: { type: "string", enum: ["blocker", "major", "minor", "suggestion"] },
				title: string, location: string, evidence: string, recommendation: string,
			}, required: ["id", "domain", "severity", "title", "location", "evidence", "recommendation"], additionalProperties: false,
		} },
		limitations: strings,
	}, required: ["planID", "advisorID", "revision", "assessments", "scores", "confidence", "findings", "limitations"], additionalProperties: false,
} as const;
const conclusionSchema = {
	type: "object", properties: {
		planID: string, scores, confidence, recommendation: { type: "string", enum: ["merge", "revise", "abstain"] },
		summary: string, disagreements: string,
		dispositions: { type: "array", maxItems: 100, items: {
			type: "object", properties: {
				advisorID: string, findingID: string, decision: { type: "string", enum: ["dismissed", "deferred"] }, reason: string, evidence: strings,
			}, required: ["advisorID", "findingID", "decision", "reason", "evidence"], additionalProperties: false,
		} },
	}, required: ["planID", "scores", "confidence", "recommendation", "summary", "disagreements", "dispositions"], additionalProperties: false,
} as const;

async function run(command: string, args: readonly string[], cwd: string, signal: AbortSignal) {
	const result = await exec(command, args, cwd, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
	if (result.code !== 0) throw new Error(result.stderr.trim() || `${command} exited with code ${result.code}`);
	return result.stdout.trim();
}
export async function currentRevision(entry: Tracked, cwd: string, signal: AbortSignal): Promise<Revision> {
	const raw: { state?: unknown; headRefOid?: unknown; baseRefOid?: unknown } = JSON.parse(
		await run("gh", ["pr", "view", entry.pr.url, "--json", "state,headRefOid,baseRefOid"], cwd, signal),
	);
	if (raw.state !== "OPEN") throw new Error("Advisor panel reviews require an open PR");
	return parseRevision({ head: raw.headRefOid, base: raw.baseRefOid });
}
async function cleanCheckout(revision: Revision, cwd: string, signal: AbortSignal) {
	const head = await run("git", ["rev-parse", "HEAD"], cwd, signal);
	if (head !== revision.head) throw new Error("Advisor checkout does not match the reviewed PR head");
	if (await run("git", ["status", "--porcelain", "--untracked-files=no"], cwd, signal)) throw new Error("Tracked changes are present; review a clean checkout of the PR head");
	// A missing base prevents an advisor from reviewing the pinned diff locally.
	await run("git", ["cat-file", "-e", `${revision.base}^{commit}`], cwd, signal);
}
type IO = {
	revision(entry: Tracked, cwd: string, signal: AbortSignal): Promise<Revision>;
	checkout(revision: Revision, cwd: string, signal: AbortSignal): Promise<void>;
};
const activeKey = (entry: Tracked) => `review/${key(entry.pr)}`;
const roundKey = (entry: Tracked, id: string) => `review-round/${key(entry.pr)}/${id}`;
const lockKey = (entry: Tracked) => `pr-shepherd:review:${key(entry.pr)}`;
type ReviewerSession = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type RecoverySession = Pick<ReviewerSession, "id" | "parentID" | "agent" | "time">;
async function childrenOf(sessionID: string, cwd: string, signal: AbortSignal): Promise<RecoverySession[]> {
	// The installed plugin SDK has no session.list; use the authenticated API.
	const children: RecoverySession[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	do {
		const query = new URLSearchParams({ parentID: sessionID, limit: "100", ...(cursor ? { cursor } : {}) });
		const page: { data?: RecoverySession[]; cursor?: { next?: string | null } } = JSON.parse(await run("opencode", ["api", "get", `/api/session?${query}`], cwd, signal));
		if (!Array.isArray(page.data) || !page.cursor) throw new Error("OpenCode returned no child session page");
		if (page.data.some((child) => !child || typeof child.id !== "string" || typeof child.agent !== "string" || !child.time || !Number.isFinite(child.time.created) || !Number.isFinite(child.time.updated))) throw new Error("OpenCode returned invalid child session activity");
		children.push(...page.data);
		cursor = page.cursor.next ?? undefined;
		if (cursor !== undefined && (typeof cursor !== "string" || seen.has(cursor))) throw new Error("OpenCode returned an invalid child session cursor");
		if (cursor) seen.add(cursor);
	} while (cursor);
	return children;
}
type Assignment = { id: string; agent: "pr-advisor"; domains: string[]; focus: string; prompt: string };
type ReviewStatus = {
	version: 1; planID: string | null; revision: Revision | null; currentRevision: Revision | null;
	freshness: "not_checked" | "current" | "stale" | "unknown"; ready: boolean; problems: string[];
	round: Round | null; missingAssignments: Assignment[]; brief: string; recovery: Pick<Recovery, "paused" | "reason"> | null;
};
type Recovery = {
	planID: string; paused: boolean; reason: string; updatedAt: number; requestID?: string;
	notice?: { stage: string; id: string; text: string; sent: boolean; sentAt?: number; escalated?: boolean };
};
const recoveryKey = (entry: Tracked) => `review-recovery/${key(entry.pr)}`;
function parseRecovery(value: unknown): Recovery | undefined {
	if (value === undefined) return;
	if (typeof value !== "object" || value === null) throw new Error("Invalid review recovery state");
	const raw: Partial<Recovery> = value;
	if (typeof raw.planID !== "string" || typeof raw.paused !== "boolean" || typeof raw.reason !== "string" ||
		typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) ||
		(raw.requestID !== undefined && typeof raw.requestID !== "string") ||
		(raw.notice !== undefined && (typeof raw.notice !== "object" || raw.notice === null || typeof raw.notice.stage !== "string" || typeof raw.notice.id !== "string" || typeof raw.notice.text !== "string" || typeof raw.notice.sent !== "boolean" || (raw.notice.sentAt !== undefined && (typeof raw.notice.sentAt !== "number" || !Number.isFinite(raw.notice.sentAt))) || (raw.notice.escalated !== undefined && typeof raw.notice.escalated !== "boolean")))) throw new Error("Invalid review recovery state");
	return { planID: raw.planID, paused: raw.paused, reason: raw.reason, updatedAt: raw.updatedAt, ...(raw.requestID ? { requestID: raw.requestID } : {}), ...(raw.notice ? { notice: raw.notice } : {}) };
}

type Planning = {
	enabled(entry: Tracked): Promise<boolean>;
	assertPlanner(sessionID: string): Promise<Tracked>;
};
export async function reviews(ctx: Plugin.Context, ownedFor: (sessionID: string) => Promise<Tracked | undefined>, io: IO = { revision: currentRevision, checkout: cleanCheckout }, planning?: Planning) {
	async function load(entry: Tracked): Promise<Round | undefined> {
		const id = await ctx.storage.get(activeKey(entry));
		if (id === undefined) return undefined;
		if (typeof id !== "string") throw new Error("Invalid saved review pointer");
		const round = parseRound(await ctx.storage.get(roundKey(entry, id)));
		if (round.id !== id) throw new Error("Invalid saved review round ID");
		if (round.leadSessionID !== entry.sessionID) throw new Error("The saved review belongs to another lead; start a new round");
		return round;
	}
	async function actor(sessionID: string, advisor = false, decision = false) {
		const [entry, session] = await Promise.all([ownedFor(sessionID), ctx.session.get({ sessionID })]);
		if (!entry) throw new Error("This session owns no PR");
		const planned = planning && await planning.enabled(entry);
		if (!advisor && planning && planned && (decision || session.agent === "pr-planner")) {
			await planning.assertPlanner(sessionID);
		} else if (advisor ? session.parentID !== entry.sessionID || session.agent !== "pr-advisor" : session.id !== entry.sessionID || session.agent !== "pr-lead") {
			throw new Error(advisor ? "Only a direct pr-advisor child of this PR lead can read its assignment or submit a report" : "Only this PR's lead can plan, read, or finish its panel review. Advisors recover their own prompt with shepherd.review_assignment, not review_status.");
		}
		const workspace = session.agent === "pr-planner" ? await ctx.session.get({ sessionID: entry.sessionID }) : session;
		return { entry, session, cwd: workspace.location.directory };
	}
	async function fresh(entry: Tracked, cwd: string, signal: AbortSignal, planID?: string) {
		const round = await load(entry);
		if (!round || (planID && round.id !== planID)) throw new Error("This is not the active round; use the current panel plan");
		const revision = await io.revision(entry, cwd, signal);
		if (!sameRevision(round.revision, revision)) throw new Error("Advisor panel review is stale: the PR head or base changed; start a new round");
		return round;
	}
	async function assigned(round: Round, session: ReviewerSession, advisorID: string) {
		if (session.fork || !Number.isFinite(session.time?.created) || session.time.created < Date.parse(round.createdAt)) throw new Error("Use a fresh, non-forked pr-advisor session created after this round");
		const advisor = round.plan.advisors.find((item) => item.id === advisorID);
		if (!advisor) throw new Error(`Unknown advisor ${advisorID}`);
		const binding = await ctx.storage.get(`review-advisor/${session.id}`);
		if (binding !== undefined && binding !== round.id) throw new Error("Use a fresh advisor session for each round");
		const saved = await ctx.storage.get(`review-assignment/${session.id}`);
		if (saved !== undefined) {
			const assignment = parseAssignment(saved);
			if (assignment.planID !== round.id) throw new Error("Use a fresh advisor session for each round");
			if (assignment.advisorID !== advisorID) throw new Error("Each session can fill only one advisor assignment");
		}
		if (round.reports.some((report) => report.sessionID === session.id && report.advisorID !== advisorID)) throw new Error("Each session can fill only one advisor assignment");
		return advisor;
	}
	async function bind(round: Round, sessionID: string, advisorID: string) {
		// Keep the original string binding compatible with in-flight tool snapshots.
		await ctx.storage.set(`review-advisor/${sessionID}`, round.id);
		await ctx.storage.set(`review-assignment/${sessionID}`, { planID: round.id, advisorID });
	}
	const assignments = (round: Round, url: string): Assignment[] => round.plan.advisors.map((advisor) => ({
		...advisor, agent: "pr-advisor", prompt: advisorPrompt(round, advisor, url),
	}));
	const output = (round: Round, url: string) => JSON.stringify({
		version: 1, planID: round.id, revision: round.revision,
		advisors: assignments(round, url),
	});

	await ctx.tool.transform((editor) => {
		editor.add({
			name: "review_domains", description: "List the advisor domain catalog, baseline domains, and score meanings.",
			input: empty, options: { namespace: "shepherd", codemode: true },
			async execute() {
				return { content: JSON.stringify({
					domains: DOMAINS,
					panelGuidance: PANEL_GUIDANCE,
					scores: { completeness: "Requirements met", correctness: "Right behavior", robustness: "Safe failures and boundaries", simplicity: "Least needed complexity", shouldMerge: "Recommendation strength as a percentage, not a probability of defect-free code" },
					rules: "Scores are integers 0–100, or null when an advisor cannot assess one. Each needs a reason. Assign all baseline domains; assign or exclude with a reason every other domain.",
				}) };
			},
		});
		editor.add({
			name: "review_plan", description: "Planner only in planned mode: save a head/base-pinned panel. Returns exact advisor prompts as JSON. A new call starts a round; retrying the same call returns the same round.",
			input: planSchema, options: { namespace: "shepherd", codemode: true },
			async execute(input, context) {
				const { entry, cwd } = await actor(context.sessionID, false, true);
				const plan = parsePlan(input);
				return serial(lockKey(entry), async () => {
					const requestID = `${context.messageID}/${context.id}`;
					const id = createHash("sha256").update(JSON.stringify([key(entry.pr), entry.sessionID, requestID])).digest("hex");
					const revision = await io.revision(entry, cwd, context.signal);
					const saved = await ctx.storage.get(roundKey(entry, id));
					if (saved !== undefined) {
						const previous = parseRound(saved);
						if (await ctx.storage.get(activeKey(entry)) !== id) throw new Error("That tool call's round is no longer active; make a new review_plan call");
						if (!sameRevision(previous.revision, revision) || JSON.stringify(previous.plan) !== JSON.stringify(plan)) throw new Error("This tool call already created another plan or revision; make a new review_plan call");
						return { content: output(previous, entry.pr.url) };
					}
					const round: Round = { id, leadSessionID: entry.sessionID, revision, plan, requestID, createdAt: new Date().toISOString(), reports: [] };
					// Save the round before publishing its pointer. A failed second write leaves
					// an unused history record, never a pointer to a partial round.
					await ctx.storage.set(roundKey(entry, round.id), round);
					const previous = parseRecovery(await ctx.storage.get(recoveryKey(entry)));
					await ctx.storage.set(recoveryKey(entry), {
						planID: id, paused: previous?.paused ?? false, reason: previous?.paused ? previous.reason : "Review is active", updatedAt: Date.now(), requestID,
					});
					await ctx.storage.set(activeKey(entry), round.id);
					return { content: output(round, entry.pr.url) };
				});
			},
		});
		editor.add({
			name: "review_recovery", description: "Lead only: hold or enable stalled-panel reminders. Give the reason. Enabling is not permission to resume paused work or change a PR.",
			input: { type: "object", properties: { paused: { type: "boolean" }, reason: string }, required: ["paused", "reason"], additionalProperties: false },
			options: { namespace: "shepherd", codemode: true },
			async execute(input, context) {
				const { entry } = await actor(context.sessionID);
				if (typeof input !== "object" || input === null || !("paused" in input) || typeof input.paused !== "boolean") throw new Error("Expected paused and a reason");
				const raw: { paused?: unknown; reason?: unknown } = input;
				if (Object.keys(raw).some((key) => !["paused", "reason"].includes(key)) || typeof raw.reason !== "string" || !raw.reason.trim() || raw.reason.length > 12_000) throw new Error("Expected only paused and a non-empty reason");
				const paused = input.paused;
				const reason = raw.reason.trim();
				return serial(lockKey(entry), async () => {
					const round = await load(entry);
					if (!round) throw new Error("No advisor panel is recorded");
					const requestID = `${context.messageID}/${context.id}`;
					const previous = parseRecovery(await ctx.storage.get(recoveryKey(entry)));
					if (previous?.planID === round.id && previous.requestID === requestID && previous.paused === paused && previous.reason === reason) {
						return { content: JSON.stringify({ paused, reason }) };
					}
					const state: Recovery = { planID: round.id, paused, reason, updatedAt: Date.now(), requestID };
					await ctx.storage.set(recoveryKey(entry), state);
					return { content: JSON.stringify({ paused: state.paused, reason: state.reason }) };
				});
			},
		});
		editor.add({
			name: "review_assignment", description: "Advisor only: recover your own task as JSON with the planID and advisorID from your launch message.",
			input: assignmentSchema, options: { namespace: "shepherd", codemode: true },
			async execute(input, context) {
				const { entry, session } = await actor(context.sessionID, true);
				const ref = parseAssignment(input);
				return serial(lockKey(entry), async () => {
					const round = await load(entry);
					if (!round || round.id !== ref.planID) throw new Error("This is not the active round; ask your parent lead for the current assignment");
					const advisor = await assigned(round, session, ref.advisorID);
					if (round.conclusion && !round.reports.some((report) => report.sessionID === session.id)) throw new Error("This round is finished; ask your parent lead for a new round");
					if (round.reports.some((report) => report.advisorID === advisor.id && report.sessionID !== session.id)) throw new Error("This assignment already has a report from another advisor");
					await bind(round, session.id, advisor.id);
					return { content: JSON.stringify({
						version: 1, planID: round.id, revision: round.revision, freshness: "not_checked",
						advisor, prompt: advisorPrompt(round, advisor, entry.pr.url),
					}) };
				});
			},
		});
		editor.add({
			name: "review_submit", description: "Advisor only: save your immutable report from a clean pinned checkout, even offline. Saving does not verify GitHub freshness or pass a gate.",
			input: reportSchema, options: { namespace: "shepherd", codemode: true },
			async execute(input, context) {
				const { entry, session, cwd } = await actor(context.sessionID, true);
				const report = parseReport(input);
				return serial(lockKey(entry), async () => {
					const round = await load(entry);
					if (!round || round.id !== report.planID) throw new Error("This is not the active round; use the current panel plan");
					await assigned(round, session, report.advisorID);
					const problems = reportProblems(round, report);
					if (problems.length) throw new Error(problems.join("; "));
					const previous = round.reports.find((item) => item.advisorID === report.advisorID);
					if (previous) {
						const { sessionID, submittedAt, ...saved } = previous;
						if (sessionID !== context.sessionID || JSON.stringify(saved) !== JSON.stringify(report)) throw new Error("Advisor reports are immutable; start a new round to replace a report");
					} else {
						if (round.conclusion) throw new Error("This round is finished; start a new round");
						if (round.reports.some((item) => item.sessionID === context.sessionID)) throw new Error("Each session can fill only one advisor assignment");
						await io.checkout(round.revision, cwd, context.signal);
						context.signal.throwIfAborted();
						// Bind before saving the report. A lost storage reply can retry this
						// round, but cannot reuse the advisor in a later round.
						await bind(round, context.sessionID, report.advisorID);
						round.reports.push({ ...report, sessionID: context.sessionID, submittedAt: new Date().toISOString() });
						await ctx.storage.set(roundKey(entry, round.id), round);
					}
					return { content: `Report accepted for advisor ${report.advisorID}, round ${round.id}, head ${round.revision.head}, base ${round.revision.base}; GitHub freshness not checked. Return this receipt to your parent.` };
				});
			},
		});
		editor.add({
			name: "review_status", description: "Lead/planner: JSON with round, revision, currentRevision, freshness, ready, problems, missingAssignments (exact prompts), and brief (Markdown). Unknown freshness is not a pass.",
			input: empty, options: { namespace: "shepherd", codemode: true },
			async execute(_input, context) {
				const { entry, cwd } = await actor(context.sessionID);
				return serial(lockKey(entry), async () => {
					let round: Round | undefined;
					let recovery: Recovery | undefined;
					let current: Revision | null = null;
					let failure: string | undefined;
					try {
						round = await load(entry);
						recovery = parseRecovery(await ctx.storage.get(recoveryKey(entry)));
						if (round) current = await io.revision(entry, cwd, context.signal);
					} catch (error) {
						if (context.signal.aborted) throw error;
						failure = `Could not verify advisor panel: ${error instanceof Error ? error.message : String(error)}`;
					}
					const problems = failure
						? [failure, ...(round ? reviewProblems(round, round.revision) : [])]
						: reviewProblems(round, current ?? { head: "", base: "" });
					const reported = new Set(round?.reports.map((report) => report.advisorID));
					const status: ReviewStatus = {
						version: 1, planID: round?.id ?? null, revision: round?.revision ?? null, currentRevision: current,
						freshness: failure ? "unknown" : !round ? "not_checked" : current && sameRevision(round.revision, current) ? "current" : "stale",
						ready: current !== null && problems.length === 0, problems, round: round ?? null,
						missingAssignments: round && !round.conclusion ? assignments(round, entry.pr.url).filter((advisor) => !reported.has(advisor.id)) : [],
						brief: round ? renderReview(round, current, entry.pr) : failure ?? "No advisor panel review is recorded. Use review_domains and review_plan.",
						recovery: recovery && recovery.planID === round?.id ? { paused: recovery.paused, reason: recovery.reason } : null,
					};
					return { content: JSON.stringify(status) };
				});
			},
		});
		editor.add({
			name: "review_finish", description: "Planner only in planned mode: record five final scores, reasons, confidence, recommendation, dissent, and finding decisions. Returns the compact parent scorecard.",
			input: conclusionSchema, options: { namespace: "shepherd", codemode: true },
			async execute(input, context) {
				const { entry, cwd } = await actor(context.sessionID, false, true);
				const conclusion = parseConclusion(input);
				return serial(lockKey(entry), async () => {
					const round = await fresh(entry, cwd, context.signal, conclusion.planID);
					await io.checkout(round.revision, cwd, context.signal);
					const candidate = { ...round, conclusion: { ...conclusion, finishedAt: new Date().toISOString() } };
					// A revise/abstain outcome is useful evidence too, but still cannot pass a gate.
					const problems = reviewProblems(candidate, round.revision, conclusion.recommendation === "merge");
					if (problems.length) throw new Error(problems.join("; "));
					await ctx.storage.set(roundKey(entry, round.id), candidate);
					return { content: `${renderScorecard(candidate, round.revision, entry.pr)}` };
				});
			},
		});
	});
	return {
		async detail(entry: Tracked, cwd: string, signal: AbortSignal): Promise<string> {
			return serial(lockKey(entry), async () => {
				const round = await load(entry);
				if (!round) return "No advisor panel review is recorded for this PR.";
				let current: Revision | null = null;
				try {
					current = await io.revision(entry, cwd, signal);
				} catch (error) {
					if (signal.aborted) throw error;
				}
				return renderReview(round, current, entry.pr);
			});
		},
		async recover(entry: Tracked, revision: Revision, active: () => Promise<{ [id: string]: unknown }>, signal: AbortSignal, onStall?: (entry: Tracked, message: string) => Promise<void>) {
			await serial(lockKey(entry), async () => {
				const state = parseRecovery(await ctx.storage.get(recoveryKey(entry)));
				if (!state || state.paused) return; // Legacy and held rounds stay quiet.
				const round = await load(entry);
				if (!round || round.id !== state.planID || round.conclusion || !sameRevision(round.revision, revision)) return;
				const started = Date.parse(round.createdAt);
				const lead = await ctx.session.get({ sessionID: entry.sessionID });
				if (lead.agent !== "pr-lead" || lead.outcome === "interrupted" || !statSync(lead.location.directory, { throwIfNoEntry: false })?.isDirectory()) return;
				const lastActivity = Math.max(state.updatedAt, started, lead.time.updated, ...round.reports.map((report) => Date.parse(report.submittedAt)));
				if (Date.now() - lastActivity < 10 * 60_000) return;
				const busy = await active();
				const route = routing([], (sessionID) => ctx.session.get({ sessionID }));
				for (const id of Object.keys(busy)) if ((await route.root(id)).id === entry.sessionID) return;
				const children = (await childrenOf(entry.sessionID, lead.location.directory, AbortSignal.any([signal, AbortSignal.timeout(30_000)])))
					.filter((child) => child.parentID === entry.sessionID && child.time.created >= started);
				const updated = Math.max(lastActivity, ...children.map((child) => child.time.updated));
				if (Date.now() - updated < 10 * 60_000) return;
				const complete = round.reports.length === round.plan.advisors.length;
				const missing = round.plan.advisors.filter((advisor) => !round.reports.some((report) => report.advisorID === advisor.id)).map((advisor) => advisor.id).sort();
				const unreported = children.filter((child) => child.agent === "pr-advisor" && !round.reports.some((report) => report.sessionID === child.id)).map((child) => child.id).sort();
				const stage = JSON.stringify([missing, unreported]);
				const issue = complete ? "has all reports but no final scorecard" : children.length === 0 ? "has no advisor sessions" : `has missing saved reports: ${missing.join(", ")}; unreported advisor sessions: ${unreported.join(", ") || "none"}`;
				if (state.notice?.stage === stage && state.notice.sent) {
					if (onStall && !state.notice.escalated && typeof state.notice.sentAt === "number" && Date.now() - Math.max(state.notice.sentAt, updated) >= 10 * 60_000) {
						await ctx.storage.set(recoveryKey(entry), { ...state, notice: { ...state.notice, escalated: true } });
						await onStall(entry, `PR lead is still stalled after panel recovery reminder: round ${round.id.slice(0, 8)} ${issue}.`);
					}
					return;
				}
				const notice = state.notice?.stage === stage ? state.notice : {
					stage, sent: false,
					id: `msg_shepherd_recovery_${createHash("sha256").update(JSON.stringify([entry.sessionID, round.id, state.requestID ?? state.updatedAt, stage])).digest("hex")}`,
					text: `PR shepherd: panel round ${round.id} ${issue}. Follow "Advisor panel recovery". Not approval; keep all pauses and scope limits.`,
				};
				signal.throwIfAborted();
				await ctx.storage.set(recoveryKey(entry), { ...state, notice });
				await ctx.session.synthetic({
					id: notice.id, sessionID: entry.sessionID, text: notice.text, delivery: "queue", resume: true,
					metadata: { source: "pr-shepherd-review-recovery", authority: "observation" },
				});
				await ctx.storage.set(recoveryKey(entry), { ...state, notice: { ...notice, sent: true, sentAt: Date.now(), escalated: false } });
			});
		},
		async problems(entry: Tracked, cwd: string, signal: AbortSignal, expectedHead?: string): Promise<string[]> {
			return serial(lockKey(entry), async () => {
				try {
					const round = await load(entry);
					if (!round) return reviewProblems(undefined, { head: "", base: "" });
					if (expectedHead !== undefined && round.revision.head !== expectedHead) return ["Advisor panel review is stale: the merge snapshot has another PR head"];
					return reviewProblems(round, await io.revision(entry, cwd, signal));
				} catch (error) { return [`Could not verify advisor panel: ${error instanceof Error ? error.message : String(error)}`]; }
			});
		},
		async summary(entry: Tracked, live?: { active?: { [id: string]: unknown }; cwd?: string; signal?: AbortSignal }): Promise<string> {
			try {
				const round = await load(entry);
				if (!round) return "Advisor panel: not started.";
				const final = round.conclusion;
				const problems = reviewProblems(round, round.revision);
				let liveNote = "";
				if (!final && live?.cwd && live.signal) {
					const started = Date.parse(round.createdAt);
					const advisors = await childrenOf(entry.sessionID, live.cwd, AbortSignal.any([live.signal, AbortSignal.timeout(5_000)]))
						.then((list) => list.filter((child) => child.parentID === entry.sessionID && child.agent === "pr-advisor" && child.time.created >= started))
						.catch(() => undefined);
					if (advisors !== undefined) {
						const running = advisors.filter((child) => Boolean(live.active?.[child.id])).length;
						if (round.reports.length < round.plan.advisors.length) {
							liveNote = advisors.length === 0 ? " (0 advisors spawned)" : running > 0 ? ` (${running} running, ${advisors.length} spawned)` : ` (${advisors.length} spawned, 0 running)`;
						}
					}
				}
				return `Advisor panel: ${round.reports.length}/${round.plan.advisors.length} reports${liveNote}; ${final ? `${final.recommendation}; ${SCORE_NAMES.map((name) => `${name} ${final.scores[name].value ?? "not assessed"}${name === "shouldMerge" && final.scores[name].value !== null ? "%" : ""}`).join(", ")}; confidence ${final.confidence}` : "no final scorecard"}. Saved gate: ${problems.length ? "blocked" : "complete at reviewed revision"}. Reviewed head ${round.revision.head}, base ${round.revision.base}; freshness not checked.`;
			} catch { return "Advisor panel: saved review is invalid or belongs to another lead; new review required."; }
		},
	};
}
