import { DOMAINS, parsePlan, parseReport, type Round } from "./review";

export const revision = { head: "a".repeat(40), base: "b".repeat(40) };
export const scores = () => Object.fromEntries(["completeness", "correctness", "robustness", "simplicity", "shouldMerge"].map((key) => [key, { value: 90, reason: "Checked the changed paths and their tests." }]));
export const planInput = () => ({
	brief: "Prevent duplicate work after a retry.",
	advisors: [
		{ id: "behavior", domains: DOMAINS.filter((domain) => domain.baseline).map((domain) => domain.id), focus: "Check behavior and failure cases." },
		{ id: "design", domains: ["prior-art", "simplicity", "tests"], focus: "Check reuse and test evidence independently." },
	],
	excluded: DOMAINS.filter((domain) => !domain.baseline).map((domain) => ({ domain: domain.id, reason: "No related behavior changes; checked the touched paths." })),
});
export function round(): Round {
	return { id: "round-one", leadSessionID: "lead", revision, createdAt: "2026-12-01", requestID: "request-one", plan: parsePlan(planInput()), reports: [] };
}
export function reportInput(advisorID = "behavior") {
	const advisor = planInput().advisors.find((item) => item.id === advisorID)!;
	return {
		planID: "round-one", advisorID, revision,
		assessments: advisor.domains.map((domain) => ({ domain, status: "assessed", summary: "Checked changed code and callers.", evidence: ["worker.ts:12 and worker.test.ts:30"] })),
		scores: scores(), confidence: "high", findings: [], limitations: ["No production load test."],
	};
}
export function completeRound(): Round {
	const result = round();
	result.reports = result.plan.advisors.map((advisor) => ({
		...parseReport(reportInput(advisor.id)), sessionID: `child-${advisor.id}`, submittedAt: "2026-12-01",
	}));
	return result;
}
export const conclusionInput = () => ({
	planID: "round-one", scores: scores(), confidence: "high", recommendation: "merge",
	summary: "Behavior and failure paths are covered. No blocking defects remain.",
	disagreements: "None. Both advisors reached the same result independently.", dispositions: [],
});
