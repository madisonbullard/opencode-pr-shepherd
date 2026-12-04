// The one contract between features that report news and the assistant that tells the owner.
// Producers only append events. The assistant feature alone reads, delivers and removes them.

export const ASSISTANT_INBOX = "assistant/inbox/";

export type AssistantEvent = {
	id: string;
	// Which feature or agent reported it. The retired planner source is retained for queued events.
	source: "review-requests" | "pr-lead" | "pr-planner" | "pr-advisor" | "pr-reviewer";
	// review_finished: an automated review of someone else's PR finished.
	// understanding_change: a change or finding that alters how a system works.
	kind: "review_finished" | "review_posted" | "understanding_change";
	// urgent: tell the owner now. digest: hold for the daily digest.
	urgency: "urgent" | "digest";
	title: string;
	body: string;
	repo?: string;
	pr?: string;
	paths?: string[];
	at: number;
};

type Storage = { set(key: string, value: AssistantEvent): Promise<unknown> };

export async function emitAssistantEvent(storage: Storage, event: Omit<AssistantEvent, "at"> & { at?: number }): Promise<string> {
	const at = event.at ?? Date.now();
	const key = `${ASSISTANT_INBOX}${String(at).padStart(15, "0")}-${event.id}`;
	await storage.set(key, { ...event, at });
	return key;
}

export function decodeAssistantEvent(value: unknown): AssistantEvent | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = Object.fromEntries(Object.entries(value));
	const sources = ["review-requests", "pr-lead", "pr-planner", "pr-advisor", "pr-reviewer"] as const;
	const source = sources.find((item) => item === raw.source);
	const kind = raw.kind === "review_finished" || raw.kind === "review_posted" || raw.kind === "understanding_change" ? raw.kind : undefined;
	const urgency = raw.urgency === "urgent" || raw.urgency === "digest" ? raw.urgency : undefined;
	if (!source || !kind || !urgency) return undefined;
	if (typeof raw.id !== "string" || typeof raw.title !== "string" || typeof raw.body !== "string" || typeof raw.at !== "number") return undefined;
	const paths = Array.isArray(raw.paths) ? raw.paths.filter((path): path is string => typeof path === "string") : undefined;
	return {
		id: raw.id, source, kind, urgency, title: raw.title, body: raw.body, at: raw.at,
		...(typeof raw.repo === "string" ? { repo: raw.repo } : {}),
		...(typeof raw.pr === "string" ? { pr: raw.pr } : {}),
		...(paths ? { paths } : {}),
	};
}
