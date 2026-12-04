// Connects the assistant to the plugin context: the local OpenCode API, Git, and session calls.
import { homedir } from "node:os";
import type { Plugin } from "@opencode/plugin";
import { ASSISTANT } from "./assistant";
import { assistant } from "./assistant-run";
import type { AssistantSettings } from "./settings";

type Run = (command: string, args: readonly string[], cwd: string, signal: AbortSignal) => Promise<string>;

const REMOTE = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\s*$/;

export function parseRemote(output: string): string | undefined {
	const match = REMOTE.exec(output.trim());
	return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

export function wireAssistant(ctx: Plugin.Context, input: { user: string; settings: AssistantSettings; home: string; run: Run; report: (message: string, error: unknown) => void; signal: AbortSignal }) {
	const repos = new Map<string, string | undefined>();
	const limit = () => AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]);
	return assistant({
		storage: ctx.storage,
		settings: input.settings,
		user: input.user,
		now: Date.now,
		// Read-only. This installed plugin SDK has no call to list sessions or read their changed files.
		api: (path) => input.run("opencode", ["api", "get", path], input.home, limit()),
		async repoOf(directory) {
			if (repos.has(directory)) return repos.get(directory);
			const repo = await input.run("git", ["-C", directory, "remote", "get-url", "origin"], input.home, limit()).then(parseRemote, () => undefined);
			// Remember only a hit. A folder that is not a clone yet may become one.
			if (repo) repos.set(directory, repo);
			return repo;
		},
		sessions: {
			async get(sessionID) {
				return { archived: (await ctx.session.get({ sessionID })).time.archived !== undefined };
			},
			missing: (error) => typeof error === "object" && error !== null && "_tag" in error && error._tag === "Session.NotFoundError",
			async create() {
				return (await ctx.session.create({ title: "Assistant", agent: ASSISTANT, location: { directory: homedir() } })).id;
			},
			async unarchive(sessionID) {
				await input.run("opencode", ["api", "patch", `/api/session/${sessionID}`, "--data", JSON.stringify({ archived: false })], input.home, limit());
			},
			async send({ id, sessionID, text, metadata }) {
				await ctx.session.synthetic({ id, sessionID, text, metadata, delivery: "queue", resume: true });
			},
		},
		report: input.report,
	});
}
