// Input and rules of `shepherd.tell_assistant`. The tool appends an event; the assistant feature delivers it.
import type { AssistantEvent } from "./assistant-events";

export const TELL_ASSISTANT_DESCRIPTION = "Only when a finding affects work outside this PR or is blocked on the owner. Never for self-contained bugs the lead is fixing, status, or progress.";

export const TELL_ASSISTANT_INPUT = {
	type: "object",
	properties: {
		title: { type: "string", description: "One line: what changed" },
		body: { type: "string", description: "A few plain sentences: what is true now, and what outside this PR is affected" },
		urgency: { type: "string", enum: ["urgent", "digest"], description: "urgent: only for cross-PR conflicts or decisions blocked on the owner. digest: hold for the daily digest" },
		repo: { type: "string", description: "owner/name of the repo, if known" },
		pr: { type: "string", description: "PR URL, if any" },
		paths: { type: "array", items: { type: "string" }, description: "Repo-relative paths the finding touches" },
	},
	required: ["title", "body", "urgency"],
	additionalProperties: false,
} as const;

const SOURCES: { [agent: string]: AssistantEvent["source"] } = {
	"pr-lead": "pr-lead",
	"pr-advisor": "pr-advisor",
	"pr-reviewer": "pr-reviewer",
};

export function tellSource(agent: string | undefined): AssistantEvent["source"] {
	const source = agent ? SOURCES[agent] : undefined;
	if (!source) throw new Error("Only PR leads, advisors and PR reviewers can tell the assistant.");
	return source;
}

export type Tell = Pick<AssistantEvent, "title" | "body" | "urgency" | "repo" | "pr" | "paths">;

function text(value: unknown, name: string, max: number, required: boolean): string | undefined {
	if (value === undefined && !required) return undefined;
	if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string.`);
	if (value.length > max) throw new Error(`${name} must have at most ${max} characters.`);
	return value.trim();
}

export function parseTell(input: unknown): Tell {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Expected title, body and urgency.");
	const raw: { title?: unknown; body?: unknown; urgency?: unknown; repo?: unknown; pr?: unknown; paths?: unknown } = Object.fromEntries(Object.entries(input));
	if (Object.keys(input).some((name) => !(name in TELL_ASSISTANT_INPUT.properties))) throw new Error("Only title, body, urgency, repo, pr and paths are accepted.");
	if (raw.urgency !== "urgent" && raw.urgency !== "digest") throw new Error("urgency must be urgent or digest.");
	if (raw.paths !== undefined && (!Array.isArray(raw.paths) || raw.paths.length > 30 || raw.paths.some((path) => typeof path !== "string" || !path.trim() || path.length > 300))) throw new Error("paths must be at most 30 non-empty strings.");
	const repo = text(raw.repo, "repo", 200, false);
	const pr = text(raw.pr, "pr", 300, false);
	return {
		title: text(raw.title, "title", 150, true)!,
		body: text(raw.body, "body", 2000, true)!,
		urgency: raw.urgency,
		...(repo ? { repo } : {}),
		...(pr ? { pr } : {}),
		...(raw.paths?.length ? { paths: raw.paths.map((path: string) => path.trim()) } : {}),
	};
}
