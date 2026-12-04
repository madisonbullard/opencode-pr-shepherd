// A turn that ends on a provider error (spend limit, rate limit, outage) loses the message
// that woke it. Nothing else wakes the session until a new event, so the shepherd retries it.

export type ProviderFailure = { at: number; type: string; message: string };

export const MAX_RETRIES = 6;
const FIRST_DELAY_MS = 5 * 60_000;
const MAX_DELAY_MS = 60 * 60_000;
const AFTER_RESET_MS = 60_000;

// Reads the latest idle record from `opencode api get /api/session/<id>/message?type=idle&limit=1&order=desc`.
// Only provider errors are temporary. Other failures, such as a missing folder, need a person.
export function parseProviderFailure(output: string): ProviderFailure | undefined {
	let parsed: { data?: { type?: unknown; outcome?: unknown; time?: { created?: unknown }; error?: { type?: unknown; message?: unknown } }[] };
	try { parsed = JSON.parse(output); } catch { return undefined; }
	const idle = parsed.data?.[0];
	if (!idle || idle.type !== "idle" || idle.outcome !== "failed") return undefined;
	const type = idle.error?.type;
	const at = idle.time?.created;
	if (typeof type !== "string" || !type.startsWith("provider.") || typeof at !== "number") return undefined;
	return { at, type, message: typeof idle.error?.message === "string" ? idle.error.message : "" };
}

export const idlePath = (sessionID: string) => `/api/session/${sessionID}/message?type=idle&limit=1&order=desc`;

// OpenRouter spend limits name their reset time, for example "resets 2026-12-04T00:00:00.000Z".
export function resetTime(message: string): number | undefined {
	const match = /\bresets (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(message);
	const time = match ? Date.parse(match[1]!) : NaN;
	return Number.isFinite(time) ? time : undefined;
}

export function retryAt(failure: ProviderFailure, attempts: number): number {
	const reset = resetTime(failure.message);
	if (reset !== undefined && reset > failure.at) return reset + AFTER_RESET_MS;
	return failure.at + Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** attempts);
}

// The first sentence names the limit without the account links that follow it.
export function shortError(failure: ProviderFailure): string {
	const first = failure.message.split(/(?<=[.!?])\s/)[0]?.trim() ?? "";
	return `${failure.type}: ${first.length > 160 ? `${first.slice(0, 157)}...` : first || "no message"}`;
}

// `since` is the first failure of this run of failures; a success clears the state.
export type RetryState = { since: number; failedAt: number; attempts: number; sentFor?: number; escalated?: boolean };

export function decodeRetry(value: unknown): RetryState | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw: { since?: unknown; failedAt?: unknown; attempts?: unknown; sentFor?: unknown; escalated?: unknown } = value;
	if (typeof raw.since !== "number" || typeof raw.failedAt !== "number" || typeof raw.attempts !== "number") return undefined;
	return {
		since: raw.since, failedAt: raw.failedAt, attempts: raw.attempts,
		...(typeof raw.sentFor === "number" ? { sentFor: raw.sentFor } : {}),
		...(raw.escalated === true ? { escalated: true } : {}),
	};
}

export type RetryDecision =
	| { action: "wait"; state: RetryState }
	| { action: "retry"; state: RetryState; attempt: number }
	| { action: "escalate"; state: RetryState }
	| { action: "none"; state: RetryState };

// One retry for each failure. A failure after a retry counts toward the limit; a success clears the state.
export function decideRetry(previous: RetryState | undefined, failure: ProviderFailure, now: number): RetryDecision {
	const attempts = previous ? previous.attempts : 0;
	const state: RetryState = { ...previous, since: previous?.since ?? failure.at, failedAt: failure.at, attempts };
	if (previous?.sentFor === failure.at) return { action: "none", state };
	if (attempts >= MAX_RETRIES) return previous?.escalated ? { action: "none", state } : { action: "escalate", state: { ...state, escalated: true } };
	if (now < retryAt(failure, attempts)) return { action: "wait", state };
	return { action: "retry", state: { ...state, attempts: attempts + 1, sentFor: failure.at }, attempt: attempts + 1 };
}
