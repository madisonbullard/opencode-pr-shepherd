import { describe as group, expect, test } from "bun:test";
import {
	decodeGrants,
	decodeTurn,
	extractPromptText,
	extractQuestionAnswer,
	formatAttestedApproval,
	parseApiMessage,
	parseLatestApiTurn,
	scopeCovers,
	summarizeGrants,
	upsertGrant,
	type ApprovalGrant,
} from "./approvals";

group("approval helpers", () => {
	test("merge scope covers ready and merge; other scopes match exactly", () => {
		expect(scopeCovers("merge", "ready")).toBe(true);
		expect(scopeCovers("merge", "merge")).toBe(true);
		expect(scopeCovers("ready", "merge")).toBe(false);
		expect(scopeCovers("close", "close")).toBe(true);
		expect(scopeCovers("close", "merge")).toBe(false);
		expect(scopeCovers("custom", "ready")).toBe(false);
	});

	test("extracts text from user prompts and native question tool answers", () => {
		expect(extractPromptText("approved")).toBe("approved");
		expect(extractPromptText([{ type: "text", text: "you can merge all" }])).toBe("you can merge all");
		expect(extractQuestionAnswer({ metadata: { answers: [["Approve through merge (Recommended)"]] } })).toBe("Approve through merge (Recommended)");
		expect(extractQuestionAnswer({ content: [{ type: "text", text: "User answered: yes" }] })).toBe("User answered: yes");
	});

	test("verifies API user messages and completed question answers, rejecting synthetic or pending", () => {
		const userRaw = JSON.stringify({ data: { id: "msg_1", type: "user", text: "approve all", time: { created: 1000 } } });
		expect(parseApiMessage(userRaw, "origin")).toEqual({ sessionID: "origin", messageID: "msg_1", kind: "user", quote: "approve all", at: 1000 });

		const qRaw = JSON.stringify({
			data: {
				id: "msg_2", type: "assistant", time: { created: 2000 },
				content: [{ type: "tool", name: "question", state: { status: "completed", metadata: { answers: [["Approve ready + merge"]] } } }],
			},
		});
		expect(parseApiMessage(qRaw, "origin")).toEqual({ sessionID: "origin", messageID: "msg_2", kind: "question", quote: "Approve ready + merge", at: 2000 });

		const synthRaw = JSON.stringify({ data: { id: "msg_3", type: "synthetic", text: "PR shepherd agent message", time: { created: 3000 } } });
		expect(parseApiMessage(synthRaw, "origin")).toBeUndefined();
	});

	test("parseLatestApiTurn rejects when a shepherd synthetic wake happened after the last user turn", () => {
		const blocked = JSON.stringify({
			data: [
				{ id: "msg_1", type: "user", text: "earlier yes", time: { created: 1000 } },
				{ id: "msg_2", type: "synthetic", metadata: { source: "pr-shepherd" }, text: "lead update", time: { created: 2000 } },
			],
		});
		expect(parseLatestApiTurn(blocked, "origin")).toEqual({ blockedBySynthetic: true });

		const allowed = JSON.stringify({
			data: [
				{ id: "msg_1", type: "synthetic", metadata: { source: "pr-shepherd" }, text: "lead update", time: { created: 1000 } },
				{ id: "msg_2", type: "user", text: "approved", time: { created: 2000 } },
			],
		});
		expect(parseLatestApiTurn(allowed, "origin").turn).toMatchObject({ messageID: "msg_2", quote: "approved" });
	});

	test("formats plugin-attested approvals and summarizes grants", () => {
		const grant: ApprovalGrant = {
			id: "g1", campaignID: "origin", originSessionID: "origin", target: "campaign", scope: "merge",
			messageID: "msg_1", turnKind: "user", quote: "merge all as ready", reviewers: ["atchad"],
			note: "squash via queue", grantedAt: "2026-12-03T00:00:00Z",
		};
		const text = formatAttestedApproval(grant, "Madison");
		expect(text).toContain("verified approval from Madison");
		expect(text).toContain('Madison wrote: "merge all as ready"');
		expect(text).toContain("Reviewers: atchad");
		expect(text).toContain("marking ready, requesting reviewers, and merging");
		expect(text).not.toContain("not approval");

		expect(summarizeGrants([grant])).toContain("merge (campaign; msg_1; reviewers: atchad)");
		expect(decodeGrants(JSON.parse(JSON.stringify(upsertGrant([], grant))))).toEqual([grant]);
		expect(decodeTurn({ sessionID: "s", messageID: "m", kind: "user", quote: "yes", at: 1, syntheticAfter: false })).toMatchObject({ messageID: "m", syntheticAfter: false });
	});
});
