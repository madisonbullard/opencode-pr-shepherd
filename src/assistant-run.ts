// The assistant at work: read recent OpenCode sessions, judge the inbox, and message the one
// long-running assistant session. The rules are in assistant.ts.
import { AUTOMATED, BATCH_LIMIT, batchID, batchText, decodeRepos, localDay, plan, workModel, type Judged, type Repos, type WorkModel, type WorkSession } from "./assistant";
import { ASSISTANT_INBOX, decodeAssistantEvent, type AssistantEvent } from "./assistant-events";
import type { AssistantSettings } from "./settings";

export const SESSION_KEY = "assistant/session";
export const MODEL_KEY = "assistant/work-model";
export const STATE_KEY = "assistant/state";
const WORK_KEY = "assistant/work/";
const DAY = 86_400_000;
const SESSION_PAGE = 100;
const SESSION_PAGES = 8;
const MESSAGE_PAGE = 100;
// Without events to judge, the work model is rebuilt this often. With events, it is rebuilt each pulse.
const MODEL_MS = 300_000;
// A rebuild reads the changed files of at most this many sessions. Older work fills in over later rebuilds.
const REFRESH_BUDGET = 10;
const MAX_PATHS = 200;
// A message in progress can gain changed files after its first save. Read this far back again.
const OVERLAP_MS = 600_000;

type Storage = {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<unknown>;
	remove(key: string): Promise<unknown>;
	scan(input: { prefix: string; after?: string; limit?: number }): Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>;
};

export type Sessions = {
	get(sessionID: string): Promise<{ archived: boolean }>;
	missing(error: unknown): boolean;
	create(): Promise<string>;
	unarchive(sessionID: string): Promise<void>;
	send(input: { id: string; sessionID: string; text: string; metadata: { source: string; label: string } }): Promise<void>;
};

export type Deps = {
	storage: Storage;
	settings: AssistantSettings;
	user: string;
	now(): number;
	// Read-only GET call to the local OpenCode server. Returns the response body.
	api(path: string): Promise<string>;
	repoOf(directory: string): Promise<string | undefined>;
	sessions: Sessions;
	report(message: string, error: unknown): void;
};

type ApiSession = { id: string; agent?: string; time: { updated: number }; title?: string; location: { directory: string } };
type Page<T> = { items: T[]; next?: string };

export function parseSessions(output: string): Page<ApiSession> {
	const result: { data?: { id?: unknown; agent?: unknown; title?: unknown; time?: { updated?: unknown }; location?: { directory?: unknown } }[]; cursor?: { next?: unknown } } = JSON.parse(output);
	const items: ApiSession[] = [];
	for (const item of result.data ?? []) {
		if (typeof item.id !== "string" || typeof item.time?.updated !== "number" || typeof item.location?.directory !== "string") continue;
		items.push({ id: item.id, time: { updated: item.time.updated }, location: { directory: item.location.directory }, ...(typeof item.agent === "string" ? { agent: item.agent } : {}), ...(typeof item.title === "string" ? { title: item.title } : {}) });
	}
	return { items, ...(typeof result.cursor?.next === "string" ? { next: result.cursor.next } : {}) };
}

// Files that the assistant messages of a session changed, with the message time.
export function parseChanged(output: string): Page<{ created: number; files: string[] }> {
	const result: { data?: { time?: { created?: unknown }; snapshot?: { files?: unknown } }[]; cursor?: { next?: unknown } } = JSON.parse(output);
	const items: { created: number; files: string[] }[] = [];
	for (const item of result.data ?? []) {
		if (typeof item.time?.created !== "number") continue;
		const files = Array.isArray(item.snapshot?.files) ? item.snapshot.files.filter((file): file is string => typeof file === "string" && !file.includes("node_modules/")) : [];
		items.push({ created: item.time.created, files });
	}
	return { items, ...(typeof result.cursor?.next === "string" ? { next: result.cursor.next } : {}) };
}

type Cached = { updated: number; repo?: string; paths: string[] };

function decodeCached(value: unknown): Cached | undefined {
	if (typeof value !== "object" || value === null || !("updated" in value) || !("paths" in value)) return undefined;
	if (typeof value.updated !== "number" || !Array.isArray(value.paths)) return undefined;
	return { updated: value.updated, paths: value.paths.filter((path): path is string => typeof path === "string"), ...("repo" in value && typeof value.repo === "string" ? { repo: value.repo } : {}) };
}

export function assistant(deps: Deps) {
	const { storage, sessions, report } = deps;
	let failing = false;
	let built = 0;

	async function changedFiles(sessionID: string, since: number): Promise<string[]> {
		const files = new Set<string>();
		let cursor: string | undefined;
		for (let pages = 0; pages < 3; pages++) {
			const page = parseChanged(await deps.api(`/api/session/${sessionID}/message?type=assistant&limit=${MESSAGE_PAGE}${cursor ? `&cursor=${cursor}` : "&order=desc"}`));
			for (const item of page.items) if (item.created >= since) for (const file of item.files) files.add(file);
			if (!page.next || page.items.length < MESSAGE_PAGE || page.items.some((item) => item.created < since)) break;
			cursor = page.next;
		}
		return [...files];
	}

	async function recentSessions(cutoff: number, skip: string | undefined): Promise<ApiSession[]> {
		const found: ApiSession[] = [];
		let cursor: string | undefined;
		for (let pages = 0; pages < SESSION_PAGES; pages++) {
			const page = parseSessions(await deps.api(`/api/session?limit=${SESSION_PAGE}${cursor ? `&cursor=${cursor}` : "&order=desc&parentID=null"}`));
			for (const item of page.items) if (item.time.updated >= cutoff && item.id !== skip && !AUTOMATED.includes(item.agent ?? "")) found.push(item);
			if (!page.next || page.items.length < SESSION_PAGE || page.items.some((item) => item.time.updated < cutoff)) break;
			cursor = page.next;
		}
		return found;
	}

	async function work(now: number): Promise<WorkSession[]> {
		const cutoff = now - deps.settings.workWindowDays * DAY;
		const own = await storage.get(SESSION_KEY);
		const found = await recentSessions(cutoff, typeof own === "string" ? own : undefined);
		const result: WorkSession[] = [];
		let budget = REFRESH_BUDGET;
		for (const session of found) {
			const directory = session.location.directory;
			const saved = decodeCached(await storage.get(`${WORK_KEY}${session.id}`));
			let entry: Cached = saved ?? { updated: 0, paths: [] };
			if ((!saved || saved.updated < session.time.updated) && budget > 0) {
				budget--;
				try {
					const files = await changedFiles(session.id, Math.max(cutoff, saved ? saved.updated - OVERLAP_MS : 0));
					entry = { updated: session.time.updated, paths: [...new Set([...entry.paths, ...files])].slice(-MAX_PATHS), repo: entry.repo ?? await deps.repoOf(directory) };
					await storage.set(`${WORK_KEY}${session.id}`, entry);
				} catch (error) {
					report(`could not read the changes of session ${session.id}`, error);
				}
			}
			result.push({ id: session.id, title: session.title ?? "", directory, updated: session.time.updated, paths: entry.paths, repo: entry.repo ?? await deps.repoOf(directory) });
		}
		await prune(cutoff);
		return result;
	}

	async function prune(cutoff: number) {
		let after: string | undefined;
		do {
			const page = await storage.scan({ prefix: WORK_KEY, after, limit: 100 });
			for (const item of page.entries) if ((decodeCached(item.value)?.updated ?? 0) < cutoff) await storage.remove(item.key);
			after = page.next;
		} while (after);
	}

	// The model of the owner's work. When OpenCode cannot be read, use the last saved one.
	async function model(now: number): Promise<Repos | undefined> {
		built = now;
		try {
			const result: WorkModel = workModel(await work(now), now, deps.settings.workWindowDays);
			await storage.set(MODEL_KEY, result);
			failing = false;
			return result;
		} catch (error) {
			if (!failing) report("could not read recent sessions", error);
			failing = true;
			return decodeRepos(await storage.get(MODEL_KEY));
		}
	}

	async function inbox(): Promise<{ key: string; event: AssistantEvent }[]> {
		const found: { key: string; event: AssistantEvent }[] = [];
		let after: string | undefined;
		do {
			const page = await storage.scan({ prefix: ASSISTANT_INBOX, after, limit: 100 });
			for (const item of page.entries) {
				const event = decodeAssistantEvent(item.value);
				if (event) found.push({ key: item.key, event });
			}
			after = page.next;
		} while (after);
		return found;
	}

	// The one assistant session. A lookup that fails for another reason than "missing" must not make a second one.
	async function session(): Promise<string> {
		const saved = await storage.get(SESSION_KEY);
		if (typeof saved === "string") {
			try {
				if ((await sessions.get(saved)).archived) await sessions.unarchive(saved);
				return saved;
			} catch (error) {
				if (!sessions.missing(error)) throw error;
			}
		}
		const id = await sessions.create();
		await storage.set(SESSION_KEY, id);
		return id;
	}

	async function deliver(label: "urgent" | "digest", items: Judged[], keys: Map<string, string>) {
		for (let start = 0; start < items.length; start += BATCH_LIMIT) {
			const batch = items.slice(start, start + BATCH_LIMIT);
			const sessionID = await session();
			await sessions.send({ id: batchID(label, batch.map((item) => item.event)), sessionID, text: batchText(label, batch, deps.user), metadata: { source: "pr-shepherd-assistant", label } });
			for (const item of batch) await storage.remove(keys.get(item.event.id)!);
		}
	}

	async function attempt(message: string, step: () => Promise<void>) {
		try {
			await step();
		} catch (error) {
			report(message, error);
		}
	}

	return {
		async pulse() {
			const now = deps.now();
			const events = await inbox();
			const known = events.length > 0 || now - built >= MODEL_MS ? await model(now) : decodeRepos(await storage.get(MODEL_KEY));
			const keys = new Map(events.map(({ key, event }) => [event.id, key]));
			const state = await storage.get(STATE_KEY);
			const day = typeof state === "object" && state !== null && "day" in state && typeof state.day === "string" ? state.day : undefined;
			const next = plan(events.map(({ event }) => event), known, now, deps.settings.digestHour, day);
			for (const event of next.drop) await storage.remove(keys.get(event.id)!);
			if (next.urgent.length) await attempt("could not send urgent assistant events", () => deliver("urgent", next.urgent, keys));
			if (!next.digestDue) return;
			await attempt("could not send the assistant digest", async () => {
				await deliver("digest", next.digest, keys);
				await storage.set(STATE_KEY, { day: localDay(now) });
			});
		},
	};
}
