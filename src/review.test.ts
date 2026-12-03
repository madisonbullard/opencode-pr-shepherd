import { expect, test } from "bun:test";
import { DOMAINS, PANEL_GUIDANCE, parsePlan, parseReport, parseConclusion, reviewProblems, renderReview, renderScorecard, advisorPrompt, type Round } from "./review";
import type { Plugin } from "@opencode/plugin";
import { reviews } from "./reviews";
import { revision, planInput, reportInput, round, completeRound, conclusionInput } from "./review.fixture";

test("the catalog has all 27 domains with a mandatory baseline", () => {
	expect(DOMAINS).toHaveLength(27);
	expect(new Set(DOMAINS.map((domain) => domain.id)).size).toBe(27);
	for (const id of ["requirements", "correctness", "prior-art", "simplicity", "consistency", "tests", "evidence", "scope", "compatibility", "security", "recovery"]) {
		expect(DOMAINS.find((domain) => domain.id === id)?.baseline).toBe(true);
	}
});

test("a lead can group multiple domains and use overlap, but must account for the whole catalog", () => {
	expect(parsePlan(planInput()).advisors).toHaveLength(2);
	for (const change of [
		(input: ReturnType<typeof planInput>) => { input.advisors.pop(); },
		(input: ReturnType<typeof planInput>) => { input.advisors[1].id = input.advisors[0].id; },
		(input: ReturnType<typeof planInput>) => { input.advisors[0].domains.push("imaginary"); },
		(input: ReturnType<typeof planInput>) => { input.excluded.pop(); },
		(input: ReturnType<typeof planInput>) => { input.excluded[0].reason = " "; },
		(input: ReturnType<typeof planInput>) => { input.excluded.push({ domain: "security", reason: "Skip it" }); },
		(input: ReturnType<typeof planInput>) => { input.advisors[0].domains = input.advisors[0].domains.filter((id) => id !== "security"); input.excluded.push({ domain: "security", reason: "Skip it" }); },
	]) {
		const input = planInput();
		change(input);
		expect(() => parsePlan(input)).toThrow();
	}
});

test("report validation requires evidence and an explicit assessment for each assigned domain", () => {
	expect(parseReport(reportInput()).scores.shouldMerge.value).toBe(90);
	for (const value of [-1, 101, 1.5, NaN, Infinity, "95"]) {
		const input = reportInput();
		input.scores.correctness = { value, reason: "Checked." };
		expect(() => parseReport(input)).toThrow();
	}
	const input = reportInput();
	input.assessments[0].evidence = [];
	expect(() => parseReport(input)).toThrow("evidence");
	input.assessments[0].status = "not_assessed";
	expect(parseReport(input).assessments[0].status).toBe("not_assessed");
	input.scores.completeness = { value: null, reason: "Outside my assigned review." };
	expect(parseReport(input).scores.completeness.value).toBeNull();
});

test("missing, stale, incomplete, and corrupt reviews cannot pass", () => {
	expect(reviewProblems(undefined, revision)).toContain("No advisor panel review is recorded");
	expect(reviewProblems(round(), revision).join(" ")).toContain("Missing advisor reports");
	const reviewed = completeRound();
	expect(reviewProblems(reviewed, { ...revision, base: "c".repeat(40) }).join(" ")).toContain("stale");
	expect(reviewProblems(reviewed, { ...revision, head: "c".repeat(40) }).join(" ")).toContain("stale");
	expect(reviewProblems({ broken: true }, revision).join(" ")).toContain("invalid");
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("final scorecard");
});

test("only a complete current round with an explicit merge recommendation passes", () => {
	const reviewed = completeRound();
	reviewed.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
	expect(reviewProblems(reviewed, revision)).toEqual([]);
	reviewed.conclusion.recommendation = "revise";
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("revise");
	reviewed.conclusion.recommendation = "merge";
	reviewed.conclusion.scores.correctness.value = null;
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("not assessed");
});

test("unassessed domains, duplicate reviewers, and missing finding decisions block merge", () => {
	const reviewed = completeRound();
	reviewed.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
	reviewed.reports[0].assessments.find((item) => item.domain === "security")!.status = "not_assessed";
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("security");
	reviewed.reports[0].assessments.find((item) => item.domain === "security")!.status = "assessed";
	reviewed.reports[1].sessionID = reviewed.reports[0].sessionID;
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("separate advisor sessions");
	reviewed.reports[1].sessionID = "other";
	reviewed.reports[0].findings.push({ id: "race", domain: "correctness", severity: "blocker", title: "Duplicate delivery", location: "worker.ts:12", evidence: "Two callers can write together.", recommendation: "Use a unique constraint." });
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("race");
	reviewed.conclusion.dispositions.push({ advisorID: "behavior", findingID: "race", decision: "deferred", reason: "Later", evidence: ["A follow-up issue exists."] });
	expect(reviewProblems(reviewed, revision).join(" ")).toContain("cannot defer");
	reviewed.conclusion.dispositions[0] = { advisorID: "behavior", findingID: "race", decision: "dismissed", reason: "The current transaction already prevents this.", evidence: ["worker.ts:10; concurrent regression test passes."] };
	expect(reviewProblems(reviewed, revision)).toEqual([]);
});

test("reports and conclusions reject malformed input rather than silently dropping fields", () => {
	for (const input of [null, [], {}, { ...reportInput(), approved: true }, { ...reportInput(), revision: { head: "short", base: revision.base } }]) {
		expect(() => parseReport(input)).toThrow();
	}
	expect(() => parseConclusion({ ...conclusionInput(), dispositions: [{ advisorID: "behavior", findingID: "one", decision: "dismissed", reason: "Wrong", evidence: [] }] })).toThrow();
	expect(() => parseConclusion({ ...conclusionInput(), disagreements: "" })).toThrow();
});

test("advisor prompts are independent, revision-pinned, read-only, and include only their own domains", () => {
	const prompt = advisorPrompt(round(), round().plan.advisors[1], "https://github.com/o/r/pull/1");
	expect(prompt).not.toContain("OptMem");
	expect(prompt).toContain(revision.head);
	expect(prompt).toContain(revision.base);
	expect(prompt).toContain("shepherd.review_submit");
	expect(prompt).toContain("Do not edit");
	expect(prompt).toContain("not a probability");
	expect(prompt).toContain("shepherd.review_assignment");
	expect(prompt.length).toBeLessThan(3000);
	expect(prompt).not.toContain("No blocking defects remain");
	expect(prompt).not.toContain('"advisorID": "behavior"');
});

test("the compact scorecard stays short and points to review_detail for full advisor evidence", () => {
	const reviewed = completeRound();
	reviewed.reports[0].findings.push({ id: "minor-1", domain: "simplicity", severity: "minor", title: "Extra helper", location: "a.ts:5", evidence: "Only called once.", recommendation: "Inline it." });
	const conclusion = conclusionInput();
	conclusion.dispositions.push({ advisorID: "behavior", findingID: "minor-1", decision: "deferred", reason: "Low impact.", evidence: ["a.ts:5"] });
	reviewed.conclusion = { ...parseConclusion(conclusion), finishedAt: "2026-12-01" };
	const card = renderScorecard(reviewed, revision, { title: "fix: retry", url: "https://github.com/o/r/pull/1" });
	expect(card).toContain("Lead synthesis");
	expect(card).toContain("90%");
	expect(card).toContain("minor-1");
	expect(card).toContain("shepherd.review_detail");
	expect(card).not.toContain("No production load test.");
	expect(card.length).toBeLessThan(1200);
});

test("the parent brief includes all five scores, uncertainty, dissent, and the reviewed revision", () => {
	const reviewed = completeRound();
	reviewed.conclusion = { ...parseConclusion(conclusionInput()), finishedAt: "2026-12-01" };
	const text = renderReview(reviewed, revision, { title: "fix: retry", url: "https://github.com/o/r/pull/1" });
	for (const name of ["Completeness", "Correctness", "Robustness", "Simplicity", "Should merge", "No production load test.", "Both advisors", revision.head, revision.base]) expect(text).toContain(name);
	expect(text).toContain("90%");
	expect(text).toContain("not a probability");
	expect(text).toContain("[fix: retry]");
});

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];
type Tool = Parameters<Editor["add"]>[0];
async function harness() {
	const tools = new Map<string, Tool>();
	const stored = new Map<string, unknown>();
	const entry = { pr: { owner: "o", repo: "r", number: 1, title: "fix: retry", url: "https://github.com/o/r/pull/1" }, sessionID: "lead", origin: "origin", trackedAt: "today" };
	const sessions = [
		{ id: "lead", agent: "pr-lead" }, { id: "origin", agent: "build" },
		{ id: "behavior", parentID: "lead", agent: "pr-advisor", time: { created: Date.now() + 1000 } }, { id: "design", parentID: "lead", agent: "pr-advisor", time: { created: Date.now() + 1000 } },
		{ id: "helper", parentID: "lead", agent: "general" }, { id: "foreign", parentID: "other-lead", agent: "pr-advisor" },
		{ id: "grandchild", parentID: "behavior", agent: "pr-advisor" },
	];
	let current = revision;
	let dirty = false;
	let offline = false;
	let loseReportReply = false;
	const ctx = {
		storage: { async get(key: string) { return stored.get(key); }, async set(key: string, value: unknown) {
			stored.set(key, structuredClone(value));
			if (loseReportReply && key.startsWith("review-round/")) {
				loseReportReply = false;
				throw new Error("Storage reply lost after saving");
			}
		} },
		session: { async get({ sessionID }: { sessionID: string }) {
			const session = sessions.find((item) => item.id === sessionID);
			if (!session) throw new Error("No session");
			return { ...session, location: { directory: "/workspace" } };
		} },
		tool: { async transform(fn: (editor: Pick<Editor, "add">) => void) { fn({ add(tool) { tools.set(tool.name, tool); } }); } },
	};
	const owned = async (id: string) => ["lead", "behavior", "design", "helper", "grandchild"].includes(id) ? entry : undefined;
	const extra = new Set<string>();
	const io = {
		async revision() { if (offline) throw new Error("GitHub TLS handshake timeout"); return current; },
		async checkout() { if (dirty) throw new Error("Tracked changes"); },
	};
	const owner = async (id: string) => extra.has(id) ? entry : owned(id);
	const service = await reviews(ctx as unknown as Plugin.Context, owner, io);
	return {
		entry, stored, service,
		reload: () => reviews(ctx as unknown as Plugin.Context, owner, io),
		addAdvisor(id: string) { sessions.push({ id, parentID: "lead", agent: "pr-advisor", time: { created: Date.now() + 1000 } }); extra.add(id); },
		changeHead() { current = { ...current, head: "c".repeat(40) }; },
		dirty() { dirty = true; },
		offline() { offline = true; },
		loseNextReportReply() { loseReportReply = true; },
		oldAdvisor() { sessions.find((item) => item.id === "behavior")!.time!.created = 0; },
		async call(name: string, input: object, sessionID = "lead", callID = "call-one") {
			const tool = tools.get(name);
			if (!tool) throw new Error(`No tool ${name}`);
			return tool.execute(input, { sessionID, agent: sessions.find((item) => item.id === sessionID)?.agent, messageID: "message-one", id: callID, signal: AbortSignal.timeout(1000) } as Parameters<Tool["execute"]>[1]);
		},
	};
}
async function start(app: Awaited<ReturnType<typeof harness>>) {
	const result = await app.call("review_plan", planInput());
	const output = JSON.parse(result.content as string);
	return output.planID as string;
}

test("only the tracked lead can plan, read reports, or finish; only direct advisor children submit", async () => {
	const app = await harness();
	for (const session of ["origin", "behavior", "helper", "foreign", "grandchild"]) {
		await expect(app.call("review_plan", planInput(), session)).rejects.toThrow();
		await expect(app.call("review_status", {}, session)).rejects.toThrow();
		await expect(app.call("review_finish", conclusionInput(), session)).rejects.toThrow();
	}
	const planID = await start(app);
	for (const session of ["lead", "origin", "helper", "foreign", "grandchild"]) await expect(app.call("review_submit", { ...reportInput(), planID }, session)).rejects.toThrow();
	await app.call("review_submit", { ...reportInput(), planID }, "behavior");
	expect((await app.call("review_status", {})).content).toContain("behavior");
});

test("plan and report retries are idempotent, and one session cannot fill multiple seats", async () => {
	const app = await harness();
	const planID = await start(app);
	expect(await start(app)).toBe(planID);
	const report = { ...reportInput(), planID };
	await app.call("review_submit", report, "behavior");
	await app.call("review_submit", report, "behavior");
	await expect(app.call("review_submit", { ...reportInput("design"), planID }, "behavior")).rejects.toThrow("one advisor");
	await expect(app.call("review_submit", { ...report, limitations: ["Changed report"] }, "behavior")).rejects.toThrow("immutable");
	await expect(app.call("review_submit", { ...report, assessments: [] }, "design")).rejects.toThrow();
});

test("an offline submission keeps the advisor's report across reloads but cannot pass the review gate", async () => {
	const app = await harness();
	const planID = await start(app);
	app.offline();
	const input = { ...reportInput(), planID };
	const receipt = await app.call("review_submit", input, "behavior");
	expect(receipt.content).toContain("Report accepted for advisor behavior");
	expect(receipt.content).toContain("freshness not checked");
	await app.reload();
	const status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.round.reports).toHaveLength(1);
	expect(status.round.reports[0].limitations).toEqual(["No production load test."]);
	expect(status).toMatchObject({ freshness: "unknown", ready: false });
	expect(status.missingAssignments.map((item: { id: string }) => item.id)).toEqual(["design"]);
	await expect(app.call("review_finish", { ...conclusionInput(), planID })).rejects.toThrow("TLS");
	expect((await app.service.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).join(" ")).toContain("Could not verify");
});

test("a lost submission receipt can be recovered after checkout changes without changing the report", async () => {
	const app = await harness();
	const planID = await start(app);
	const input = { ...reportInput(), planID };
	const first = await app.call("review_submit", input, "behavior");
	app.dirty();
	app.changeHead();
	await app.reload();
	expect(await app.call("review_submit", input, "behavior")).toEqual(first);
	await expect(app.call("review_submit", { ...input, limitations: ["Changed"] }, "behavior")).rejects.toThrow("immutable");
	const status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.round.reports).toHaveLength(1);
	expect(status).toMatchObject({ freshness: "stale", ready: false });
});

test("a report saved before a lost storage reply is recoverable exactly once after reload", async () => {
	const app = await harness();
	const planID = await start(app);
	const input = { ...reportInput(), planID };
	app.loseNextReportReply();
	await expect(app.call("review_submit", input, "behavior")).rejects.toThrow("reply lost");
	await app.reload();
	app.offline();
	app.dirty();
	expect((await app.call("review_submit", input, "behavior")).content).toContain("Report accepted");
	const status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.round.reports).toHaveLength(1);
	expect(status.round.reports[0].sessionID).toBe("behavior");
	expect(status.ready).toBe(false);
});

test("the full tool flow persists independent scores and never treats a high score as approval", async () => {
	const app = await harness();
	const planID = await start(app);
	await expect(app.call("review_finish", { ...conclusionInput(), planID })).rejects.toThrow("Missing advisor reports");
	await Promise.all(["behavior", "design"].map((id) => app.call("review_submit", { ...reportInput(id), planID }, id)));
	const result = await app.call("review_finish", { ...conclusionInput(), planID });
	expect(result.content).toContain("Lead synthesis");
	expect(result.content).toContain("not user approval");
	expect(await app.service.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).toEqual([]);
	app.changeHead();
	expect((await app.service.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).join(" ")).toContain("stale");
});

test("late reports, changed checkouts, and stale rounds cannot be accepted", async () => {
	const app = await harness();
	const oldID = await start(app);
	const newResult = JSON.parse((await app.call("review_plan", planInput(), "lead", "new-call")).content as string);
	await expect(app.call("review_plan", planInput())).rejects.toThrow("no longer active");
	await expect(app.call("review_submit", { ...reportInput(), planID: oldID }, "behavior")).rejects.toThrow("active round");
	app.dirty();
	await expect(app.call("review_submit", { ...reportInput(), planID: newResult.planID }, "behavior")).rejects.toThrow("Tracked changes");
	app.changeHead();
	await expect(app.call("review_finish", { ...conclusionInput(), planID: newResult.planID })).rejects.toThrow("stale");
});

test("an incomplete panel can record an honest abstention without granting a pass", async () => {
	const app = await harness();
	const planID = await start(app);
	const input = { ...conclusionInput(), planID, recommendation: "abstain", summary: "Review access is missing." };
	input.scores.correctness = { value: null, reason: "Could not inspect the service." };
	expect((await app.call("review_finish", input)).content).toContain("abstain");
	expect((await app.service.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).join(" ")).toContain("Missing advisor reports");
});

test("review storage is durable across service reloads and cannot reuse another lead's round", async () => {
	const app = await harness();
	expect(await app.service.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).toContain("No advisor panel review is recorded");
	const planID = await start(app);
	await Promise.all(["behavior", "design"].map((id) => app.call("review_submit", { ...reportInput(id), planID }, id)));
	await app.call("review_finish", { ...conclusionInput(), planID });
	const reloaded = await app.reload();
	expect(await reloaded.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).toEqual([]);
	const other = { ...app.entry, sessionID: "new-lead" };
	expect((await reloaded.problems(other, "/workspace", AbortSignal.timeout(1000))).join(" ")).toContain("another lead");
});

test("a session cannot submit in a second round, even when creation times share a clock tick", async () => {
	const app = await harness();
	const planID = await start(app);
	await app.call("review_submit", { ...reportInput(), planID }, "behavior");
	const next = JSON.parse((await app.call("review_plan", planInput(), "lead", "next-round")).content as string);
	await expect(app.call("review_submit", { ...reportInput(), planID: next.planID }, "behavior")).rejects.toThrow("fresh");
});

test("an advisor from before the round cannot submit, and a dirty lead cannot finish", async () => {
	const app = await harness();
	const planID = await start(app);
	app.oldAdvisor();
	await expect(app.call("review_submit", { ...reportInput(), planID }, "behavior")).rejects.toThrow("fresh");
	const other = await harness();
	const nextID = await start(other);
	await Promise.all(["behavior", "design"].map((id) => other.call("review_submit", { ...reportInput(id), planID: nextID }, id)));
	other.dirty();
	await expect(other.call("review_finish", { ...conclusionInput(), planID: nextID })).rejects.toThrow("Tracked changes");
});

test("a revise outcome can retain unresolved blocking findings without passing the gate", async () => {
	const app = await harness();
	const planID = await start(app);
	const report = reportInput();
	await app.call("review_submit", { ...report, planID, findings: [{ id: "race", domain: "correctness", severity: "blocker", title: "Duplicate delivery", location: "worker.ts:12", evidence: "Two writes race.", recommendation: "Add a constraint." }] }, "behavior");
	await app.call("review_submit", { ...reportInput("design"), planID }, "design");
	const result = await app.call("review_finish", { ...conclusionInput(), planID, recommendation: "revise", summary: "Fix the duplicate delivery defect." });
	expect(result.content).toContain("revise");
	expect((await app.service.problems(app.entry, "/workspace", AbortSignal.timeout(1000))).join(" ")).toContain("race");
});

test("status is versioned JSON before a plan, during review, and after completion", async () => {
	const app = await harness();
	const initial = JSON.parse((await app.call("review_status", {})).content as string);
	expect(initial).toMatchObject({ version: 1, planID: null, round: null, ready: false, freshness: "not_checked", missingAssignments: [] });
	const planID = await start(app);
	const pending = JSON.parse((await app.call("review_status", {})).content as string);
	expect(pending).toMatchObject({ version: 1, planID, currentRevision: revision, ready: false, freshness: "current" });
	expect(pending.round.plan.advisors).toHaveLength(2);
	expect(pending.missingAssignments.map((item: { id: string }) => item.id)).toEqual(["behavior", "design"]);
	expect(pending.missingAssignments[0].prompt).toContain("shepherd.review_assignment");
	await Promise.all(["behavior", "design"].map((id) => app.call("review_submit", { ...reportInput(id), planID }, id)));
	await app.call("review_finish", { ...conclusionInput(), planID });
	const before = JSON.stringify([...app.stored]);
	const finished = JSON.parse((await app.call("review_status", {})).content as string);
	expect(finished).toMatchObject({ ready: true, freshness: "current", missingAssignments: [] });
	expect(finished.round.reports).toHaveLength(2);
	expect(finished.round.conclusion.scores.shouldMerge.value).toBe(90);
	expect(finished.brief).toContain("Lead synthesis");
	expect(JSON.stringify([...app.stored])).toBe(before);
});

test("new panels enable recovery and the lead can hold it across new rounds without granting approval", async () => {
	const app = await harness();
	expect(JSON.parse((await app.call("review_status", {})).content as string).recovery).toBeNull();
	await expect(app.call("review_recovery", { paused: true, reason: "Waiting for the user" })).rejects.toThrow("No advisor panel");
	await start(app);
	expect(JSON.parse((await app.call("review_status", {})).content as string).recovery).toEqual({ paused: false, reason: "Review is active" });
	for (const id of ["origin", "behavior", "helper", "foreign", "grandchild"]) {
		await expect(app.call("review_recovery", { paused: false, reason: "Resume" }, id)).rejects.toThrow();
	}
	await app.call("review_recovery", { paused: true, reason: "The user stopped edits and release" });
	await app.reload();
	await app.call("review_plan", planInput(), "lead", "new-round");
	let status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.recovery).toEqual({ paused: true, reason: "The user stopped edits and release" });
	expect(status.ready).toBe(false);
	await expect(app.call("review_recovery", { paused: false, reason: " " })).rejects.toThrow();
	await app.call("review_recovery", { paused: false, reason: "Original instruction permits review work again" }, "lead", "resume");
	status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.recovery.paused).toBe(false);
	expect(status.ready).toBe(false);
});

test("status returns saved evidence without claiming a pass when stale, offline, or corrupt", async () => {
	for (const failure of ["stale", "offline", "corrupt"]) {
		const app = await harness();
		const planID = await start(app);
		if (failure === "stale") app.changeHead();
		if (failure === "offline") app.offline();
		if (failure === "corrupt") app.stored.set(`review-round/o/r/1/${planID}`, { broken: true });
		const status = JSON.parse((await app.call("review_status", {})).content as string);
		expect(status.ready).toBe(false);
		expect(status.freshness).toBe(failure === "stale" ? "stale" : "unknown");
		expect(status.problems.length).toBeGreaterThan(0);
		if (failure !== "corrupt") expect(status.round.id).toBe(planID);
		if (failure === "offline") {
			expect(status.currentRevision).toBeNull();
			expect(status.missingAssignments).toHaveLength(2);
			expect(status.brief).not.toContain("Review gate: complete");
		}
	}
});

test("broken reminder state does not hide saved reports from status or claim a pass", async () => {
	const app = await harness();
	const planID = await start(app);
	await app.call("review_submit", { ...reportInput(), planID }, "behavior");
	app.stored.set("review-recovery/o/r/1", { broken: true });
	const status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.round.reports).toHaveLength(1);
	expect(status).toMatchObject({ ready: false, freshness: "unknown", recovery: null });
	expect(status.problems.join(" ")).toContain("recovery");
});

test("advisors retrieve only their own pinned assignment, including when GitHub is offline", async () => {
	const app = await harness();
	const planID = await start(app);
	for (const session of ["lead", "origin", "helper", "foreign", "grandchild"]) {
		await expect(app.call("review_assignment", { planID, advisorID: "behavior" }, session)).rejects.toThrow();
	}
	const design = { ...reportInput("design"), planID, limitations: ["OTHER-ADVISOR-PRIVATE-EVIDENCE"] };
	await app.call("review_submit", design, "design");
	app.offline();
	const result = JSON.parse((await app.call("review_assignment", { planID, advisorID: "behavior" }, "behavior")).content as string);
	expect(result).toMatchObject({ version: 1, planID, revision, advisor: { id: "behavior" } });
	expect(result.prompt).toContain("Submit once with shepherd.review_submit");
	expect(result.prompt).toContain("shepherd.review_assignment");
	expect(result).not.toHaveProperty("reports");
	expect(JSON.stringify(result)).not.toContain("OTHER-ADVISOR-PRIVATE-EVIDENCE");
	expect(JSON.stringify(result)).not.toContain("Check reuse and test evidence independently.");
	await expect(app.call("review_assignment", { planID, advisorID: "design" }, "behavior")).rejects.toThrow("one advisor");
	await expect(app.call("review_assignment", { planID: "old", advisorID: "behavior" }, "behavior")).rejects.toThrow("active round");
});

test("assignment recovery cannot claim a nonexistent seat or change the submitted identity", async () => {
	const app = await harness();
	const planID = await start(app);
	await expect(app.call("review_assignment", { planID, advisorID: "unknown" }, "behavior")).rejects.toThrow("Unknown advisor");
	await expect(app.call("review_assignment", { planID, advisorID: "behavior", sessionID: "design" }, "behavior")).rejects.toThrow("Unexpected field");
	await app.call("review_assignment", { planID, advisorID: "behavior" }, "behavior");
	await expect(app.call("review_submit", { ...reportInput("design"), planID }, "behavior")).rejects.toThrow("one advisor");
	await app.call("review_submit", { ...reportInput(), planID }, "behavior");
	await app.call("review_submit", { ...reportInput(), planID }, "behavior");
	expect((await app.call("review_assignment", { planID, advisorID: "behavior" }, "behavior")).content).toContain(planID);
});

test("old in-flight report bindings remain compatible with assignment recovery", async () => {
	const app = await harness();
	const planID = await start(app);
	app.stored.set("review-advisor/behavior", planID);
	await app.call("review_submit", { ...reportInput(), planID }, "behavior");
	expect(JSON.parse((await app.call("review_assignment", { planID, advisorID: "behavior" }, "behavior")).content as string).advisor.id).toBe("behavior");
	expect(app.stored.get("review-advisor/behavior")).toBe(planID);
});

test("selection guidance prefers 3–5 focused multi-domain advisors but preserves lead discretion", async () => {
	const app = await harness();
	expect(PANEL_GUIDANCE).toContain("3–5");
	expect(PANEL_GUIDANCE).toContain("two");
	expect(PANEL_GUIDANCE).toContain("related domains");
	const catalog = JSON.parse((await app.call("review_domains", {})).content as string);
	expect(catalog.panelGuidance).toBe(PANEL_GUIDANCE);
	const input = { ...planInput(), rationale: "Small low-risk fix; two distinct views cover the changed behavior." };
	const output = JSON.parse((await app.call("review_plan", input)).content as string);
	expect(output.advisors).toHaveLength(2); // A preference, not a new gate.
	const status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.round.plan.rationale).toBe(input.rationale);
	expect(parsePlan(planInput()).advisors).toHaveLength(2); // Existing rounds still load.
	const broad = planInput();
	broad.advisors.push({ id: "safety", domains: ["security", "recovery"], focus: "An independent failure and trust-boundary view." });
	expect(parsePlan(broad).advisors).toHaveLength(3);
});

test("three advisors can recover their tasks and complete a focused multi-domain panel", async () => {
	const app = await harness();
	const input = planInput();
	input.advisors[0].domains = ["requirements", "correctness", "compatibility", "recovery", "scope"];
	input.advisors[1].domains = ["prior-art", "simplicity", "consistency", "tests", "evidence"];
	input.advisors.push({ id: "safety", domains: ["security", "recovery", "tests"], focus: "Trust boundaries and failure evidence." });
	const planned = JSON.parse((await app.call("review_plan", input)).content as string);
	app.addAdvisor("safety");
	await Promise.all(input.advisors.map(async (advisor) => {
		const assignment = JSON.parse((await app.call("review_assignment", { planID: planned.planID, advisorID: advisor.id }, advisor.id)).content as string);
		expect(assignment.prompt).toBe(planned.advisors.find((item: { id: string }) => item.id === advisor.id).prompt);
		await app.call("review_submit", {
			...reportInput(), planID: planned.planID, advisorID: advisor.id,
			assessments: advisor.domains.map((domain) => ({ domain, status: "assessed", summary: "Verified changed behavior.", evidence: ["worker.ts:12; regression test passed"] })),
		}, advisor.id);
	}));
	await app.call("review_finish", { ...conclusionInput(), planID: planned.planID });
	const status = JSON.parse((await app.call("review_status", {})).content as string);
	expect(status.round.reports).toHaveLength(3);
	expect(status.ready).toBe(true);
	expect(status.missingAssignments).toEqual([]);
});
