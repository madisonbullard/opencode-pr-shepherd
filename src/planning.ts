import { createHash, randomUUID } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { exec } from "./command";
import { key, words, type Tracked } from "./core";
import { serial } from "./lock";

const PLANNER = "pr-planner";
const MAX_AGE = 30 * 60_000;
const text = { type: "string", minLength: 1, maxLength: 24_000 } as const;
const empty = { type: "object", properties: {}, additionalProperties: false } as const;
type Step = { tool: string; inputJSON: string; expected: string; stopWhen: string; call?: string };
type Plan = {
	id: string; plannerSessionID: string; goal: string; steps: Step[]; stamp: string; cwd: string;
	expiresAt: number; next: number; stopped?: string;
	inFlight?: { id: string; tool: string; inputJSON: string };
	results: { tool: string; status: string; content: string }[];
};
type Before = { tool: string; input: unknown; sessionID: string; messageID: string; id: string };
type After = Before & (
	{ status: "completed"; result: { content?: unknown; metadata?: { [key: string]: unknown } } } |
	{ status: "error"; error: unknown }
);
type Revision = { state: string; head: string; base: string };
type IO = {
	revision(entry: Tracked, cwd: string, signal: AbortSignal): Promise<Revision>;
	active(): Promise<string[]>;
};
const prefix = (entry: Tracked) => `execution/${entry.sessionID}`;
const lock = (entry: Tracked) => `pr-shepherd:execution:${entry.sessionID}`;
const canonical = (value: unknown): string => {
	const result = JSON.stringify(value, (_key: string, item: unknown) =>
		item !== null && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
	if (result === undefined) throw new Error("Tool input must be JSON");
	return result;
};
const code = (step: Step) => step.call ? `return await ${step.call}(${step.inputJSON});` : undefined;
function discovery(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const match = /^return search\((\{[\s\S]*\})\);?$/.exec(value);
	if (!match) return false;
	try {
		const raw: { query?: unknown; namespace?: unknown; limit?: unknown } = JSON.parse(match[1]);
		return !!raw && typeof raw === "object" && typeof raw.query === "string" &&
			Object.keys(raw).every((name) => ["query", "namespace", "limit"].includes(name)) &&
			(raw.namespace === undefined || typeof raw.namespace === "string") &&
			(raw.limit === undefined || typeof raw.limit === "number" && Number.isInteger(raw.limit) && raw.limit > 0 && raw.limit <= 20);
	} catch { return false; }
}
function contentText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Error) return value.message;
	if (Array.isArray(value)) return value.map((part: unknown) =>
		part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string" ? part.text : canonical(part)).join("\n");
	return value === undefined ? "(no content)" : canonical(value);
}
const plannerOnly = new Set(["shepherd_review_plan", "shepherd_review_finish", "shepherd_work_plan"]);
const reads = new Set(["read", "glob", "grep", "webfetch", "websearch", "skill"]);
const plannerTools = new Set([...reads, ...plannerOnly, "execute", "shepherd_work_status", "shepherd_review_domains", "shepherd_review_status", "shepherd_review_detail"]);
const prohibited = (tool: string) => plannerOnly.has(tool) || /(?:switch.?model|switch.?agent|session.?create|session.?prompt|session.?synthetic|session.?remove|session.?delete|session.?update)/i.test(tool) ||
	["execute", "question", "shepherd_approve", "shepherd_track", "shepherd_untrack", "shepherd_work_status", "shepherd_work_stop"].includes(tool);

function parseStep(value: unknown): Step {
	if (!value || typeof value !== "object") throw new Error("Invalid planner step");
	const raw: Partial<Step> = value;
	if (Object.keys(raw).some((name) => !["tool", "inputJSON", "expected", "stopWhen", "call"].includes(name))) throw new Error("Unknown planner step field");
	for (const name of ["tool", "inputJSON", "expected", "stopWhen"] as const) {
		if (typeof raw[name] !== "string" || !raw[name].trim() || raw[name].length > 24_000) throw new Error(`Invalid step ${name}`);
	}
	// Nested Code Mode calls reach the hook as `shepherd_tell_origin`, never `shepherd.tell_origin`.
	// Normalize before the prohibited check, so a dotted ID can neither bypass it nor become unrunnable.
	const tool = raw.tool!.replaceAll(".", "_");
	if (!/^[a-zA-Z][\w-]*$/.test(tool) || prohibited(tool)) throw new Error("That action belongs to the planner or is not available to the executor");
	if (raw.call !== undefined && (typeof raw.call !== "string" || !/^tools(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(raw.call) || raw.call.includes("__"))) throw new Error("Use a static Code Mode tool path, not code");
	const input: unknown = JSON.parse(raw.inputJSON!);
	if (tool === "subagent") {
		const task: { agent?: unknown; model?: unknown; sessionID?: unknown } = typeof input === "object" && input !== null ? input : {};
		if (task.agent !== "pr-advisor" || task.model !== undefined) throw new Error("The executor launches only the configured independent advisors; the persistent planner owns other reasoning");
	}
	return { tool, inputJSON: canonical(input), expected: raw.expected!, stopWhen: raw.stopWhen!, ...(raw.call ? { call: raw.call } : {}) };
}
function parsePlan(value: unknown): Plan | undefined {
	if (value === undefined) return;
	if (!value || typeof value !== "object") throw new Error("Invalid saved execution plan");
	const raw: Partial<Plan> = value;
	if (typeof raw.id !== "string" || typeof raw.plannerSessionID !== "string" || typeof raw.goal !== "string" ||
		typeof raw.stamp !== "string" || typeof raw.cwd !== "string" || typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt) ||
		typeof raw.next !== "number" || !Number.isInteger(raw.next) || !Array.isArray(raw.steps) || !Array.isArray(raw.results) ||
		raw.next < 0 || raw.next > raw.steps.length ||
		(raw.stopped !== undefined && typeof raw.stopped !== "string") ||
		(raw.inFlight !== undefined && (!raw.inFlight || typeof raw.inFlight.id !== "string" || typeof raw.inFlight.tool !== "string" || typeof raw.inFlight.inputJSON !== "string"))) throw new Error("Invalid saved execution plan");
	const results = raw.results.map((result) => {
		if (!result || typeof result.tool !== "string" || typeof result.status !== "string" || typeof result.content !== "string") throw new Error("Invalid execution receipt");
		return { tool: result.tool, status: result.status, content: result.content };
	});
	return {
		id: raw.id, plannerSessionID: raw.plannerSessionID, goal: raw.goal, stamp: raw.stamp, cwd: raw.cwd,
		expiresAt: raw.expiresAt, next: raw.next, steps: raw.steps.map(parseStep), results,
		...(raw.stopped ? { stopped: raw.stopped } : {}), ...(raw.inFlight ? { inFlight: raw.inFlight } : {}),
	};
}

// Deliberately small: the planner can use read tools for anything this rejects.
// This is a workflow guard, not a shell sandbox.
export function plannerReadCommand(command: string): boolean {
	if (/[$`><|;&\n\r\\]/.test(command)) return false;
	const args = words(command);
	if (args[0] === "git") {
		return ["status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "cat-file", "merge-base"].includes(args[1]) &&
			!args.some((arg) => /^--(?:output|ext-diff|textconv|exec|config|open-files-in-pager)(?:=|$)/.test(arg));
	}
	if (args[0] === "gh") {
		if (["pr", "repo", "run"].includes(args[1])) return ["view", "diff", "checks", "list"].includes(args[2]) && !args.some((arg) => /^(?:--web|--watch|--browser)(?:=|$)/.test(arg));
		if (args[1] !== "api" || args.some((arg) => /^(?:--input|--cache)(?:=|$)/.test(arg))) return false;
		if (args[2] === "graphql") return !/\bmutation\b/i.test(command) && args.slice(3).every((arg, index, tail) =>
			["-f", "--raw-field", "--paginate", "--slurp"].includes(arg) || (/^query=/.test(arg) && ["-f", "--raw-field"].includes(tail[index - 1])));
		return !args.slice(2).some((arg) => /^(?:-X|-f|-F|--method|--field|--raw-field)/.test(arg));
	}
	return args[0] === "opencode" && args[1] === "api" && args[2] === "get" && args.length === 4;
}

export async function planningRevision(entry: Tracked, cwd: string, signal: AbortSignal): Promise<Revision> {
	const result = await exec("gh", ["pr", "view", entry.pr.url, "--json", "state,headRefOid,baseRefOid"], cwd, signal);
	if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read PR freshness");
	const raw: { state?: unknown; headRefOid?: unknown; baseRefOid?: unknown } = JSON.parse(result.stdout);
	if (!["OPEN", "CLOSED", "MERGED"].includes(String(raw.state)) || typeof raw.headRefOid !== "string" || !/^[a-f0-9]{40}$/.test(raw.headRefOid) || typeof raw.baseRefOid !== "string" || !/^[a-f0-9]{40}$/.test(raw.baseRefOid)) throw new Error("GitHub returned an invalid PR revision");
	return { state: String(raw.state), head: raw.headRefOid, base: raw.baseRefOid };
}

export async function planning(ctx: Plugin.Context, ownedFor: (id: string) => Promise<Tracked | undefined>, io: IO) {
	const enabled = async (entry: Tracked) => await ctx.storage.get(`${prefix(entry)}/enabled`) === true;
	const enable = async (entry: Tracked) => { await ctx.storage.set(`${prefix(entry)}/enabled`, true); };
	const load = async (entry: Tracked) => parsePlan(await ctx.storage.get(`${prefix(entry)}/plan`));
	const save = async (entry: Tracked, plan: Plan) => { await ctx.storage.set(`${prefix(entry)}/plan`, plan); };
	async function bound(entry: Tracked): Promise<string | undefined> {
		const id = await ctx.storage.get(`${prefix(entry)}/planner`);
		if (id === undefined) return;
		if (typeof id !== "string") throw new Error("Invalid persistent planner binding");
		try {
			const session = await ctx.session.get({ sessionID: id });
			if (session.agent !== PLANNER || session.parentID !== entry.sessionID || session.fork) throw new Error("Invalid persistent planner session");
			return id;
		} catch (error) {
			if (!error || typeof error !== "object" || !("_tag" in error) || error._tag !== "Session.NotFoundError") throw error;
		}
	}
	async function assertPlanner(sessionID: string) {
		const entry = await ownedFor(sessionID);
		const session = await ctx.session.get({ sessionID });
		if (!entry || session.agent !== PLANNER || session.parentID !== entry.sessionID || session.fork) throw new Error("Only this PR's direct pr-planner child may make planner decisions");
		await serial(lock(entry), async () => {
			const id = await bound(entry);
			if (id && id !== sessionID) throw new Error("Reuse this PR's persistent planner");
			await ctx.storage.set(`${prefix(entry)}/planner`, sessionID);
			await enable(entry);
		});
		return entry;
	}
	async function stamp(entry: Tracked, signal: AbortSignal, steps: readonly Step[]) {
		const session = await ctx.session.get({ sessionID: entry.sessionID });
		const round = await ctx.storage.get(`review/${key(entry.pr)}`);
		// A sibling's report cannot change the assignments in a launch-only batch.
		const launchesOnly = steps.length > 0 && steps.every((step) => step.tool === "subagent");
		const facts = await Promise.all([
			io.revision(entry, session.location.directory, signal),
			ctx.storage.get(`${prefix(entry)}/event`),
			ctx.storage.get(`user-turn-latest/${entry.origin ?? entry.sessionID}`),
			ctx.storage.get(`approval/pr/${key(entry.pr)}`),
			ctx.storage.get(`approval/campaign/${entry.origin ?? entry.sessionID}`),
			launchesOnly ? round : typeof round === "string" ? ctx.storage.get(`review-round/${key(entry.pr)}/${round}`) : undefined,
			ctx.storage.get(`review-recovery/${key(entry.pr)}`),
		]);
		return { cwd: session.location.directory, hash: createHash("sha256").update(canonical(facts)).digest("hex") };
	}
	async function current(entry: Tracked, plan: Plan | undefined, signal: AbortSignal, allowComplete = false) {
		if (!plan) throw new Error("Ask the persistent planner for a work plan first");
		if (plan.plannerSessionID !== await bound(entry)) throw new Error("The planner is missing; ask a replacement planner for a new plan");
		if (plan.stopped) throw new Error(`Work plan stopped: ${plan.stopped}`);
		if (plan.expiresAt <= Date.now()) throw new Error("Work plan expired; ask the planner");
		if (plan.inFlight) throw new Error("A step is in flight or has no receipt; ask the planner before retrying");
		const fresh = await stamp(entry, signal, plan.steps);
		if (fresh.hash !== plan.stamp || fresh.cwd !== plan.cwd) throw new Error("Work plan is stale; ask the planner for a fresh plan");
		if (!allowComplete && plan.next >= plan.steps.length) throw new Error("Work plan complete; ask the planner for the next decision");
		return plan;
	}
	async function advisorsRunning(entry: Tracked) {
		for (const id of await io.active()) {
			if (id === entry.sessionID) continue;
			const session = await ctx.session.get({ sessionID: id });
			if (session.parentID === entry.sessionID && session.agent === "pr-advisor") return true;
		}
		return false;
	}
	await ctx.tool.transform((editor) => {
		editor.add({
			name: "work_status", description: "Lead/planner: read the persistent planner, exact next action, and execution receipts. First use enables planned execution for an older lead.",
			input: empty, options: { namespace: "shepherd", codemode: false },
			async execute(_input, context) {
				const entry = await ownedFor(context.sessionID);
				const session = await ctx.session.get({ sessionID: context.sessionID });
				if (!entry || !(session.id === entry.sessionID && session.agent === "pr-lead") && !(session.agent === PLANNER && session.parentID === entry.sessionID)) throw new Error("Only the owning lead or planner can read execution state");
				if (session.agent === PLANNER) await assertPlanner(context.sessionID);
				else await enable(entry);
				const [plan, plannerSessionID, lead] = await Promise.all([load(entry), bound(entry), ctx.session.get({ sessionID: entry.sessionID })]);
				let problem: string | null = null;
				try { await current(entry, plan, context.signal, true); } catch (error) { problem = error instanceof Error ? error.message : String(error); }
				const next = !problem && plan ? plan.steps[plan.next] : undefined;
				return { content: JSON.stringify({
					version: 1, plannerSessionID: plannerSessionID ?? null, leadDirectory: lead.location.directory,
					plannerPrompt: `Plan work for ${entry.pr.url}. Lead session: ${entry.sessionID}. Read the PR, repository rules, and fresh state in ${lead.location.directory}. Call shepherd.work_status, then save exact batched actions with shepherd.work_plan. You own planning and final review synthesis. Preserve all user limits and verified approvals; ask the lead to relay decisions.`,
					planID: plan?.id ?? null, goal: plan?.goal ?? null, problem,
					phase: problem ? "needs_planner" : !plan?.steps.length ? "waiting" : next ? "executing" : "complete",
					next: next ? {
						tool: next.tool, expected: next.expected, stopWhen: next.stopWhen,
						...(next.call ? { code: code(next) } : { input: JSON.parse(next.inputJSON) }),
					} : null,
					results: session.agent === PLANNER ? plan?.results ?? [] : plan?.results.slice(-1) ?? [],
				}) };
			},
		});
		editor.add({
			name: "work_plan", description: "Planner only: save up to 12 exact ordered executor actions, expected results, and stop conditions. Plans expire after 30 minutes or changed evidence.",
			input: { type: "object", properties: {
				goal: text, steps: { type: "array", minItems: 0, maxItems: 12, items: {
					type: "object", properties: {
						tool: text, inputJSON: { ...text, description: "Exact tool input as JSON; no placeholders" },
						call: { ...text, description: "Optional exact Code Mode tool path, such as tools.shepherd.ready; never code" },
						expected: text, stopWhen: text,
					}, required: ["tool", "inputJSON", "expected", "stopWhen"], additionalProperties: false,
				} },
			}, required: ["goal", "steps"], additionalProperties: false },
			options: { namespace: "shepherd", codemode: true },
			async execute(input, context) {
				const entry = await assertPlanner(context.sessionID);
				const raw: { goal?: unknown; steps?: unknown } = typeof input === "object" && input !== null ? input : {};
				if (Object.keys(raw).some((name) => !["goal", "steps"].includes(name)) || typeof raw.goal !== "string" || !raw.goal.trim() || raw.goal.length > 24_000 || !Array.isArray(raw.steps) || raw.steps.length > 12) throw new Error("Expected a goal and at most 12 exact steps");
				const goal = raw.goal.trim();
				const steps = raw.steps.map(parseStep);
				return serial(lock(entry), async () => {
					const state = await stamp(entry, context.signal, steps);
					const id = createHash("sha256").update(`${entry.sessionID}/${context.messageID}/${context.id}`).digest("hex");
					const previous = await load(entry);
					if (previous?.id === id) {
						if (previous.goal !== goal || canonical(previous.steps) !== canonical(steps) || previous.stamp !== state.hash) throw new Error("This call already saved another plan or evidence; make a new work_plan call");
						return { content: `Work plan saved: ${id}. Lead: read shepherd.work_status. A plan is not user approval.` };
					}
					await save(entry, { id, goal, steps, stamp: state.hash, cwd: state.cwd, plannerSessionID: context.sessionID, next: 0, results: [], expiresAt: Date.now() + MAX_AGE });
					return { content: `Work plan saved: ${id}. Lead: read shepherd.work_status. A plan is not user approval.` };
				});
			},
		});
		editor.add({
			name: "work_stop", description: "Executor: stop the saved batch when output is unexpected. Give the reason, then resume the persistent planner.",
			input: { type: "object", properties: { reason: text }, required: ["reason"], additionalProperties: false },
			options: { namespace: "shepherd", codemode: false },
			async execute(input, context) {
				const entry = await ownedFor(context.sessionID);
				if (!entry || context.sessionID !== entry.sessionID) throw new Error("Only the owning lead can stop execution");
				const raw: { reason?: unknown } = typeof input === "object" && input !== null ? input : {};
				if (typeof raw.reason !== "string" || !raw.reason.trim() || raw.reason.length > 24_000) throw new Error("Give a stop reason");
				const reason = raw.reason.trim();
				await serial(lock(entry), async () => {
					const plan = await load(entry);
					if (plan) await save(entry, { ...plan, stopped: reason });
				});
				return { content: "Work stopped. Resume the persistent planner with this reason." };
			},
		});
	});
	return {
		enabled, enable, assertPlanner, planner: bound,
		async invalidate(entry: Tracked) {
			if (await enabled(entry)) await serial(lock(entry), async () => { await ctx.storage.set(`${prefix(entry)}/event`, randomUUID()); });
		},
		async before(event: Before) {
			const entry = await ownedFor(event.sessionID);
			if (!entry || !await enabled(entry)) return;
			const session = await ctx.session.get({ sessionID: event.sessionID });
			if (session.agent === PLANNER) {
				await assertPlanner(session.id);
				if (plannerTools.has(event.tool)) return;
				const input: { command?: unknown } = typeof event.input === "object" && event.input !== null ? event.input : {};
				if (event.tool === "shell" && typeof input.command === "string" && plannerReadCommand(input.command)) return;
				throw new Error("The planner may only read evidence and save plans or review synthesis; use a read tool or a read-only shell command");
			}
			if (session.id !== entry.sessionID) return;
			if (event.tool === "shepherd_work_status" || event.tool === "shepherd_work_stop") return;
			if (reads.has(event.tool)) {
				const plan = await load(entry);
				const next = plan?.steps[plan.next];
				if (!next || next.tool !== event.tool || next.inputJSON !== canonical(event.input)) return;
			}
			const input: { agent?: unknown; model?: unknown; sessionID?: unknown; kind?: unknown; code?: unknown } = typeof event.input === "object" && event.input !== null ? event.input : {};
			if (event.tool === "shepherd_tell_origin" && input.kind === "blocker") return;
			if (event.tool === "subagent" && input.agent === PLANNER) {
				if (input.model !== undefined) throw new Error("Use the configured planner model, not a model override");
				const id = await bound(entry);
				if (id && input.sessionID !== id) throw new Error("Always reuse the persistent planner sessionID");
				if (!id && input.sessionID !== undefined) {
					const target = await ctx.session.get({ sessionID: String(input.sessionID) });
					if (target.agent !== PLANNER || target.parentID !== entry.sessionID || target.fork) throw new Error("Resume only this PR's planner");
				}
				return;
			}
			if (plannerOnly.has(event.tool)) throw new Error("Only the persistent planner may plan or synthesize reviews");
			if (event.tool === "execute") {
				if (Object.keys(input).some((name) => name !== "code")) throw new Error("Use only the saved static transport");
				if (discovery(input.code)) return;
				const plan = await load(entry);
				const next = plan?.steps[plan.next];
				if (!next || !code(next) || input.code !== code(next)) throw new Error("Code Mode is only a static transport: copy next.code from shepherd.work_status");
				return; // The nested tool hook checks freshness and reserves the action.
			}
			await serial(lock(entry), async () => {
				const plan = await current(entry, await load(entry), AbortSignal.timeout(30_000));
				const next = plan.steps[plan.next];
				if (event.tool !== next.tool || canonical(event.input) !== next.inputJSON) throw new Error("Run only the exact next planner action; ask the planner to change it");
				if (!["subagent", "shepherd_review_status", "shepherd_review_domains", "shepherd_tell_origin"].includes(event.tool) && await advisorsRunning(entry)) throw new Error("Wait for independent advisors before any write; end this turn without polling");
				await save(entry, { ...plan, inFlight: { id: `${event.messageID}/${event.id}`, tool: event.tool, inputJSON: next.inputJSON } });
			});
		},
		async after(event: After) {
			const entry = await ownedFor(event.sessionID);
			if (!entry || event.sessionID !== entry.sessionID || !await enabled(entry)) return;
			await serial(lock(entry), async () => {
				const plan = await load(entry);
				if (!plan?.inFlight || plan.inFlight.id !== `${event.messageID}/${event.id}` || plan.inFlight.tool !== event.tool) return;
				const failed = event.status === "error" || event.tool === "shell" && event.result.metadata?.exit !== 0;
				const content = contentText(event.status === "completed" ? event.result.content : event.error);
				const { inFlight, ...saved } = plan;
				await save(entry, {
					...saved, next: plan.next + 1,
					...(failed ? { stopped: "The last action failed or its exit status is unknown; ask the planner" } : {}),
					results: [...plan.results, { tool: event.tool, status: failed ? "error" : "completed", content: content.length > 12_000 ? `${content.slice(0, 12_000)}\n[truncated; inspect the original tool result]` : content }],
				});
			});
		},
	};
}
