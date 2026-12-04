// Pure rules of the assistant: what the owner works on, which events matter to it, when to send
// them, and what the batch says. Reading OpenCode and delivery live in assistant-run.ts.
import { createHash } from "node:crypto";
import type { AssistantEvent } from "./assistant-events";

export const ASSISTANT = "assistant";
// Sessions that automated features own. They are not the owner's own work.
// Historical planner sessions still count as automated, not as user work.
export const AUTOMATED = [ASSISTANT, "pr-lead", "pr-planner", "pr-advisor", "pr-reviewer", "pr-review-finder", "pr-review-skeptic", "pr-review-writer"];
// One message holds at most this many events. The rest wait for the next pulse.
export const BATCH_LIMIT = 10;

const DAY = 86_400_000;

export type WorkSession = {
	id: string;
	title: string;
	directory: string;
	repo?: string;
	updated: number;
	paths: string[];
};

export type WorkModel = {
	at: number;
	days: number;
	repos: { repo: string; last: number; paths: string[] }[];
	folders: { directory: string; last: number }[];
	titles: { title: string; last: number }[];
};

export type Judged = { event: AssistantEvent; reason: string };

export function workModel(sessions: readonly WorkSession[], now: number, days: number): WorkModel {
	const recent = sessions.filter((session) => session.updated >= now - days * DAY).sort((a, b) => b.updated - a.updated);
	const repos = new Map<string, { last: number; paths: Map<string, number> }>();
	for (const session of recent) {
		if (!session.repo) continue;
		const repo = session.repo.toLowerCase();
		const item = repos.get(repo) ?? { last: 0, paths: new Map() };
		item.last = Math.max(item.last, session.updated);
		for (const path of new Set(session.paths.map(normalize).filter(Boolean))) item.paths.set(path, (item.paths.get(path) ?? 0) + 1);
		repos.set(repo, item);
	}
	const folders = new Map<string, number>();
	for (const session of recent) if (!folders.has(session.directory)) folders.set(session.directory, session.updated);
	return {
		at: now,
		days,
		repos: [...repos]
			.map(([repo, item]) => ({ repo, last: item.last, paths: [...item.paths].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 80).map(([path]) => path) }))
			.sort((a, b) => b.last - a.last)
			.slice(0, 30),
		folders: [...folders].slice(0, 30).map(([directory, last]) => ({ directory, last })),
		titles: recent.filter((session) => session.title.trim()).slice(0, 15).map((session) => ({ title: session.title.trim().slice(0, 80), last: session.updated })),
	};
}

// The part of the stored model that relevance needs.
export type Repos = Pick<WorkModel, "repos">;

export function decodeRepos(value: unknown): Repos | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw: { repos?: unknown } = Object.fromEntries(Object.entries(value));
	if (!Array.isArray(raw.repos)) return undefined;
	const repos: WorkModel["repos"] = [];
	for (const item of raw.repos) {
		if (typeof item !== "object" || item === null || !("repo" in item) || !("last" in item) || !("paths" in item)) return undefined;
		if (typeof item.repo !== "string" || typeof item.last !== "number" || !Array.isArray(item.paths)) return undefined;
		repos.push({ repo: item.repo, last: item.last, paths: item.paths.filter((path: unknown): path is string => typeof path === "string") });
	}
	return { repos };
}

function normalize(path: string): string {
	return path.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

function parent(path: string): string {
	return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

// The same file, or two files in one folder.
function close(a: string, b: string): boolean {
	return a === b || (parent(a) !== "" && parent(a) === parent(b));
}

// The owner's recent paths that the event touches, or none when the repo is the only overlap.
function overlap(event: AssistantEvent, model: Repos): string[] | undefined {
	const repo = event.repo?.toLowerCase();
	const item = repo ? model.repos.find((item) => item.repo === repo) : undefined;
	if (!item) return undefined;
	const touched = (event.paths ?? []).map(normalize).filter(Boolean);
	if (touched.length === 0 || item.paths.length === 0) return [];
	const shared = item.paths.filter((path) => touched.some((other) => close(path, other)));
	return shared.length ? shared : undefined;
}

// Without a work model, only an understanding change is known to matter.
export function judge(event: AssistantEvent, model: Repos | undefined): Judged | undefined {
	const shared = model && overlap(event, model);
	if (shared) return { event, reason: shared.length ? `You recently worked on ${shared.slice(0, 4).join(", ")} in ${event.repo}.` : `You recently worked in ${event.repo}.` };
	if (event.kind === "review_posted") return { event, reason: "A new GitHub review is ready for the owner to read." };
	if (event.kind === "understanding_change") return { event, reason: "It changes how a system works." };
	return undefined;
}

export function localDay(now: number): string {
	const date = new Date(now);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function digestDue(lastDay: string | undefined, now: number, hour: number): boolean {
	return new Date(now).getHours() >= hour && lastDay !== localDay(now);
}

export type Plan = {
	// Relevant urgent events: send now.
	urgent: Judged[];
	// Relevant digest events: send when the digest is due, else keep.
	digest: Judged[];
	digestDue: boolean;
	// Events that do not touch the owner's work: remove.
	drop: AssistantEvent[];
};

// `model` is undefined until a work model exists. Then nothing is dropped, since relevance is unknown.
export function plan(events: readonly AssistantEvent[], model: Repos | undefined, now: number, hour: number, lastDay: string | undefined): Plan {
	const result: Plan = { urgent: [], digest: [], digestDue: digestDue(lastDay, now, hour), drop: [] };
	for (const event of [...events].sort((a, b) => a.at - b.at)) {
		const judged = judge(event, model) ?? (model ? undefined : { event, reason: "Relevance is unknown." });
		if (!judged) result.drop.push(event);
		else (event.urgency === "urgent" ? result.urgent : result.digest).push(judged);
	}
	return result;
}

export function batchID(label: "urgent" | "digest", events: readonly AssistantEvent[]): string {
	const ids = events.map((event) => event.id).sort().join("\n");
	return `msg_assistant_${createHash("sha256").update(`${label}\n${ids}`).digest("hex").slice(0, 24)}`;
}

export function batchText(label: "urgent" | "digest", items: readonly Judged[], user: string): string {
	const count = `${items.length} ${items.length === 1 ? "item" : "items"}`;
	const head = `Assistant ${label === "urgent" ? "urgent batch" : "daily digest"}, ${count}. Tell ${user} in a few plain sentences. Skip any item that does not matter to ${user}.`;
	const lines = items.map(({ event, reason }, index) => {
		const paths = event.paths?.length ? `\nPaths: ${event.paths.slice(0, 6).join(", ")}${event.paths.length > 6 ? `, and ${event.paths.length - 6} more` : ""}` : "";
		const where = [event.repo, event.pr].filter(Boolean).join(" ");
		return `${index + 1}. ${event.title}${where ? ` (${where})` : ""}\n${event.body.slice(0, 1500)}${paths}\nWhy it may matter: ${reason}`;
	});
	return [head, ...lines].join("\n\n");
}
