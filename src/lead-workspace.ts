import { isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { exec } from "./command";
import type { Tracked } from "./core";
import { serial } from "./lock";
import type { Worktree } from "./workspace";

type Workspace = Worktree & { state: "pending" | "recovered" | "blocked"; problem?: string };
const storageKey = (entry: Tracked) => `execution/${entry.sessionID}/workspace`;
const lock = (entry: Tracked) => `pr-shepherd:execution:${entry.sessionID}`;

export async function leadWorkspace(ctx: Plugin.Context, entry: Tracked): Promise<Workspace | undefined> {
	const raw = await ctx.storage.get(storageKey(entry)) as Partial<Workspace> | undefined;
	if (raw === undefined) return;
	if (!raw || typeof raw.directory !== "string" || !isAbsolute(raw.directory) ||
		typeof raw.gitDir !== "string" || !isAbsolute(raw.gitDir) ||
		(raw.state !== "pending" && raw.state !== "recovered" && raw.state !== "blocked") ||
		(raw.problem !== undefined && typeof raw.problem !== "string")) throw new Error("Invalid recorded lead worktree");
	return raw as Workspace;
}

export async function openHead(entry: Tracked, cwd: string, signal: AbortSignal): Promise<string> {
	const result = await exec("gh", ["pr", "view", entry.pr.url, "--json", "state,headRefOid"], cwd, signal);
	if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read PR freshness");
	const raw: { state?: unknown; headRefOid?: unknown } = JSON.parse(result.stdout);
	if (raw.state !== "OPEN") throw new Error("Only an open PR can adopt or recover a worktree");
	if (typeof raw.headRefOid !== "string" || !/^[a-f0-9]{40}$/.test(raw.headRefOid)) throw new Error("GitHub returned an invalid PR head");
	return raw.headRefOid;
}

export async function registerLeadWorkspace(
	ctx: Plugin.Context,
	ownedFor: (id: string) => Promise<Tracked | undefined>,
	verify: (entry: Tracked, directory: string, head: string, signal: AbortSignal) => Promise<Worktree>,
	readHead = openHead,
) {
	async function owningLead(sessionID: string) {
		const [entry, lead] = await Promise.all([ownedFor(sessionID), ctx.session.get({ sessionID })]);
		if (!entry || lead.id !== entry.sessionID || lead.agent !== "pr-lead" || lead.fork) throw new Error("Only the owning lead can manage its worktree");
		return { entry, lead };
	}
	async function checkedWorktree(entry: Tracked, cwd: string, directory: string, signal: AbortSignal) {
		const head = await readHead(entry, cwd, signal);
		const checked = await verify(entry, directory, head, signal);
		if (head !== await readHead(entry, cwd, signal)) throw new Error("PR head changed during worktree verification");
		return checked;
	}
	async function record(entry: Tracked, cwd: string, target: Worktree): Promise<Workspace> {
		if (cwd === target.directory) {
			const workspace = { ...target, state: "recovered" as const };
			await ctx.storage.set(storageKey(entry), workspace);
			return workspace;
		}
		const pending = { ...target, state: "pending" as const };
		await ctx.storage.set(storageKey(entry), pending);
		try {
			await ctx.session.move({ sessionID: entry.sessionID, directory: target.directory, delivery: "steer" });
		} catch (error) {
			const problem = `Worktree move failed: ${error instanceof Error ? error.message : String(error)}`;
			await ctx.storage.set(storageKey(entry), { ...target, state: "blocked", problem });
			throw new Error(problem);
		}
		return pending;
	}
	await ctx.tool.transform((editor) => {
		editor.add({
			name: "worktree_adopt", description: "Lead only: verify and adopt an existing clean linked Git worktree at the open PR head. Call shepherd_worktree_status after the move boundary.",
			input: { type: "object", properties: { directory: { type: "string", minLength: 1, maxLength: 24_000 } }, required: ["directory"], additionalProperties: false },
			options: { namespace: "shepherd", codemode: false },
			async execute(input, context) {
				const { entry, lead } = await owningLead(context.sessionID);
				const { directory } = input as { directory: string };
				if (!isAbsolute(directory)) throw new Error("Use an absolute worktree directory");
				return serial(lock(entry), async () => {
					if (await leadWorkspace(ctx, entry)) throw new Error("This lead already has a recorded worktree");
					const cwd = lead.location.directory;
					const checked = await checkedWorktree(entry, cwd, directory, context.signal);
					const workspace = await record(entry, cwd, checked);
					return { content: workspace.state === "pending"
						? "Worktree move requested. Call shepherd_worktree_status after the move boundary before running destination tools."
						: "Worktree verified and recorded." };
				});
			},
		});
		editor.add({
			name: "worktree_status", description: "Lead only: check or recover the recorded worktree. Returns the lead directory and workspace state as JSON.",
			input: { type: "object", properties: {}, additionalProperties: false },
			options: { namespace: "shepherd", codemode: false },
			async execute(_input, context) {
				const { entry } = await owningLead(context.sessionID);
				return serial(lock(entry), async () => {
					const cwd = (await ctx.session.get({ sessionID: entry.sessionID })).location.directory;
					let target = await leadWorkspace(ctx, entry);
					if (target && (cwd === target.directory ? target.state !== "recovered" : target.state === "recovered")) {
						try {
							const checked = await checkedWorktree(entry, cwd, target.directory, context.signal);
							if (checked.directory !== target.directory || checked.gitDir !== target.gitDir) throw new Error("Recorded worktree identity changed");
							target = await record(entry, cwd, checked);
						} catch (error) {
							target = { ...target, state: "blocked", problem: error instanceof Error ? error.message : String(error) };
							await ctx.storage.set(storageKey(entry), target);
						}
					}
					return { content: JSON.stringify({ leadDirectory: cwd, workspace: target ?? null }) };
				});
			},
		});
	});
}
