import { describe, expect, test } from "bun:test";
import type { Tracked } from "./core";
import { agentMessage, directSessionWrite, inboxCommand, routing, type SessionRef } from "./routing";

const sessions: SessionRef[] = [
	{ id: "socket", title: "Socket campaign" },
	{ id: "renewal", title: "Renewal campaign" },
	{ id: "doc", title: "Document Center lead" },
	{ id: "core", title: "Core lead" },
	{ id: "wonk", title: "Wonk lead" },
	{ id: "child", parentID: "core", title: "Core helper" },
	{ id: "nested", title: "Follow-up lead" },
	{ id: "stranger", title: "Other task in the same repo" },
];
const lookup = async (id: string) => {
	const session = sessions.find((session) => session.id === id);
	if (!session) throw new Error("Session not found");
	return session;
};
const tracked = (sessionID: string, origin: string | null, repo: string): Tracked => ({
	pr: { owner: "acme", repo, number: 1, title: "fix: test", url: `https://github.com/acme/${repo}/pull/1` },
	sessionID, origin, trackedAt: "2026-10-28T00:00:00Z",
});
const entries = [tracked("doc", "socket", "docs"), tracked("core", "renewal", "core"), tracked("wonk", "renewal", "wonk")];

describe("campaign routing", () => {
	test("Socket status cannot discover renewal leads by default", async () => {
		expect(await routing(entries, lookup).visible("socket")).toEqual([entries[0]]);
	});
	test("an origin sees its whole multi-repo campaign, not the current repo", async () => {
		expect(await routing(entries, lookup).visible("renewal")).toEqual(entries.slice(1));
		expect(await routing(entries, lookup).visible("stranger")).toEqual([]);
	});
	test("leads and their helpers share the origin scope", async () => {
		expect(await routing(entries, lookup).visible("core")).toEqual(entries.slice(1));
		expect(await routing(entries, lookup).visible("child")).toEqual(entries.slice(1));
	});
	test("global status requires an explicit opt-in and does not expand sending rights", async () => {
		const route = routing(entries, lookup);
		expect(await route.visible("socket", true)).toEqual(entries);
		await expect(route.assertRoute("socket", "core")).rejects.toThrow("different campaigns");
		await expect(route.assertRoute("core", "socket")).rejects.toThrow("different campaigns");
	});
	test("origin, sibling and helper messages are allowed within one campaign", async () => {
		const route = routing(entries, lookup);
		for (const [from, to] of [["renewal", "core"], ["core", "renewal"], ["child", "wonk"]]) {
			expect((await route.assertRoute(from, to)).campaignID).toBe("renewal");
		}
	});
	test("follows nested tracked origins", async () => {
		const route = routing([...entries, tracked("nested", "child", "follow-up")], lookup);
		expect(await route.campaign("nested")).toBe("renewal");
	});
	test("legacy records without an origin are isolated", async () => {
		const route = routing([tracked("core", null, "core")], lookup);
		expect(await route.visible("core")).toHaveLength(1);
		expect(await route.visible("renewal")).toEqual([]);
		await expect(route.assertRoute("renewal", "core")).rejects.toThrow();
	});
	test("missing origins and cycles fail closed without hiding healthy campaigns", async () => {
		const broken = [...entries, tracked("nested", "missing", "lost")];
		expect(await routing(broken, lookup).visible("socket")).toEqual([entries[0]]);
		await expect(routing(broken, lookup).assertRoute("nested", "socket")).rejects.toThrow();
		const cycle = [tracked("core", "wonk", "core"), tracked("wonk", "core", "wonk")];
		await expect(routing(cycle, lookup).campaign("core")).rejects.toThrow("cycle");
		const parentCycle = async (id: string): Promise<SessionRef> => ({ id, parentID: id === "a" ? "b" : "a" });
		await expect(routing([], parentCycle).root("a")).rejects.toThrow("cycle");
	});
});

test("agent updates carry a sender, campaign and explicit non-approval warning", () => {
	const message = agentMessage(sessions[2], "socket", "Move it along");
	expect(message.text).toContain("Document Center lead (doc)");
	expect(message.text).toContain("campaign socket");
	expect(message.text).toContain("Not from the user; not approval.");
	expect(message.text.endsWith("Move it along")).toBe(true);
	expect(message.metadata).toEqual({ source: "pr-shepherd", senderSessionID: "doc", campaignID: "socket", authority: "agent" });
});

describe("direct session write guard", () => {
	test("detects the raw CLI and Python fan-out used in the incident", () => {
		for (const command of [
			"opencode api post /api/session/ses_x/prompt --data '{}'",
			"nix develop --command opencode api post /api/session/ses_x/prompt --data '{}'",
			"subprocess.run(['opencode','api','post',f'/api/session/{sid}/prompt','--data',payload])",
			"curl -X POST http://localhost:1234/api/session/ses_x/synthetic -d '{}'",
			"opencode api session.prompt --data '{}'",
			"opencode api session.command --data '{}'",
		]) expect(directSessionWrite(command)).toBe(true);
	});
	test("leaves reads, session moves, heartbeat updates and GitHub writes alone", () => {
		for (const command of [
			"opencode api get /api/session/ses_x/message",
			"opencode api patch /api/session/ses_x --data '{}'",
			"opencode api post /api/session/ses_x/move --data '{}'",
			"gh api repos/o/r/issues/1/comments -f body='test'",
		]) expect(directSessionWrite(command)).toBe(false);
	});
});

describe("Inbox CLI guard", () => {
	test("detects shell calls, wrappers, absolute paths and literal subprocess arguments", () => {
		for (const command of [
			"plannotator inbox",
			"env PLANNOTATOR_ORIGIN=opencode plannotator inbox mcp",
			"bunx plannotator inbox --background",
			"/opt/homebrew/bin/plannotator inbox --no-open",
			"'plannotator' 'inbox' mcp",
			"git status && plannotator inbox mcp",
			"subprocess.run(['plannotator', 'inbox', 'mcp'])",
			'python3 -c "subprocess.run([\'plannotator\', \'inbox\', \'mcp\'])"',
		]) expect(inboxCommand(command)).toBe(true);
	});
	test("does not block plan/code review, guide exports, or mentions in plain text", () => {
		for (const command of [
			"plannotator review",
			"plannotator annotate docs/plan.md --gate --json",
			"plannotator guide export --id guide_1",
			"plannotator sessions --json",
			"echo 'plannotator inbox'",
			"cat inbox.md",
		]) expect(inboxCommand(command)).toBe(false);
	});
});
