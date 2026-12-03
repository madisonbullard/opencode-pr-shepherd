export const APPROVAL_SCOPES = ["ready", "merge", "close", "custom"] as const;
export type ApprovalScope = typeof APPROVAL_SCOPES[number];

export type VerifiedTurn = {
	sessionID: string;
	messageID: string;
	kind: "user" | "question";
	quote: string;
	at: number;
};

export type StoredLatestTurn = VerifiedTurn & {
	syntheticAfter?: boolean;
};

export type ApprovalGrant = {
	id: string;
	campaignID: string;
	originSessionID: string;
	target: "campaign" | string;
	scope: ApprovalScope;
	messageID: string;
	turnKind: "user" | "question";
	quote: string;
	reviewers?: string[];
	note?: string;
	grantedAt: string;
};

const MAX_QUOTE = 500;
const trimQuote = (value: string) => {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > MAX_QUOTE ? `${clean.slice(0, MAX_QUOTE - 1)}…` : clean;
};

export function isApprovalScope(value: unknown): value is ApprovalScope {
	return typeof value === "string" && (APPROVAL_SCOPES as readonly string[]).includes(value);
}

// Merging implicitly covers marking ready and requesting reviewers so the user approves once.
export function scopeCovers(granted: ApprovalScope, needed: ApprovalScope): boolean {
	if (granted === needed) return true;
	return granted === "merge" && needed === "ready";
}

export function extractPromptText(prompt: unknown): string {
	if (typeof prompt === "string") return trimQuote(prompt);
	if (Array.isArray(prompt)) {
		const texts: string[] = [];
		for (const item of prompt) {
			if (typeof item === "string") texts.push(item);
			else if (typeof item === "object" && item !== null && "text" in item && typeof item.text === "string") texts.push(item.text);
		}
		return trimQuote(texts.join(" "));
	}
	if (typeof prompt === "object" && prompt !== null && "text" in prompt && typeof prompt.text === "string") {
		return trimQuote(prompt.text);
	}
	return "";
}

export function extractQuestionAnswer(result: { content?: unknown; metadata?: unknown } | undefined): string {
	if (!result) return "";
	if (typeof result.metadata === "object" && result.metadata !== null && "answers" in result.metadata && Array.isArray(result.metadata.answers)) {
		const flat = result.metadata.answers
			.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
			.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
		if (flat.length > 0) return trimQuote(flat.join("; "));
	}
	if (typeof result.content === "string") return trimQuote(result.content);
	if (Array.isArray(result.content)) {
		const texts = result.content
			.filter((part): part is { text: string } => typeof part === "object" && part !== null && "text" in part && typeof part.text === "string")
			.map((part) => part.text);
		return trimQuote(texts.join(" "));
	}
	return "";
}

type RawMessagePart = {
	type?: unknown;
	name?: unknown;
	text?: unknown;
	state?: {
		status?: unknown;
		content?: unknown;
		metadata?: unknown;
	};
};

type RawApiMessage = {
	id?: unknown;
	type?: unknown;
	text?: unknown;
	time?: { created?: unknown };
	metadata?: { source?: unknown };
	content?: unknown;
};

function turnFromApiMessage(msg: RawApiMessage, sessionID: string): VerifiedTurn | undefined {
	if (typeof msg.id !== "string" || !msg.id) return undefined;
	const at = typeof msg.time?.created === "number" && Number.isFinite(msg.time.created) ? msg.time.created : Date.now();
	if (msg.type === "user" && typeof msg.text === "string") {
		const quote = trimQuote(msg.text);
		if (!quote) return undefined;
		return { sessionID, messageID: msg.id, kind: "user", quote, at };
	}
	if (msg.type === "assistant" && Array.isArray(msg.content)) {
		const answers: string[] = [];
		for (const item of msg.content) {
			if (typeof item !== "object" || item === null) continue;
			const part: RawMessagePart = item;
			if (part.type === "tool" && part.name === "question" && part.state?.status === "completed") {
				const answer = extractQuestionAnswer(part.state);
				if (answer) answers.push(answer);
			}
		}
		if (answers.length > 0) {
			return { sessionID, messageID: msg.id, kind: "question", quote: trimQuote(answers.join("; ")), at };
		}
	}
	return undefined;
}

export function parseApiMessage(output: string, sessionID: string): VerifiedTurn | undefined {
	const parsed: { data?: RawApiMessage } & RawApiMessage = JSON.parse(output);
	const msg = parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
	return turnFromApiMessage(msg, sessionID);
}

export function parseLatestApiTurn(output: string, sessionID: string): { turn?: VerifiedTurn; blockedBySynthetic?: boolean } {
	const parsed: { data?: unknown } = JSON.parse(output);
	const list = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed) ? parsed : [];
	// Scan newest-first (API returns newest-first or chronological; sort by time.created desc when available).
	const messages: RawApiMessage[] = list.filter((item): item is RawApiMessage => typeof item === "object" && item !== null);
	messages.sort((a, b) => {
		const ta = typeof a.time?.created === "number" ? a.time.created : 0;
		const tb = typeof b.time?.created === "number" ? b.time.created : 0;
		return tb - ta;
	});
	for (const msg of messages) {
		if (msg.type === "synthetic") {
			const src = typeof msg.metadata?.source === "string" ? msg.metadata.source : "";
			if (src.startsWith("pr-shepherd")) return { blockedBySynthetic: true };
			continue;
		}
		const turn = turnFromApiMessage(msg, sessionID);
		if (turn) return { turn };
	}
	return {};
}

export function decodeTurn(value: unknown): StoredLatestTurn | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw: Partial<StoredLatestTurn> = value;
	if (
		typeof raw.sessionID !== "string" ||
		typeof raw.messageID !== "string" ||
		(raw.kind !== "user" && raw.kind !== "question") ||
		typeof raw.quote !== "string" ||
		!raw.quote.trim() ||
		typeof raw.at !== "number"
	) {
		return undefined;
	}
	return {
		sessionID: raw.sessionID,
		messageID: raw.messageID,
		kind: raw.kind,
		quote: raw.quote,
		at: raw.at,
		...(typeof raw.syntheticAfter === "boolean" ? { syntheticAfter: raw.syntheticAfter } : {}),
	};
}

export function decodeGrants(value: unknown): ApprovalGrant[] {
	if (!Array.isArray(value)) return [];
	const grants: ApprovalGrant[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null) continue;
		const raw: Partial<ApprovalGrant> = item;
		if (
			typeof raw.id !== "string" ||
			typeof raw.campaignID !== "string" ||
			typeof raw.originSessionID !== "string" ||
			typeof raw.target !== "string" ||
			!isApprovalScope(raw.scope) ||
			typeof raw.messageID !== "string" ||
			(raw.turnKind !== "user" && raw.turnKind !== "question") ||
			typeof raw.quote !== "string" ||
			typeof raw.grantedAt !== "string"
		) {
			continue;
		}
		const reviewers = Array.isArray(raw.reviewers) ? raw.reviewers.filter((r): r is string => typeof r === "string" && r.trim().length > 0) : undefined;
		grants.push({
			id: raw.id,
			campaignID: raw.campaignID,
			originSessionID: raw.originSessionID,
			target: raw.target,
			scope: raw.scope,
			messageID: raw.messageID,
			turnKind: raw.turnKind,
			quote: raw.quote,
			...(reviewers && reviewers.length > 0 ? { reviewers } : {}),
			...(typeof raw.note === "string" && raw.note.trim() ? { note: raw.note.trim() } : {}),
			grantedAt: raw.grantedAt,
		});
	}
	return grants;
}

export function upsertGrant(existing: readonly ApprovalGrant[], grant: ApprovalGrant): ApprovalGrant[] {
	return [...existing.filter((item) => item.scope !== grant.scope), grant];
}

export function formatAttestedApproval(grant: ApprovalGrant, user = "the user", prLabel?: string): string {
	const target = grant.target === "campaign" ? "campaign (all PRs in this campaign)" : prLabel ?? grant.target;
	const sourceLabel = grant.turnKind === "question" ? `${user} answered question` : `${user} wrote`;
	const lines = [
		`PR shepherd verified approval from ${user} (scope: ${grant.scope}, target: ${target}, message: ${grant.messageID}, verified by plugin).`,
		`${sourceLabel}: "${grant.quote}"`,
	];
	if (grant.scope === "merge") lines.push("Scope includes marking ready, requesting reviewers, and merging once checks, reviews, and the advisor panel pass.");
	if (grant.reviewers?.length) lines.push(`Reviewers: ${grant.reviewers.join(", ")}`);
	if (grant.note) lines.push(`Note: ${grant.note}`);
	return lines.join("\n");
}

export function summarizeGrants(grants: readonly ApprovalGrant[]): string {
	if (grants.length === 0) return "none";
	return grants
		.map((grant) => {
			const parts = [grant.target === "campaign" ? "campaign" : "PR", grant.messageID];
			if (grant.reviewers?.length) parts.push(`reviewers: ${grant.reviewers.join(",")}`);
			return `${grant.scope} (${parts.join("; ")})`;
		})
		.join(", ");
}
