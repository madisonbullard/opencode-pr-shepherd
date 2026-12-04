import { expect, test } from "bun:test";
import { decideRetry, MAX_RETRIES, parseProviderFailure, resetTime, retryAt, shortError, type ProviderFailure } from "./provider-retry";

const idle = (error: object, outcome = "failed") => JSON.stringify({ data: [{ type: "idle", outcome, time: { created: 1000 }, error }] });
const spend: ProviderFailure = {
	at: Date.parse("2026-12-03T23:55:00Z"), type: "provider.auth",
	message: "Workspace daily budget of $2500.00 exceeded. Contact your org admin. $2505.66 of $2500.00 used; resets 2026-12-04T00:00:00.000Z. Limit: Workspace budget — manage at https://openrouter.ai/workspaces/default/settings#budgets.",
};

test("only failed idle records with provider errors are retryable", () => {
	expect(parseProviderFailure(idle({ type: "provider.auth", message: "Key limit exceeded" }))).toEqual({ at: 1000, type: "provider.auth", message: "Key limit exceeded" });
	expect(parseProviderFailure(idle({ type: "provider.transport", message: "getaddrinfo ENOTFOUND chatgpt.com" }))?.type).toBe("provider.transport");
	expect(parseProviderFailure(idle({ type: "unknown", message: "Directory not found" }))).toBeUndefined();
	expect(parseProviderFailure(idle({ type: "aborted", message: "Step interrupted" }))).toBeUndefined();
	expect(parseProviderFailure(idle({ type: "provider.auth" }, "succeeded"))).toBeUndefined();
	expect(parseProviderFailure(JSON.stringify({ data: [] }))).toBeUndefined();
	expect(parseProviderFailure("not json")).toBeUndefined();
});

test("a named spend-limit reset sets the retry time; other errors back off and stop growing", () => {
	expect(resetTime(spend.message)).toBe(Date.parse("2026-12-04T00:00:00.000Z"));
	expect(retryAt(spend, 0)).toBe(Date.parse("2026-12-04T00:01:00.000Z"));
	const outage: ProviderFailure = { at: 0, type: "provider.transport", message: "getaddrinfo ENOTFOUND chatgpt.com" };
	expect([0, 1, 2, 3, 4, 10].map((attempts) => retryAt(outage, attempts) / 60_000)).toEqual([5, 10, 20, 40, 60, 60]);
	expect(retryAt({ ...spend, at: Date.parse("2026-12-04T01:00:00Z") }, 0)).toBe(Date.parse("2026-12-04T01:05:00Z"));
});

test("short errors keep the first sentence and drop account links", () => {
	expect(shortError(spend)).toBe("provider.auth: Workspace daily budget of $2500.00 exceeded.");
	expect(shortError({ at: 0, type: "provider.auth", message: "" })).toBe("provider.auth: no message");
});

test("each failure gets one retry, repeat failures count, and exhausted retries escalate once", () => {
	const before = decideRetry(undefined, spend, spend.at + 60_000);
	expect(before).toEqual({ action: "wait", state: { since: spend.at, failedAt: spend.at, attempts: 0 } });
	const first = decideRetry(before.state, spend, Date.parse("2026-12-04T00:02:00Z"));
	expect(first).toEqual({ action: "retry", attempt: 1, state: { since: spend.at, failedAt: spend.at, attempts: 1, sentFor: spend.at } });
	expect(decideRetry(first.state, spend, Date.parse("2026-12-04T05:00:00Z")).action).toBe("none");
	const again: ProviderFailure = { at: Date.parse("2026-12-04T00:03:00Z"), type: "provider.transport", message: "socket hang up" };
	const second = decideRetry(first.state, again, again.at + 10 * 60_000);
	expect(second).toMatchObject({ action: "retry", attempt: 2, state: { since: spend.at, attempts: 2 } });
	const spent = { since: 0, failedAt: 1, attempts: MAX_RETRIES, sentFor: 1 };
	const escalated = decideRetry(spent, { ...again, at: 2 }, Date.now());
	expect(escalated).toEqual({ action: "escalate", state: { since: 0, failedAt: 2, attempts: MAX_RETRIES, sentFor: 1, escalated: true } });
	expect(decideRetry(escalated.state, { ...again, at: 3 }, Date.now()).action).toBe("none");
});
