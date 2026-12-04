import { appendFileSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { Activity, type LeadActivity, type LeadActivityInput } from "./activity-rpc";
import {
	APPROVAL_SCOPES,
	decodeGrants,
	decodeTurn,
	extractPromptText,
	extractQuestionAnswer,
	formatAttestedApproval,
	isApprovalScope,
	parseApiMessage,
	parseLatestApiTurn,
	summarizeGrants,
	upsertGrant,
	type ApprovalGrant,
	type ApprovalScope,
	type VerifiedTurn,
} from "./approvals";
import { exec } from "./command";
import {
	createdPullRequest,
	decodeTracked,
	describe,
	expandSimpleVars,
	INBOX_TOOL,
	key,
	label,
	parsePullRequest,
	prArgument,
	segments,
	TRACKED,
	words,
	type PullRequest,
	type Tracked,
} from "./core";
import { pin, wake } from "./coordinator";
import { snapshots, type Snapshot } from "./github";
import { serial } from "./lock";
import { baseline, decodeCursor, digest, mergeCommand, mergeProblems, prTarget, readyCommand, reviewerCommand, step, type Cursor } from "./pulse";
import { agentMessage, directSessionWrite, inboxCommand, INBOX_BLOCKED, routing } from "./routing";
import { reviews } from "./reviews";
import { ASSISTANT, AUTOMATED } from "./assistant";
import { emitAssistantEvent } from "./assistant-events";
import { parseTell, tellSource, TELL_ASSISTANT_DESCRIPTION, TELL_ASSISTANT_INPUT } from "./assistant-tool";
import { wireAssistant } from "./assistant-wire";
import { leadWorkspace, planning, planningRevision } from "./planning";
import { decideRetry, decodeRetry, idlePath, parseProviderFailure, shortError } from "./provider-retry";
import { reviewRequests } from "./review-flow";
import { settings } from "./settings";
import { verifyWorktree } from "./workspace";

// The pulse runs only in the plugin instance of this folder. OpenCode keeps one instance for
// each folder, so this instance is the only poller and the only writer of cursors.
const HOME = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pr-shepherd");
const POLL_MS = 60_000;
// The poller records the time of each pulse. Other folders load it again when the record is older.
const STALE_MS = 3 * POLL_MS;
const PULSE_SOURCE = "pr-shepherd";
const LEAD = "pr-lead";
const ADVISOR = "pr-advisor";
const PLANNER = "pr-planner";
const SUBAGENT_RULE = "You work for a PR lead. Return results to it. Never ask the user.";
const originRules = (user: string) => `## Pull requests

Open every new pull request as a draft (\`gh pr create --draft\`) with no reviewers. After \`gh pr create\`, the PR shepherd gives the PR to a new archived \`pr-lead\` session that owns it through merge and cleanup. Tell ${user}, and do not edit the PR here unless they ask. If you open a PR another way, or ${user} asks you to shepherd one, call \`shepherd.track\` with its URL.

You stay the parent agent. Take the lead's questions, review briefs, and decisions to ${user} in normal chat. Use \`shepherd.approve\` to send ${user}'s verified approval to one PR, a batch, or the whole campaign (prefer one ready-through-merge approval when ${user} agrees). Use \`shepherd.send\` for other coordination; agent messages are not approval. Call \`shepherd.review_detail\` for full advisor evidence when needed. Keep the PR-title Markdown link when you mention a PR. In a \`question\` form, use plain text and a short ID such as \`owner/repo#123\`. When ${user} asks for next steps on PRs, call \`shepherd.request_next_steps\` for each tracked lead.`;

const PR_INPUT = {
	type: "object",
	properties: {
		pr: { type: "string", description: "Pull request URL, number, or branch, as accepted by `gh pr view`" },
	},
	required: ["pr"],
	additionalProperties: false,
} as const;

async function run(command: string, args: readonly string[], cwd: string, signal: AbortSignal): Promise<string> {
	const { code, stdout, stderr } = await exec(command, args, cwd, signal);
	if (code !== 0) throw new Error(stderr.trim() || `${command} exited with code ${code}`);
	return stdout;
}

// Only a missing session ends tracking. A failed lookup is tried again on the next pulse.
const missing = (error: unknown) => typeof error === "object" && error !== null && "_tag" in error && error._tag === "Session.NotFoundError";

async function view(pr: string, cwd: string, signal: AbortSignal): Promise<PullRequest> {
	return parsePullRequest(await run("gh", ["pr", "view", pr, "--json", "url,title"], cwd, signal));
}

// Plugin console output does not reach the service log, so errors also go to a small file.
function report(message: string, error: unknown) {
	const file = join(HOME, "errors.log");
	const text = `${new Date().toISOString()} ${message}: ${error instanceof Error ? error.message : String(error)}\n`;
	try {
		if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) writeFileSync(file, "");
		appendFileSync(file, text);
	} catch {}
	console.error(`[pr-shepherd] ${message}`, error);
}

function same(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

export default Plugin.define({
	id: "pr-shepherd",
	async setup(ctx) {
		// The `owner` option names the person the agents work for. Without it, prompts say "the user".
		const owner = typeof ctx.options.owner === "string" && ctx.options.owner.trim() ? ctx.options.owner.trim() : undefined;
		const user = owner ?? "the user";
		const config = settings(ctx.options);
		const leads = config.features.prLeads;
		const users = owner ? `${owner}'s` : "the user's";
		const outcomeCoalesceMs =
			typeof ctx.options.outcomeCoalesceMs === "number" && Number.isFinite(ctx.options.outcomeCoalesceMs) && ctx.options.outcomeCoalesceMs >= 0
				? ctx.options.outcomeCoalesceMs
				: 15_000;
		const outcomeBatches = new Map<string, {
			items: { entry: Tracked; senderSessionID: string; title: string; text: string }[];
			timer?: ReturnType<typeof setTimeout>;
		}>();
		mkdirSync(HOME, { recursive: true });
		try {
			pin(HOME);
		} catch (error) {
			report("could not keep the poller's folder loaded", error);
		}
		const coordinator = same(ctx.location.directory, HOME);
		const controller = new AbortController();
		async function storedEntries(prefix = TRACKED): Promise<Tracked[]> {
			const entries: Tracked[] = [];
			let after: string | undefined;
			do {
				const page = await ctx.storage.scan({ prefix, after, limit: 100 });
				for (const item of page.entries) {
					const entry = decodeTracked(item.value);
					if (entry) entries.push(entry);
				}
				after = page.next;
			} while (after);
			return entries;
		}
		const tracked = () => storedEntries();
		const watching = async () => [...await tracked(), ...await storedEntries("closed/")];

		async function forget(pr: PullRequest, keepRoute = false) {
			const entry = (await watching()).find((entry) => key(entry.pr) === key(pr));
			// Terminal PRs still need a parent route for post-merge checks and cleanup blockers.
			if (entry) {
				if (keepRoute) await ctx.storage.set(`route/${entry.sessionID}`, entry);
				else await ctx.storage.remove(`route/${entry.sessionID}`);
			}
			await ctx.storage.remove(`${TRACKED}${key(pr)}`);
			await ctx.storage.remove(`closed/${key(pr)}`);
			await ctx.storage.remove(`cursor/${key(pr)}`);
			await ctx.storage.remove(`monitor/${key(pr)}`);
			await ctx.storage.remove(`waiting/${key(pr)}`);
			await ctx.storage.remove(`native-flow/${key(pr)}`);
			await ctx.storage.remove(`review/${key(pr)}`);
			await ctx.storage.remove(`review-recovery/${key(pr)}`);
			await ctx.storage.remove(`retry/${key(pr)}`);
			await ctx.storage.remove(`approval/pr/${key(pr)}`);
		}

		await ctx.rpc.register(Activity, {
			async leadActivity(input) {
				const { parentID, activeSessionIDs } = input as LeadActivityInput;
				if (!activeSessionIDs.length) return { leads: [] };
				const entries = new Map((await watching()).map((entry) => [entry.sessionID, entry]));
				const route = routing([], (sessionID) => ctx.session.get({ sessionID }));
				const roots = await Promise.all(activeSessionIDs.map((id) => route.root(id).catch(() => undefined)));
				const activeByLead = new Map<string, string[]>();
				for (const [index, session] of roots.entries()) {
					if (!session || session.id === parentID) continue;
					const active = activeByLead.get(session.id) ?? [];
					active.push(activeSessionIDs[index]!);
					activeByLead.set(session.id, active);
				}
				const leads = await Promise.all([...activeByLead].map(async ([sessionID, activeSessionIDs]): Promise<LeadActivity | undefined> => {
					const entry = entries.get(sessionID) ?? decodeTracked(await ctx.storage.get(`route/${sessionID}`));
					if (entry?.origin !== parentID) return;
					return { sessionID, label: label(entry.pr), title: entry.pr.title, activeSessionIDs };
				}));
				return { leads: leads.filter((lead) => lead !== undefined) };
			},
		});

		async function recordUserTurn(turn: VerifiedTurn) {
			await ctx.storage.set(`user-turn/${turn.sessionID}/${turn.messageID}`, turn);
			await ctx.storage.set(`user-turn-latest/${turn.sessionID}`, { ...turn, syntheticAfter: false });
		}

		async function markSyntheticToOrigin(sessionID: string) {
			const latest = decodeTurn(await ctx.storage.get(`user-turn-latest/${sessionID}`));
			if (latest && !latest.syntheticAfter) {
				await ctx.storage.set(`user-turn-latest/${sessionID}`, { ...latest, syntheticAfter: true });
			}
		}

		async function verifyUserTurn(sessionID: string, messageID: string | undefined, signal: AbortSignal): Promise<VerifiedTurn> {
			if (messageID) {
				const cached = decodeTurn(await ctx.storage.get(`user-turn/${sessionID}/${messageID}`));
				if (cached) return cached;
				const output = await run("opencode", ["api", "get", `/api/session/${sessionID}/message/${encodeURIComponent(messageID)}`], HOME, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
				const turn = parseApiMessage(output, sessionID);
				if (!turn) throw new Error(`Message ${messageID} is not a verified user prompt or completed question answer in session ${sessionID}.`);
				await ctx.storage.set(`user-turn/${sessionID}/${turn.messageID}`, turn);
				return turn;
			}
			const latest = decodeTurn(await ctx.storage.get(`user-turn-latest/${sessionID}`));
			if (latest && !latest.syntheticAfter) return latest;
			try {
				const output = await run("opencode", ["api", "get", `/api/session/${sessionID}/message?limit=20`], HOME, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
				const parsed = parseLatestApiTurn(output, sessionID);
				if (parsed.turn) {
					await recordUserTurn(parsed.turn);
					return parsed.turn;
				}
			} catch {}
			throw new Error(`No verified ${user} message or completed question answer in this turn. Ask ${user} first, or pass an explicit messageID from their instruction.`);
		}

		async function grantsFor(entry: Tracked, campaignID?: string): Promise<ApprovalGrant[]> {
			const cid = campaignID ?? (entry.origin ?? entry.sessionID);
			const [prGrants, campaignGrants] = await Promise.all([
				ctx.storage.get(`approval/pr/${key(entry.pr)}`).then(decodeGrants),
				ctx.storage.get(`approval/campaign/${cid}`).then(decodeGrants),
			]);
			return [...prGrants, ...campaignGrants];
		}

		async function sendAttestedApproval(to: string, from: string, campaignID: string, grant: ApprovalGrant, prLabel?: string) {
			const entry = await ownedFor(to);
			if (entry && entry.sessionID === to) await execution.invalidate(entry);
			await ctx.session.synthetic({
				sessionID: to,
				text: formatAttestedApproval(grant, user, prLabel),
				metadata: {
					source: "pr-shepherd-approval",
					senderSessionID: from,
					campaignID,
					messageID: grant.messageID,
					scope: grant.scope,
					authority: "user-attested",
				},
				delivery: "queue",
				resume: true,
			});
		}

		// Subagents of a PR session act for that PR too.
		async function root(sessionID: string): Promise<string> {
			return (await routing([], (sessionID) => ctx.session.get({ sessionID })).root(sessionID)).id;
		}

		async function trackedFor(sessionID: string): Promise<Tracked | undefined> {
			const id = await root(sessionID);
			return (await watching()).find((entry) => entry.sessionID === id);
		}
		async function ownedFor(sessionID: string): Promise<Tracked | undefined> {
			return await trackedFor(sessionID) ?? decodeTracked(await ctx.storage.get(`route/${await root(sessionID)}`));
		}

		// Without PR leads, the planning and panel modules register no tools.
		const leadContext: Plugin.Context = leads ? ctx : Object.assign(Object.create(ctx), { tool: { ...ctx.tool, transform: async () => {} } });
		const execution = await planning(leadContext, ownedFor, {
			revision: planningRevision,
			async active() { return Object.keys(await activeSessions()); },
			async verifyWorktree(entry, directory, head, signal) {
				return verifyWorktree(entry.pr, directory, head, async () => {
					const ids = Object.keys(await readActiveSessions(signal)).filter((id) => id !== entry.sessionID);
					return Promise.all(ids.map(async (sessionID) => (await ctx.session.get({ sessionID })).location.directory));
				}, signal);
			},
		});
		const panel = await reviews(leadContext, ownedFor, undefined, {
			enabled: execution.enabled,
			assertPlanner: execution.assertPlanner,
		});

		async function routes() {
			const active = await tracked();
			const completed = (await storedEntries("route/")).filter((entry) => !active.some((other) => other.sessionID === entry.sessionID));
			return routing([...active, ...completed], (sessionID) => ctx.session.get({ sessionID }));
		}

		async function sendAgent(from: string, to: string, text: string) {
			const { sender, campaignID } = await (await routes()).assertRoute(from, to);
			await markSyntheticToOrigin(to);
			const entry = await ownedFor(to);
			if (entry && entry.sessionID === to) await execution.invalidate(entry);
			await ctx.session.synthetic({
				sessionID: to,
				...agentMessage(sender, campaignID, text, user),
				delivery: "queue",
				resume: true,
			});
		}

		// Load the poller if it has not run recently, for example after OpenCode restarts.
		// Folders check and record the attempt in turn, so one folder tries and the others wait.
		async function ensurePoller(signal: AbortSignal) {
			const claimed = await serial("pr-shepherd:wake", async () => {
				const now = Date.now();
				const pulse = await ctx.storage.get("pulse");
				if (typeof pulse === "number" && now - pulse < STALE_MS) return false;
				const tried = await ctx.storage.get("wake");
				if (typeof tried === "number" && now - tried < STALE_MS) return false;
				await ctx.storage.set("wake", now);
				return true;
			});
			if (claimed) await wake(HOME, signal);
		}

		async function flushOutcomes(originID: string) {
			const batch = outcomeBatches.get(originID);
			if (!batch) return;
			if (batch.timer) clearTimeout(batch.timer);
			outcomeBatches.delete(originID);
			if (batch.items.length === 0) return;
			if (batch.items.length === 1) {
				const [only] = batch.items;
				await tellOrigin(only.entry, `PR lead update for [${only.title}](${only.entry.pr.url}):\n\n${only.text}`, only.senderSessionID);
				return;
			}
			const first = batch.items[0];
			const body = [
				`PR shepherd batch outcomes (${batch.items.length} PRs):`,
				"",
				...batch.items.map((item) => `- [${item.title}](${item.entry.pr.url}): ${item.text.replace(/\s+/g, " ").trim()}`),
			].join("\n");
			await tellOrigin(first.entry, body, first.senderSessionID);
		}

		async function linkedWorktree(cwd: string, signal: AbortSignal): Promise<string | undefined> {
			try {
				const raw = await run("git", ["rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel"], cwd, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
				const [gitDir, commonDir, top] = raw.trim().split("\n");
				if (!gitDir || !commonDir || !top) return undefined;
				const abs = (part: string) => (part.startsWith("/") ? part : join(cwd, part));
				if (same(abs(gitDir), abs(commonDir))) return undefined;
				return realpathSync(top);
			} catch {
				return undefined;
			}
		}

		async function attach(sessionID: string, pr: PullRequest, cwd: string, signal: AbortSignal, origin: string | null, worktree?: string) {
			const entries = await watching();
			const other = entries.find((entry) => entry.sessionID === sessionID && key(entry.pr) !== key(pr));
			if (other) throw new Error(`This session already tracks ${label(other.pr)}. Untrack it first: one PR per session.`);
			const previous = entries.find((entry) => key(entry.pr) === key(pr));
			if (!previous) {
				const [snapshot] = await snapshots([pr], cwd, signal);
				if (!snapshot) throw new Error(`GitHub returned no data for ${label(pr)}`);
				await ctx.storage.set(`cursor/${key(pr)}`, baseline(snapshot));
			}
			const entry: Tracked = {
				pr,
				sessionID,
				origin: origin ?? previous?.origin ?? null,
				trackedAt: previous?.trackedAt ?? new Date().toISOString(),
				...(worktree ?? previous?.worktree ? { worktree: worktree ?? previous?.worktree } : {}),
			};
			await ctx.storage.set(`${TRACKED}${key(pr)}`, entry);
			if (!previous) await execution.enable(entry);
			await ctx.storage.remove(`closed/${key(pr)}`);
			// The PR is tracked now. A poller that cannot start must not undo the takeover.
			if (!coordinator) await ensurePoller(signal).catch((error) => report("could not wake the poller", error));
		}

		// A PR opened or tracked by another agent gets its own new pr-lead session. Switching the
		// agent of the existing session would break: Anthropic rejects old thinking blocks once
		// the system prompt and tools change.
		async function handoff(fromSessionID: string, pr: PullRequest, cwd: string, signal: AbortSignal): Promise<string> {
			const from = await ctx.session.get({ sessionID: fromSessionID });
			// `gh pr create` for a branch that has a PR prints the existing PR's URL.
			const owner = (await watching()).find((entry) => key(entry.pr) === key(pr));
			if (owner && owner.sessionID !== from.id) {
				await (await routes()).assertRoute(from.id, owner.sessionID);
				const alive = await ctx.session.get({ sessionID: owner.sessionID }).then(
					() => true,
					() => false,
				);
				if (alive) return owner.sessionID;
			}
			if (from.agent === LEAD) {
				await attach(from.id, pr, cwd, signal, null);
				return from.id;
			}
			let summaryTimer: ReturnType<typeof setTimeout> | undefined;
			const context = await Promise.race([
				ctx.session
					.generate({
						sessionID: from.id,
						prompt:
							`Summarize this conversation for a teammate who now takes over the pull request it produced: the goal, what changed, decisions and their reasons, open concerns, and anything ${user} asked for. Plain words, at most 15 lines. Reply with the summary only.`,
					})
					.then(
						(result) => result.text.trim(),
						(error) => {
							report(`summary of ${from.id} failed`, error);
							return "";
						},
					),
				new Promise<string>((resolve) => {
					summaryTimer = setTimeout(() => resolve(""), 15_000);
				}),
			]).finally(() => {
				if (summaryTimer) clearTimeout(summaryTimer);
			});
			const profile = await ctx.agent.get({ agentID: LEAD, location: { directory: cwd } });
			const lead = await ctx.session.create({
				title: `PR ${label(pr)}: ${pr.title}`,
				agent: LEAD,
				model: profile.data.model,
				location: { directory: cwd },
			});
			// Create has no archive field in OpenCode V2. Archive before tracking or waking the lead.
			// Use the authenticated API command until the installed plugin SDK exposes this field.
			try {
				await run("opencode", ["api", "patch", `/api/session/${lead.id}`, "--data", JSON.stringify({ archived: true })], HOME, signal);
			} catch (error) {
				await ctx.session.remove?.({ sessionID: lead.id }).catch(() => {});
				throw new Error(`Could not archive new PR lead ${lead.id}; no task was sent. ${error instanceof Error ? error.message : String(error)}`);
			}
			const authorWorktree = await linkedWorktree(cwd, signal);
			await attach(lead.id, pr, cwd, signal, from.id, authorWorktree);
			const campaignGrants = decodeGrants(await ctx.storage.get(`approval/campaign/${from.id}`));
			const policySection = campaignGrants.length
				? `\n\nActive verified campaign approvals:\n${campaignGrants.map((grant) => formatAttestedApproval(grant, user, label(pr))).join("\n\n")}`
				: "";
			const worktreeSection = authorWorktree
				? `\n\nParent linked worktree: ${authorWorktree}. Adopt it directly if clean and at the PR head (and record it for post-merge cleanup), instead of creating a second worktree.`
				: "";
			await sendAgent(from.id, lead.id, `You now own ${label(pr)} (${pr.url}). Follow "Taking over a PR".\n\nSummary from the parent:\n${context || "(none; read the PR description and commits)"}${worktreeSection}${policySection}`);
			return lead.id;
		}

		const review = config.features.reviewRequests ? reviewRequests(ctx, config.reviewRequests, {
			home: HOME, run, report, root, gone: (sessionID) => gone(sessionID), signal: controller.signal,
			busy: (sessionID) => { activity = undefined; return treeBusy(sessionID); },
		}) : undefined;


		const assistantFeed = config.features.assistant ? wireAssistant(ctx, { user, settings: config.assistant, home: HOME, run, report, signal: controller.signal }) : undefined;

		await ctx.tool.transform((all) => {
			all.namespace({
				name: "shepherd",
				description: "Track the pull request that the PR shepherd watches and wakes this session for",
			});
			if (review) {
				all.add(review.tool);
				all.add(review.startTool);
			}
			const editor = { add: (tool: Parameters<typeof all.add>[0]) => { if (leads) all.add(tool); } };
			editor.add({
				name: "track",
				description: "Hand a pull request to its own PR lead session. An existing lead keeps ownership.",
				input: PR_INPUT,
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const session = await ctx.session.get({ sessionID: context.sessionID });
					const pr = await view(prArgument(input), session.location.directory, context.signal);
					const lead = await handoff(await root(context.sessionID), pr, session.location.directory, context.signal);
					return {
						content:
							lead === context.sessionID
								? `Tracking ${label(pr)} in this session: ${pr.url}`
								: `PR lead session ${lead} owns ${label(pr)}. Tell ${user}. Do not work on the PR here unless ${user} asks.`,
					};
				},
			});
			editor.add({
				name: "untrack",
				description: "Stop watching a pull request. The shepherd stops by itself after a merge.",
				input: PR_INPUT,
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const session = await ctx.session.get({ sessionID: context.sessionID });
					const pr = await view(prArgument(input), session.location.directory, context.signal);
					const owner = (await watching()).find((entry) => key(entry.pr) === key(pr));
					if (owner) await (await routes()).assertRoute(context.sessionID, owner.sessionID);
					await forget(pr);
					return { content: `Stopped tracking ${label(pr)}` };
				},
			});
			editor.add({
				name: "tell_origin",
				description: "PR lead only: send the parent a question, decision, blocker, or outcome. Never a status or no-change note.",
				input: {
					type: "object",
					properties: {
						text: { type: "string", description: "The message, led by the decision or new fact" },
						kind: { type: "string", enum: ["decision", "blocker", "outcome"], description: "Use 'outcome' for merge/close completions so rapid bursts batch cleanly" },
					},
					required: ["text"],
					additionalProperties: false,
				},
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const raw: { text?: unknown; kind?: unknown } = typeof input === "object" && input !== null ? input : {};
					const text = raw.text;
					if (typeof text !== "string" || text.trim() === "") throw new Error("text must be a non-empty string");
					const kind = raw.kind === "outcome" || raw.kind === "blocker" || raw.kind === "decision" ? raw.kind : "decision";
					const entry = await ownedFor(context.sessionID);
					if (!entry) throw new Error("This session tracks no PR.");
					if (!entry.origin) throw new Error(`${label(entry.pr)} has no originating session to tell.`);
					const title = entry.pr.title.trim().replace(/[\\[\]]/g, "\\$&") || label(entry.pr);
					const escapedUrl = entry.pr.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					const cleaned = text
						.trim()
						.replace(new RegExp(`^(?:\\[[^\\n]*?\\]\\(${escapedUrl}\\)|${escapedUrl})\\s*(?:[:—–-]+\\s*)?`), "")
						.trim() || text.trim();
					if (kind === "outcome" && outcomeCoalesceMs > 0) {
						let batch = outcomeBatches.get(entry.origin);
						if (!batch) {
							batch = { items: [] };
							outcomeBatches.set(entry.origin, batch);
						}
						batch.items.push({ entry, senderSessionID: context.sessionID, title, text: cleaned });
						if (!batch.timer) {
							const originID = entry.origin;
							batch.timer = setTimeout(() => void flushOutcomes(originID), outcomeCoalesceMs);
						}
						return { content: `Queued outcome for session ${entry.origin}.` };
					}
					const sent = await tellOrigin(entry, `PR lead update for [${title}](${entry.pr.url}):\n\n${cleaned}`, context.sessionID);
					if (!sent) throw new Error(`Could not reach session ${entry.origin}; see the shepherd error log.`);
					return { content: `Sent to session ${entry.origin}.` };
				},
			});
			editor.add({
				name: "ready",
				description: "PR lead only: mark this PR ready after the advisor panel passes and optionally request reviewers in one step.",
				input: {
					type: "object",
					properties: {
						reviewers: { type: "array", items: { type: "string" }, description: "Optional GitHub reviewer logins to request after marking ready" },
					},
					additionalProperties: false,
				},
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const session = await ctx.session.get({ sessionID: context.sessionID });
					const entry = await ownedFor(context.sessionID);
					if (!entry || session.id !== entry.sessionID || session.agent !== LEAD) {
						throw new Error("Only the owning PR lead can call shepherd.ready.");
					}
					const raw: { reviewers?: unknown } = typeof input === "object" && input !== null ? input : {};
					const reviewers = Array.isArray(raw.reviewers)
						? raw.reviewers.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
						: [];
					const problems = await panel.problems(entry, session.location.directory, context.signal);
					if (problems.length) throw new Error(`Advisor panel incomplete: ${problems.join("; ")}. Finish the advisor panel first.`);
					const stateView: { isDraft?: unknown } = JSON.parse(await run("gh", ["pr", "view", entry.pr.url, "--json", "isDraft"], session.location.directory, context.signal));
					const actions: string[] = [];
					if (stateView.isDraft === true) {
						await run("gh", ["pr", "ready", entry.pr.url], session.location.directory, context.signal);
						actions.push(`Marked ${label(entry.pr)} ready`);
						const cursor = decodeCursor(await ctx.storage.get(`cursor/${key(entry.pr)}`));
						if (cursor) {
							await ctx.storage.set(`cursor/${key(entry.pr)}`, {
								...cursor,
								expected: { ...cursor.expected, isDraft: false },
								pending: cursor.pending.filter((item) => item.text !== "PR marked ready for review"),
							});
						}
					} else {
						actions.push(`${label(entry.pr)} was already ready`);
					}
					if (reviewers.length > 0) {
						await run("gh", ["pr", "edit", entry.pr.url, "--add-reviewer", reviewers.join(",")], session.location.directory, context.signal);
						actions.push(`requested reviewers: ${reviewers.join(", ")}`);
					}
					return { content: `${actions.join("; ")}.` };
				},
			});
			editor.add({
				name: "merge",
				description: "PR lead only: merge this PR with --match-head-commit after verifying the advisor panel, reviews, threads, and checks.",
				input: {
					type: "object",
					properties: {
						method: { type: "string", enum: ["squash", "rebase", "merge"], description: "Merge method; auto-detected from repo settings when omitted" },
						auto: { type: "boolean", description: "Use --auto when only pending required checks remain" },
					},
					additionalProperties: false,
				},
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const session = await ctx.session.get({ sessionID: context.sessionID });
					const entry = await ownedFor(context.sessionID);
					if (!entry || session.id !== entry.sessionID || session.agent !== LEAD) {
						throw new Error("Only the owning PR lead can call shepherd.merge.");
					}
					const raw: { method?: unknown; auto?: unknown } = typeof input === "object" && input !== null ? input : {};
					const auto = raw.auto === true;
					const [snapshot] = await snapshots([entry.pr], session.location.directory, context.signal);
					if (!snapshot) throw new Error(`GitHub returned no data for ${label(entry.pr)}.`);
					const panelProblems = await panel.problems(entry, session.location.directory, context.signal, snapshot.headOid);
					if (panelProblems.length) throw new Error(`Advisor panel incomplete: ${panelProblems.join("; ")}. Finish the advisor panel first.`);
					const problems = mergeProblems(snapshot, auto);
					if (problems.length) throw new Error(`${label(entry.pr)} is not ready: ${problems.join("; ")}.`);
					let method: "squash" | "rebase" | "merge";
					if (raw.method === "squash" || raw.method === "rebase" || raw.method === "merge") {
						method = raw.method;
					} else {
						const repo = JSON.parse(await run("gh", ["repo", "view", `${entry.pr.owner}/${entry.pr.repo}`, "--json", "squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed"], session.location.directory, context.signal).catch(() => "{}"));
						method = repo.squashMergeAllowed !== false ? "squash" : repo.rebaseMergeAllowed ? "rebase" : "merge";
					}
					const args = ["pr", "merge", entry.pr.url, `--${method}`, "--match-head-commit", snapshot.headOid, ...(auto ? ["--auto"] : [])];
					await run("gh", args, session.location.directory, context.signal);
					return { content: `${auto ? "Auto-merge enabled for" : "Merged"} ${label(entry.pr)} (--${method}, head ${snapshot.headOid.slice(0, 7)}).` };
				},
			});
			editor.add({
				name: "send",
				description: `Send an agent message to an origin or PR lead in this campaign. It is labeled as not ${users} approval.`,
				input: {
					type: "object",
					properties: { sessionID: { type: "string" }, text: { type: "string" } },
					required: ["sessionID", "text"], additionalProperties: false,
				},
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					if (typeof input !== "object" || input === null) throw new Error("Expected sessionID and text");
					const call: { sessionID?: unknown; text?: unknown } = input;
					if (typeof call.sessionID !== "string" || !call.sessionID.trim()) throw new Error("sessionID must be a non-empty string");
					if (typeof call.text !== "string" || !call.text.trim()) throw new Error("text must be a non-empty string");
					const caller = await ctx.session.get({ sessionID: context.sessionID });
					if (caller.parentID && caller.agent !== LEAD && !(await ownedFor(caller.id))) {
						throw new Error("Subagents return results to their parent directly; only top-level origins and PR leads use shepherd.send.");
					}
					await sendAgent(context.sessionID, call.sessionID.trim(), call.text.trim());
					return { content: `Sent to ${call.sessionID.trim()}.` };
				},
			});
			editor.add({
				name: "review_detail",
				description: "Read the full advisor panel report and evidence for a tracked PR in this campaign.",
				input: PR_INPUT,
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					if (context.agent === ADVISOR) throw new Error("Advisors report only to their PR lead with shepherd.review_submit.");
					const session = await ctx.session.get({ sessionID: context.sessionID });
					const pr = await view(prArgument(input), session.location.directory, context.signal);
					const entry = (await watching()).find((item) => key(item.pr) === key(pr));
					if (!entry) throw new Error(`${label(pr)} is not tracked.`);
					await (await routes()).assertRoute(context.sessionID, entry.sessionID);
					return { content: await panel.detail(entry, session.location.directory, context.signal) };
				},
			});
			editor.add({
				name: "request_next_steps",
				description: `Only when ${user} asks: send a fixed next-step reminder to a tracked PR lead, in any campaign. The lead reports to its own parent only if something changed.`,
				input: {
					type: "object",
					properties: {
						sessionID: { type: "string", description: "Tracked PR lead session ID from shepherd.status" },
						decision: { type: "boolean", description: `true when ${user} wants a held PR decided: the lead asks its parent to resume, keep holding, or close, even if nothing changed` },
					},
					required: ["sessionID"],
					additionalProperties: false,
				},
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					if (typeof input !== "object" || input === null || !("sessionID" in input) || typeof input.sessionID !== "string" || !input.sessionID.trim()) throw new Error("sessionID must be a non-empty string");
					if (Object.keys(input).some((key) => key !== "sessionID" && key !== "decision")) throw new Error("Only sessionID and decision are accepted; this tool sends a fixed reminder.");
					const raw: { decision?: unknown } = input;
					if (raw.decision !== undefined && typeof raw.decision !== "boolean") throw new Error("decision must be true or false");
					const decision = raw.decision === true;
					const sessionID = input.sessionID.trim();
					const entry = (await tracked()).find((entry) => entry.sessionID === sessionID);
					if (!entry) throw new Error("The target must be a tracked PR lead.");
					const sender = await ctx.session.get({ sessionID: context.sessionID });
					if (sender.parentID || sender.agent === LEAD || context.agent === LEAD) throw new Error(`Only a top-level non-lead session can request next steps when ${user} asks.`);
					const recipient = await ctx.session.get({ sessionID });
					if (recipient.parentID || recipient.agent !== LEAD) throw new Error("The target must be a top-level PR lead.");
					await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: "shepherd.request_next_steps", resources: [entry.pr.url], source: { type: "tool", messageID: context.messageID, id: context.id } });
					if (!statSync(recipient.location.directory, { throwIfNoEntry: false })?.isDirectory()) {
						throw new Error(`PR lead ${sessionID}'s working directory is missing: ${recipient.location.directory}. Its own parent must restore or move the session before a reminder can run. No reminder was sent.`);
					}
					// A held PR has no new event, so the normal quiet rule would keep it held forever.
					const ask = decision
						? `${user} wants this PR decided. Check the PR, then send your own parent one tell_origin decision question even if nothing changed: resume the work, keep holding it, or close it (only if the work is no longer needed or main already covers it, with evidence). Give the current state and your recommendation. An earlier failed or rejected delivery does not cancel this request: plan the question again.`
						: "Check the PR. Tell your own parent only about a new decision or material change.";
					await ctx.session.synthetic({
						id: `msg_shepherd_next_${context.messageID}_${sessionID}`,
						sessionID, delivery: "queue", resume: true,
						text: `PR shepherd next-step request from ${sender.title ?? "Untitled session"} (${sender.id}) for ${label(entry.pr)} (${entry.pr.url}). ${ask} Not approval.`,
						metadata: { source: "pr-shepherd-next-steps", senderSessionID: sender.id, senderMessageID: context.messageID, authority: "agent", ...(decision ? { decision: true } : {}) },
					});
					return {
						content: decision
							? `Decision request queued for ${label(entry.pr)}. The lead was asked to send its own parent one decision question. Check that parent for the reply.`
							: `Reminder queued for ${label(entry.pr)}. This is not a reply: the lead stays quiet if nothing changed. Check parent messages before you claim a follow-up.`,
					};
				},
			});
			if (assistantFeed) all.add({
				name: "tell_assistant",
				description: TELL_ASSISTANT_DESCRIPTION,
				input: TELL_ASSISTANT_INPUT,
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const tell = parseTell(input);
					const source = tellSource(context.agent);
					const entry = await ownedFor(context.sessionID).catch(() => undefined);
					await emitAssistantEvent(ctx.storage, { ...tell, id: randomUUID(), source, kind: "understanding_change", ...(entry ? { repo: tell.repo ?? `${entry.pr.owner}/${entry.pr.repo}`, pr: tell.pr ?? entry.pr.url } : {}) });
					return { content: "Queued for the assistant. It decides what to tell the owner." };
				},
			});
			editor.add({
				name: "approve",
				description: `Parent only: record and send ${users} plugin-verified approval to one PR, a batch, or this whole campaign.`,
				input: {
					type: "object",
					properties: {
						scope: { type: "string", enum: [...APPROVAL_SCOPES], description: "Approval scope; 'merge' includes ready and reviewers" },
						pr: { type: "string", description: "Single PR URL, number, or branch" },
						prs: { type: "array", items: { type: "string" }, description: "Batch of PR URLs, numbers, or branches" },
						campaign: { type: "boolean", description: "Apply as standing policy for all current and future PRs in this campaign" },
						reviewers: { type: "array", items: { type: "string" }, description: "Optional preferred GitHub reviewer logins" },
						note: { type: "string", description: "Optional concise scope or merge instructions" },
						messageID: { type: "string", description: "Optional explicit user or question message ID; defaults to this turn" },
						revoke: { type: "boolean", description: "Revoke active grants on the target instead of granting" },
					},
					additionalProperties: false,
				},
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const caller = await ctx.session.get({ sessionID: context.sessionID });
					if (caller.parentID || caller.agent === LEAD || context.agent === LEAD || context.agent === ADVISOR) {
						throw new Error("Only a top-level non-lead parent session can record user approvals.");
					}
					if (typeof input !== "object" || input === null) throw new Error("Expected approval arguments.");
					const raw: {
						scope?: unknown; pr?: unknown; prs?: unknown; campaign?: unknown;
						reviewers?: unknown; note?: unknown; messageID?: unknown; revoke?: unknown;
					} = input;
					const revoke = raw.revoke === true;
					if (!revoke && !isApprovalScope(raw.scope)) throw new Error(`scope must be one of ${APPROVAL_SCOPES.join(", ")}`);
					if (raw.scope !== undefined && !isApprovalScope(raw.scope)) throw new Error(`scope must be one of ${APPROVAL_SCOPES.join(", ")}`);
					const scope: ApprovalScope | undefined = isApprovalScope(raw.scope) ? raw.scope : undefined;
					const targetModes = [raw.campaign === true, typeof raw.pr === "string" && raw.pr.trim().length > 0, Array.isArray(raw.prs) && raw.prs.length > 0].filter(Boolean).length;
					if (targetModes !== 1) throw new Error("Specify exactly one of campaign: true, pr, or non-empty prs.");
					const messageID = typeof raw.messageID === "string" && raw.messageID.trim() ? raw.messageID.trim() : undefined;
					const reviewers = Array.isArray(raw.reviewers)
						? raw.reviewers.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
						: undefined;
					const note = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : undefined;
					const turn = await verifyUserTurn(caller.id, messageID, context.signal);
					const route = await routes();
					const campaignID = await route.campaign(caller.id);

					if (raw.campaign === true) {
						const storageKey = `approval/campaign/${campaignID}`;
						const leads = (await route.visible(caller.id, false)).filter((entry) => entry.sessionID !== caller.id);
						if (revoke) {
							const existing = decodeGrants(await ctx.storage.get(storageKey));
							const kept = scope ? existing.filter((item) => item.scope !== scope) : [];
							if (kept.length) await ctx.storage.set(storageKey, kept);
							else await ctx.storage.remove(storageKey);
							for (const entry of leads) {
								await sendAgent(caller.id, entry.sessionID, `Campaign approval revoked (${scope ?? "all scopes"}) per ${user}'s message ${turn.messageID}: "${turn.quote}".`);
							}
							return { content: `Revoked campaign approval (${scope ?? "all scopes"}) and notified ${leads.length} tracked lead${leads.length === 1 ? "" : "s"}.` };
						}
						const grant: ApprovalGrant = {
							id: randomUUID(),
							campaignID,
							originSessionID: caller.id,
							target: "campaign",
							scope: scope!,
							messageID: turn.messageID,
							turnKind: turn.kind,
							quote: turn.quote,
							...(reviewers?.length ? { reviewers } : {}),
							...(note ? { note } : {}),
							grantedAt: new Date().toISOString(),
						};
						const existing = decodeGrants(await ctx.storage.get(storageKey));
						await ctx.storage.set(storageKey, upsertGrant(existing, grant));
						for (const entry of leads) await sendAttestedApproval(entry.sessionID, caller.id, campaignID, grant, label(entry.pr));
						return { content: `Verified campaign ${scope} approval (${turn.messageID}) saved and sent to ${leads.length} tracked lead${leads.length === 1 ? "" : "s"}.` };
					}

					const prRefs = typeof raw.pr === "string"
						? [raw.pr.trim()]
						: (raw.prs as unknown[]).map((item) => {
							if (typeof item !== "string" || !item.trim()) throw new Error("Each entry in prs must be a non-empty string.");
							return item.trim();
						});
					const allTracked = await watching();
					const resolved: Tracked[] = [];
					for (const ref of prRefs) {
						const pr = await view(ref, caller.location.directory, context.signal);
						const entry = allTracked.find((item) => key(item.pr) === key(pr));
						if (!entry) throw new Error(`${label(pr)} is not tracked.`);
						await route.assertRoute(caller.id, entry.sessionID);
						resolved.push(entry);
					}
					for (const entry of resolved) {
						const storageKey = `approval/pr/${key(entry.pr)}`;
						if (revoke) {
							const existing = decodeGrants(await ctx.storage.get(storageKey));
							const kept = scope ? existing.filter((item) => item.scope !== scope) : [];
							if (kept.length) await ctx.storage.set(storageKey, kept);
							else await ctx.storage.remove(storageKey);
							await sendAgent(caller.id, entry.sessionID, `Approval revoked (${scope ?? "all scopes"}) for ${label(entry.pr)} per ${user}'s message ${turn.messageID}: "${turn.quote}".`);
							continue;
						}
						const grant: ApprovalGrant = {
							id: randomUUID(),
							campaignID,
							originSessionID: caller.id,
							target: key(entry.pr),
							scope: scope!,
							messageID: turn.messageID,
							turnKind: turn.kind,
							quote: turn.quote,
							...(reviewers?.length ? { reviewers } : {}),
							...(note ? { note } : {}),
							grantedAt: new Date().toISOString(),
						};
						const existing = decodeGrants(await ctx.storage.get(storageKey));
						await ctx.storage.set(storageKey, upsertGrant(existing, grant));
						await sendAttestedApproval(entry.sessionID, caller.id, campaignID, grant, label(entry.pr));
					}
					return {
						content: revoke
							? `Revoked approval (${scope ?? "all scopes"}) for ${resolved.map((entry) => label(entry.pr)).join(", ")}.`
							: `Verified ${scope} approval (${turn.messageID}) sent to ${resolved.map((entry) => label(entry.pr)).join(", ")}.`,
					};
				},
			});
			editor.add({
				name: "status",
				description: `List tracked PRs in this campaign with live lead, CI, panel, and approval state. Set all:true only when ${user} asks for every campaign.`,
				input: { type: "object", properties: { all: { type: "boolean", description: "List every campaign (inventory only)" } }, additionalProperties: false },
				options: { namespace: "shepherd", codemode: true },
				async execute(input, context) {
					const all = typeof input === "object" && input !== null && "all" in input && input.all === true;
					const route = await routes();
					const active = new Set((await tracked()).map((entry) => entry.sessionID));
					const liveActive = await run("opencode", ["api", "get", "/api/session/active"], HOME, AbortSignal.any([context.signal, AbortSignal.timeout(5_000)]))
						.then((output) => {
							const parsed: { data?: { [sessionID: string]: { type: string } } } = JSON.parse(output);
							return parsed.data ?? {};
						})
						.catch(() => ({} as { [sessionID: string]: { type: string } }));
					const formatAge = (ms: number) => {
						const mins = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
						if (mins < 60) return `${mins}m`;
						const hours = Math.floor(mins / 60);
						return hours < 48 ? `${hours}h${mins % 60 ? `${mins % 60}m` : ""}` : `${Math.floor(hours / 24)}d`;
					};
					const entries = await Promise.all(
						(await route.visible(context.sessionID, all)).filter((entry) => active.has(entry.sessionID)).map(async (entry) => {
							const [origin, leadSession, cursorRaw, grants, workspace] = await Promise.all([
								ctx.session.get({ sessionID: entry.origin ?? entry.sessionID }).catch(() => undefined),
								ctx.session.get({ sessionID: entry.sessionID }).catch(() => undefined),
								ctx.storage.get(`cursor/${key(entry.pr)}`),
								grantsFor(entry, await route.campaign(entry.sessionID).catch(() => entry.origin ?? entry.sessionID)),
								leadWorkspace(ctx, entry),
							]);
							const leadDir = leadSession?.location.directory;
							const dirOk = leadDir ? Boolean(statSync(leadDir, { throwIfNoEntry: false })?.isDirectory()) : false;
							const leadState = !leadSession
								? "session missing"
								: liveActive[entry.sessionID]
									? "busy"
									: leadSession.outcome === "interrupted"
										? "interrupted"
										: leadSession.outcome === "failed"
											? "failed (check session for error)"
										: leadSession.time?.updated
											? `idle (${formatAge(leadSession.time.updated)})`
											: "idle";
							const cursor = decodeCursor(cursorRaw);
							const ghParts: string[] = [];
							if (cursor) {
								if (cursor.details?.isDraft !== undefined) ghParts.push(cursor.details.isDraft ? "draft" : "ready");
								if (cursor.checks) ghParts.push(`CI ${cursor.checks}`);
								if (cursor.reviewDecision) ghParts.push(`review ${cursor.reviewDecision}`);
								if (cursor.openThreads) ghParts.push(`open threads ${cursor.openThreads.length}`);
								if (cursor.details?.mergeable && cursor.details.mergeable !== "MERGEABLE") ghParts.push(cursor.details.mergeable.toLowerCase());
								ghParts.push(`head ${cursor.headOid.slice(0, 7)}`);
							}
							const panelSummary = await panel.summary(entry, dirOk && leadDir ? { active: liveActive, cwd: leadDir, signal: context.signal } : undefined);
							const detail = [
								`Lead: ${leadState}; workspace ${dirOk ? "ok" : `MISSING (${leadDir ?? "unknown"})`}.`,
								...(workspace ? [
									workspace.problem ? `Workspace recovery blocked: ${workspace.problem}.`
										: workspace.state === "pending" ? `Workspace move pending to ${workspace.directory}.`
										: leadDir === workspace.directory ? `Recorded worktree verified: ${workspace.directory}.`
										: `Lead is outside its recorded worktree (${workspace.directory}).`,
								] : []),
								...(ghParts.length ? [`GitHub (cached): ${ghParts.join(", ")}.`] : []),
								`Approvals: ${summarizeGrants(grants)}.`,
								panelSummary,
							].join(" ");
							return { ...entry, originTitle: origin?.title, detail };
						}),
					);
					const heading = all ? "All campaigns (inventory only)." : "This campaign.";
					return { content: `${heading}\n\n${describe(entries)}\n\n${entries.map((entry) => `${label(entry.pr)}: ${entry.detail}`).join("\n")}` };
				},
			});
		});

		await ctx.session.hook("prompt", async (event) => {
			const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
			if (session?.agent === LEAD) {
				const entry = await ownedFor(session.id);
				if (entry) await execution.invalidate(entry);
				return;
			}
			if (!session || session.parentID || session.agent === LEAD || session.agent === ADVISOR) return;
			const quote = extractPromptText(event.prompt);
			if (!quote) return;
			await recordUserTurn({ sessionID: event.sessionID, messageID: event.messageID, kind: "user", quote, at: Date.now() });
		});

		await ctx.tool.hook("execute.after", async (event) => {
			if (event.status !== "completed" || event.tool !== "question") return;
			const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
			if (!session || session.parentID || session.agent === LEAD || session.agent === ADVISOR) return;
			const quote = extractQuestionAnswer(event.result);
			if (!quote) return;
			await recordUserTurn({ sessionID: event.sessionID, messageID: event.messageID, kind: "question", quote, at: Date.now() });
		});

		await ctx.tool.hook("execute.after", async (event) => {
			if (event.status !== "completed" || event.tool !== "shell") return;
			const command = typeof event.input === "object" && event.input !== null && "command" in event.input ? event.input.command : undefined;
			if (typeof command !== "string") return;
			const content = event.result.content ?? [];
			const output =
				typeof content === "string"
					? content
					: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			const url = createdPullRequest(command, output);
			if (!url || !leads) return;
			try {
				const sessionID = await root(event.sessionID);
				if (await trackedFor(sessionID)) return;
				const session = await ctx.session.get({ sessionID });
				const signal = AbortSignal.timeout(90_000);
				const pr = await view(url, session.location.directory, signal);
				const lead = await handoff(sessionID, pr, session.location.directory, signal);
				if (lead === sessionID) return;
				const note = `PR shepherd: new PR lead session ${lead} owns ${label(pr)}. Tell ${user}. Do not work on the PR here unless ${user} asks.`;
				event.result = {
					...event.result,
					content: typeof content === "string" ? `${content}\n\n${note}` : [...content, { type: "text", text: note }],
				};
			} catch (error) {
				report(`could not take over ${url}`, error);
			}
		});

		// Confirm our own writes in GitHub. Never infer ownership from the GitHub account:
		// The user and the lead use the same login.
		await ctx.tool.hook("execute.after", async (event) => {
			if (event.tool !== "shell" || event.status !== "completed" || event.result.metadata?.exit !== 0) return;
			const command = typeof event.input === "object" && event.input !== null && "command" in event.input ? event.input.command : undefined;
			if (typeof command !== "string") return;
			const parts = segments(command).map(words);
			const pushes = parts.some((part) => part[0] === "git" && part[1] === "push");
			const changes = parts.filter((part) => part[0] === "gh" && part[1] === "pr" && ["ready", "convert", "merge"].includes(part[2]));
			const resolutions = parts.filter((part) => part[0] === "gh" && part[1] === "api")
				.flatMap((part) => [...part.join(" ").matchAll(/\bresolveReviewThread\s*\(\s*input\s*:\s*\{\s*threadId\s*:\s*"([^"]+)"/g)].map((match) => match[1]));
			if (!pushes && changes.length === 0 && resolutions.length === 0) return;
			const entry = await trackedFor(event.sessionID);
			if (!entry) return;
			try {
				await serial("pr-shepherd:observations", async () => {
					const session = await ctx.session.get({ sessionID: event.sessionID });
					const signal = AbortSignal.timeout(60_000);
					const [snapshot] = await snapshots([entry.pr], HOME, signal);
					if (!snapshot) return;
					const cursor = decodeCursor(await ctx.storage.get(`cursor/${key(entry.pr)}`));
					if (!cursor) return;
					const expected = { ...cursor.expected };
					if (pushes) {
						const local = (await run("git", ["rev-parse", "HEAD"], session.location.directory, signal)).trim();
						if (local === snapshot.headOid) expected.headOid = local;
					}
					for (const part of changes) {
						const target = part[3];
						const at = part.findIndex((word) => word === "-R" || word === "--repo");
						const repo = at !== -1 ? part[at + 1] : part.find((word) => word.startsWith("--repo="))?.slice("--repo=".length);
						if (repo && repo.toLowerCase() !== `${entry.pr.owner}/${entry.pr.repo}`.toLowerCase()) continue;
						if (target !== entry.pr.url && target !== String(entry.pr.number)) continue;
						if (part[2] === "ready" && snapshot.isDraft === false) expected.isDraft = false;
						if (part[2] === "convert" && part.includes("--draft") && snapshot.isDraft) expected.isDraft = true;
						if (part[2] === "merge" && part.includes("--disable-auto") && snapshot.autoMerge === false) expected.autoMerge = false;
					}
					if (resolutions.length > 0) expected.resolvedThreads = [
						...(expected.resolvedThreads ?? []),
						...resolutions.filter((id) => snapshot.threads.some((thread) => thread.id === id && thread.resolved)),
					];
					const own = new Set([
						...(expected.headOid ? [`PR head changed to ${expected.headOid.slice(0, 7)}`] : []),
						...(expected.isDraft !== undefined ? [expected.isDraft ? "PR changed to draft" : "PR marked ready for review"] : []),
						...(expected.autoMerge === false ? ["auto-merge disabled"] : []),
					]);
					await ctx.storage.set(`cursor/${key(entry.pr)}`, {
						...cursor, expected,
						pending: cursor.pending.filter((item) => !own.has(item.text) && !(item.threadIds?.length && item.threadIds.every((id) => expected.resolvedThreads?.includes(id)))),
					});
				});
			} catch (error) { report("could not confirm the lead's GitHub action", error); }
		});

		// Reject calls from older tool snapshots too, including nested Code Mode calls.
		await ctx.tool.hook("execute.before", async (event) => {
			review?.before(event);
			if (event.agent === ADVISOR && ["shepherd_tell_origin", "shepherd_send", "shepherd_track", "shepherd_untrack", "shepherd_review_detail", "shepherd_approve", "shepherd_ready", "shepherd_merge"].includes(event.tool)) throw new ToolError({ message: "Advisors report only to their PR lead with shepherd.review_submit." });
			if (event.tool === "shepherd_approve" && (event.agent === LEAD || await ownedFor(event.sessionID))) throw new ToolError({ message: "Only a top-level non-lead parent session can record user approvals." });
			if (event.tool === "shepherd_ask" || (event.tool === "question" && (event.agent === LEAD || event.agent === ADVISOR || await ownedFor(event.sessionID)))) throw new ToolError({ message: "Do not ask the user. Send the question to the parent with shepherd.tell_origin." });
			try { await execution.before(event); }
			catch (error) { throw new ToolError({ message: error instanceof Error ? error.message : String(error) }); }
			const command = event.tool === "shell" && typeof event.input === "object" && event.input !== null && "command" in event.input ? event.input.command : undefined;
			if (event.tool !== INBOX_TOOL && !(typeof command === "string" && inboxCommand(command))) return;
			throw new ToolError({ message: INBOX_BLOCKED });
		});
		await ctx.tool.hook("execute.after", (event) => execution.after(event));

		// Agent files hold each role's rules. Origins get short routing rules;
		// the lead's own children get one line.
		async function channelContext(event: SessionContext) {
			delete event.tools[INBOX_TOOL];
			if (![LEAD, PLANNER, ADVISOR, "pr-reviewer"].includes(event.agent)) delete event.tools.shepherd_tell_assistant;
			if (AUTOMATED.includes(event.agent)) delete event.tools.shepherd_review_request_start;
			if (assistantFeed && event.agent === ASSISTANT) {
				for (const name of Object.keys(event.tools)) if (name.startsWith("shepherd_")) delete event.tools[name];
				if (owner) event.system.push({ type: "text", text: `The user is ${owner}.` });
				return;
			}
			if (await review?.context(event)) return;
			if (owner && [LEAD, ADVISOR, PLANNER].includes(event.agent)) event.system.push({ type: "text", text: `The user is ${owner}.` });
			if (event.agent === ADVISOR) {
				delete event.tools.question;
				for (const name of ["shepherd_review_plan", "shepherd_review_recovery", "shepherd_review_status", "shepherd_review_finish", "shepherd_review_detail", "shepherd_tell_origin", "shepherd_send", "shepherd_track", "shepherd_untrack", "shepherd_approve", "shepherd_ready", "shepherd_merge", "shepherd_work_plan", "shepherd_work_status", "shepherd_work_stop"]) delete event.tools[name];
			}
			const owned = await ownedFor(event.sessionID);
			if (owned?.sessionID === event.sessionID && event.agent === LEAD && !await execution.enabled(owned)) await execution.enable(owned);
			if (event.agent === PLANNER) {
				for (const name of ["question", "subagent", "patch", "edit", "write", "shepherd_tell_origin", "shepherd_send", "shepherd_track", "shepherd_untrack", "shepherd_approve", "shepherd_ready", "shepherd_merge", "shepherd_review_submit", "shepherd_review_assignment", "shepherd_work_stop"]) delete event.tools[name];
			} else {
				delete event.tools.shepherd_work_plan;
				if (owned && event.sessionID === owned.sessionID && await execution.enabled(owned)) {
					delete event.tools.shepherd_review_plan;
					delete event.tools.shepherd_review_finish;
				}
			}
			if (event.agent !== LEAD && !owned) {
				if (event.agent === ADVISOR) return;
				delete event.tools.shepherd_ready;
				delete event.tools.shepherd_merge;
				const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
				if (leads && session && !session.parentID) event.system.push({ type: "text", text: originRules(owner ?? "the user") });
				else if (session?.parentID) {
					delete event.tools.shepherd_send;
					delete event.tools.shepherd_approve;
				}
				return;
			}
			delete event.tools.question;
			delete event.tools.shepherd_ask;
			delete event.tools.shepherd_approve;
			if (owned && owned.sessionID !== event.sessionID && event.agent !== ADVISOR) event.system.push({ type: "text", text: SUBAGENT_RULE });
		}
		await ctx.session.hook("context", channelContext);
		await ctx.session.hook("generate", channelContext);

		await ctx.permission.hook("evaluate", async (event) => {
			if (await review?.guard(event)) return;
			if (event.effect === "ask" && (event.agent === LEAD || await ownedFor(event.sessionID))) {
				event.effect = "deny";
				event.message = "PR leads do not ask the user. Send this blocker to the parent with shepherd.tell_origin; do not bypass it.";
				return;
			}
			if (event.action !== "shell" || event.effect === "deny") return;
			if (event.resources.some(inboxCommand)) {
				event.effect = "deny";
				event.message = INBOX_BLOCKED;
				return;
			}
			if (event.resources.some(directSessionWrite)) {
				event.effect = "deny";
				event.message = "PR shepherd routing guard: use shepherd.send or shepherd.tell_origin, not session API writes.";
				return;
			}
			if (!leads) return;
			const commands = event.resources.flatMap((resource) => segments(expandSimpleVars(resource)));
			const ready = commands.flatMap((command) => {
				const request = readyCommand(command);
				return request ? [request] : [];
			});
			const readiedInCommand = new Set<string>();
			for (const request of ready) {
				if (request.type === "api") {
					event.effect = "deny";
					event.message = "PR shepherd advisor panel guard: mark ready with `gh pr ready <PR URL>`, not through the API.";
					return;
				}
				try {
					const session = await ctx.session.get({ sessionID: event.sessionID });
					const signal = AbortSignal.timeout(30_000);
					const target = prTarget(request.pr, request.repo) ?? request.pr;
					const args = ["pr", "view", ...(target ? [target] : []), ...(request.repo ? ["--repo", request.repo] : []), "--json", "url,title"];
					const pr = parsePullRequest(await run("gh", args, session.location.directory, signal));
					const entry = (await watching()).find((entry) => key(entry.pr) === key(pr));
					if (entry) {
						const problems = await panel.problems(entry, session.location.directory, signal);
						if (problems.length) {
							event.effect = "deny";
							event.message = `PR shepherd advisor panel guard: ${problems.join("; ")}. Finish the advisor panel first.`;
							return;
						}
					}
					readiedInCommand.add(pr.url);
				} catch (error) {
					event.effect = "deny";
					event.message = `PR shepherd advisor panel guard: could not verify readiness: ${error instanceof Error ? error.message : String(error)}`;
					return;
				}
			}
			const requests = commands.flatMap((resource) => {
				const request = reviewerCommand(resource);
				return request ? [request] : [];
			});
			const block = (reason: string) => {
				event.effect = "deny";
				event.message = `PR shepherd reviewer guard: ${reason}`;
			};
			for (const request of requests) {
				if (request.type === "draft-create") {
					return block("open the draft PR without reviewers. Request them only after you mark the PR ready with `gh pr ready <PR URL>`.");
				}
				if (request.type === "api") return block("request reviewers with `gh pr edit <PR URL> --add-reviewer <login>`, not through the API.");
				try {
					const session = await ctx.session.get({ sessionID: event.sessionID });
					const target = prTarget(request.pr, request.repo) ?? request.pr ?? "";
					const signal = AbortSignal.timeout(30_000);
					const args = ["pr", "view", ...(target ? [target] : []), "--json", "url,isDraft"];
					const view: { url?: unknown; isDraft?: unknown } = JSON.parse(await run("gh", args, session.location.directory, signal));
					if (view.isDraft === true && !readiedInCommand.has(String(view.url))) {
						return block(`${String(view.url)} is a draft. Mark it ready first with \`gh pr ready ${String(view.url)}\`, then request reviewers.`);
					}
					const entry = (await watching()).find((entry) => entry.pr.url === view.url);
					if (entry) {
						const problems = await panel.problems(entry, session.location.directory, signal);
						if (problems.length) return block(`advisor panel incomplete: ${problems.join("; ")}. Finish the advisor panel first.`);
					}
				} catch (error) {
					return block(`could not check whether the PR is a draft, so the request is blocked: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const merges = commands.flatMap((resource) => {
				const merge = mergeCommand(resource);
				return merge ? [merge] : [];
			});
			if (merges.length === 0) return;
			const deny = (reason: string) => {
				event.effect = "deny";
				event.message = `PR shepherd merge guard: ${reason}`;
			};
			try {
				const callerTracked = await trackedFor(event.sessionID);
				for (const merge of merges) {
					if (merge.type === "other-merge") {
						if (callerTracked) return deny("merge with `gh pr merge <PR URL>`, not through the API.");
						continue;
					}
					const target = prTarget(merge.pr, merge.repo);
					if (!target) {
						if (callerTracked) return deny("pass the full PR URL, for example `gh pr merge https://github.com/o/r/pull/1 --squash`.");
						continue;
					}
					const session = await ctx.session.get({ sessionID: event.sessionID });
					const signal = AbortSignal.timeout(30_000);
					const pr = await view(target, session.location.directory, signal);
					const entry = (await watching()).find((entry) => key(entry.pr) === key(pr));
					if (!entry && !callerTracked) continue;
					const [snapshot] = await snapshots([pr], session.location.directory, signal);
					if (entry) {
						const problems = await panel.problems(entry, session.location.directory, signal, snapshot?.headOid);
						if (problems.length) return deny(`advisor panel incomplete: ${problems.join("; ")}. Finish the advisor panel first.`);
					}
					const problems = snapshot ? mergeProblems(snapshot, merge.auto) : ["GitHub returned no data for this PR"];
					if (entry && snapshot && merge.head !== snapshot.headOid) problems.push(`advisor panel requires --match-head-commit ${snapshot.headOid} so GitHub cannot merge an unreviewed head`);
					if (problems.length > 0) return deny(`${label(pr)} is not ready: ${problems.join("; ")}.`);
				}
			} catch (error) {
				deny(`could not check the PR, so the merge is blocked: ${error instanceof Error ? error.message : String(error)}`);
			}
		});

		// Parent contact is explicit. GitHub polling never calls this helper.
		async function tellOrigin(entry: Tracked, text: string, senderSessionID = entry.sessionID): Promise<boolean> {
			if (!entry.origin || entry.origin === entry.sessionID) return false;
			try {
				await sendAgent(senderSessionID, entry.origin, text);
				return true;
			} catch (error) {
				report(`could not tell origin ${entry.origin} about ${label(entry.pr)}`, error);
				return false;
			}
		}

		const gone = (sessionID: string) => ctx.session.get({ sessionID }).then(() => false, missing);
		// Leads woken during this poll. The busy list is read once per poll, so it cannot show them.
		const woken = new Set<string>();
		let activity: Promise<{ [sessionID: string]: { type: string } }> | undefined;
		function readActiveSessions(signal: AbortSignal) {
			// This installed plugin SDK does not expose session.active. Use the authenticated API.
			return run("opencode", ["api", "get", "/api/session/active"], HOME, AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
				.then((output) => {
					const result: { data?: { [sessionID: string]: { type: string } } } = JSON.parse(output);
					if (!result.data) throw new Error("OpenCode returned no session activity data");
					return result.data;
				});
		}
		function activeSessions() {
			return activity ??= readActiveSessions(controller.signal);
		}

		// A lead or planner turn that ended on a provider error lost the message that woke it.
		// Retry once per failure when the provider should answer again. Tell the origin when retries run out.
		async function retryProviderFailure(entry: Tracked): Promise<boolean> {
			const name = `retry/${key(entry.pr)}`;
			const lead = await ctx.session.get({ sessionID: entry.sessionID });
			if (lead.agent !== LEAD || lead.outcome === "interrupted" || !statSync(lead.location.directory, { throwIfNoEntry: false })?.isDirectory()) return false;
			let subject = lead.outcome === "failed" ? entry.sessionID : undefined;
			if (!subject) {
				const planner = await execution.planner(entry);
				if (planner && (await ctx.session.get({ sessionID: planner })).outcome === "failed") subject = planner;
			}
			const previous = decodeRetry(await ctx.storage.get(name));
			if (!subject) {
				if (previous) await ctx.storage.remove(name);
				return false;
			}
			if (await treeBusy(entry.sessionID)) return false;
			const failure = parseProviderFailure(await run("opencode", ["api", "get", idlePath(subject)], HOME, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])));
			if (!failure) return false;
			const decision = decideRetry(previous, failure, Date.now());
			const who = subject === entry.sessionID ? "the lead" : `its planner ${subject}`;
			if (decision.action === "escalate") {
				await ctx.storage.set(name, decision.state);
				const title = entry.pr.title.trim().replace(/[\\[\]]/g, "\\$&") || label(entry.pr);
				await tellOrigin(entry, `PR lead blocker for [${title}](${entry.pr.url}): ${who} failed again on a provider error after ${decision.state.attempts} retries (latest: ${shortError(failure)}). The shepherd stopped retrying. Change the model or provider, then ask the lead to resume.`);
				return false;
			}
			if (decision.action !== "retry") {
				if (JSON.stringify(previous) !== JSON.stringify(decision.state)) await ctx.storage.set(name, decision.state);
				return false;
			}
			const hours = Math.round((Date.now() - decision.state.since) / 3_600_000);
			const outage = hours >= 1 ? ` Work has been stopped for at least ${hours} hour${hours === 1 ? "" : "s"}, so GitHub events and parent messages from that time may be unhandled.` : "";
			const resume = subject === entry.sessionID
				? "Read fresh PR state with gh and shepherd_work_status, then continue what the failed turn was doing."
				: "Resume the planner with the subagent tool and the same sessionID, give it fresh facts, and follow its plan.";
			await ctx.session.synthetic({
				id: `msg_shepherd_retry_${createHash("sha256").update(JSON.stringify([entry.sessionID, subject, failure.at])).digest("hex")}`,
				sessionID: entry.sessionID,
				text: `PR shepherd: ${subject === entry.sessionID ? "your last turn" : `your persistent planner (${subject})`} failed at ${new Date(failure.at).toISOString()} with a provider error (${shortError(failure)}). The provider should answer again, so this is retry ${decision.attempt}.${outage} ${resume} Not approval; keep all pauses and scope limits.`,
				delivery: "queue",
				resume: true,
				metadata: { source: "pr-shepherd-provider-retry", authority: "observation" },
			});
			await ctx.storage.set(name, decision.state);
			return true;
		}

		async function poll(entries: readonly Tracked[]) {
			if (entries.length === 0) return;
			activity = undefined;
			woken.clear();
			let results: (Snapshot | undefined)[];
			try {
				results = await snapshots(entries.map((entry) => entry.pr), HOME, controller.signal);
			} catch (error) {
				if (controller.signal.aborted) return;
				report("GitHub polling failed", error);
				results = entries.map(() => undefined);
			}
			for (const [index, entry] of entries.entries()) {
				const snapshot = results[index];
				try {
					if (snapshot) {
						await ctx.storage.remove(`monitor/${key(entry.pr)}`);
						await pulse(entry, snapshot);
						if (!woken.has(entry.sessionID) && await retryProviderFailure(entry).catch((error) => { report(`could not retry ${label(entry.pr)}`, error); return false; })) woken.add(entry.sessionID);
						if (snapshot.state === "OPEN" && snapshot.baseOid && !woken.has(entry.sessionID)) {
							await panel.recover(entry, { head: snapshot.headOid, base: snapshot.baseOid }, activeSessions, controller.signal, async (stalled, message) => {
								const title = stalled.pr.title.trim().replace(/[\\[\]]/g, "\\$&") || label(stalled.pr);
								await tellOrigin(stalled, `PR lead stall alert for [${title}](${stalled.pr.url}):\n\n${message}`);
							});
						}
					} else await monitoringFailure(entry);
				} catch (error) {
					report(`${label(entry.pr)} failed`, error);
				}
			}
		}

		async function monitoringFailure(entry: Tracked) {
			const name = `monitor/${key(entry.pr)}`;
			const value = await ctx.storage.get(name);
			const failures = typeof value === "number" ? value + 1 : 1;
			const cursor = decodeCursor(await ctx.storage.get(`cursor/${key(entry.pr)}`));
			if (failures === 3 && cursor) {
				const item = { text: "GitHub monitoring failed for three consecutive polls. Check GitHub access and the shepherd error log; PR state is unknown.", url: null };
				if (!cursor.pending.some((old) => old.text === item.text)) cursor.pending.push(item);
				await ctx.storage.set(`cursor/${key(entry.pr)}`, cursor);
			}
			await ctx.storage.set(name, failures);
			if (cursor) await deliver(entry, cursor);
		}

		async function treeBusy(sessionID: string): Promise<boolean> {
			const busy = await activeSessions();
			if (busy[sessionID]) return true;
			for (const id of Object.keys(busy)) {
				const top = await root(id).catch(() => undefined);
				if (top === sessionID) return true;
			}
			return false;
		}

		async function deliver(entry: Tracked, cursor: Cursor): Promise<Cursor> {
			const prKey = key(entry.pr);
			let next = cursor;
			await ctx.storage.set(`cursor/${prKey}`, next);
			if ((next.pending.length > 0 || next.delivery) && await treeBusy(entry.sessionID)) return next;
			if (!next.delivery && next.pending.length > 0) {
				next = { ...next, pending: [], delivery: { id: `msg_shepherd_${randomUUID().replaceAll("-", "")}`, text: digest(label(entry.pr), entry.pr.url, next.pending) } };
				await ctx.storage.set(`cursor/${prKey}`, next);
			}
			if (next.delivery) {
				woken.add(entry.sessionID);
				await ctx.session.synthetic({
					id: next.delivery.id,
					sessionID: entry.sessionID,
					text: next.delivery.text,
					delivery: "queue",
					metadata: { source: PULSE_SOURCE, authority: "observation" },
					resume: true,
				});
				const { delivery, ...saved } = next;
				next = saved;
				await ctx.storage.set(`cursor/${prKey}`, next);
			}
			return next;
		}

		async function pulse(entry: Tracked, snapshot: Snapshot) {
			const prKey = key(entry.pr);
			const cursor = decodeCursor(await ctx.storage.get(`cursor/${prKey}`));
			if (!cursor) {
				await ctx.storage.set(`cursor/${prKey}`, baseline(snapshot));
				return;
			}
			const result = step(cursor, snapshot, Date.now());
			if (JSON.stringify(result.deliver) !== JSON.stringify(cursor.pending)) await execution.invalidate(entry);
			const next = await deliver(entry, { ...result.cursor, pending: result.deliver });
			if (snapshot.state === "OPEN") {
				if (await ctx.storage.get(`closed/${prKey}`)) {
					await ctx.storage.set(`${TRACKED}${prKey}`, entry);
					await ctx.storage.remove(`closed/${prKey}`);
				}
			} else if (next.pending.length === 0 && !next.delivery) {
				// Only the lead hears GitHub observations. It reports one completion after cleanup.
				if (snapshot.state === "MERGED") return forget(entry.pr, true);
				await ctx.storage.set(`route/${entry.sessionID}`, entry);
				await ctx.storage.set(`closed/${prKey}`, entry);
				await ctx.storage.remove(`${TRACKED}${prKey}`);
			}
		}

		// One pulse of the poller. The poller needs nothing else to run, so a failed step for one
		// PR cannot stop GitHub polling for the others.
		async function coordinate() {
			await ctx.storage.set("pulse", Date.now());
			const live: Tracked[] = [];
			for (const entry of leads ? await watching() : []) {
				try {
					if (await gone(entry.sessionID)) {
						await forget(entry.pr);
						continue;
					}
				} catch (error) {
					report(`could not stop tracking ${label(entry.pr)}`, error);
					continue;
				}
				live.push(entry);
			}
			await serial("pr-shepherd:observations", () => poll(live));
			await assistantFeed?.pulse().catch((error) => report("assistant pulse failed", error));
			await ctx.storage.set("last-poll", Date.now());
		}

		let running = false;
		async function tick() {
			if (running) return;
			running = true;
			try {
				if (coordinator) await coordinate();
				else if (review || assistantFeed || (await watching()).length > 0) await ensurePoller(controller.signal);
			} catch (error) {
				if (!controller.signal.aborted) report(coordinator ? "pulse failed" : "could not wake the poller", error);
			} finally {
				running = false;
			}
		}

		// Review requests need no tracked PR, and a slow clone must not delay the PR pulse.
		let reviewing = false;
		async function reviewTick() {
			if (!review || !coordinator || reviewing) return;
			reviewing = true;
			try {
				await review.pulse();
			} catch (error) {
				if (!controller.signal.aborted) report("review request pulse failed", error);
			} finally {
				reviewing = false;
			}
		}

		const timer = setInterval(() => void tick(), POLL_MS);
		const reviewTimer = review && coordinator ? setInterval(() => void reviewTick(), config.reviewRequests.pollMs) : undefined;
		void tick();
		void reviewTick();
		return async () => {
			clearInterval(timer);
			clearInterval(reviewTimer);
			for (const originID of [...outcomeBatches.keys()]) await flushOutcomes(originID);
			controller.abort();
		};
	},
});
