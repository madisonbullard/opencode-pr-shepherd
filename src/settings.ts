// Top-level plugin settings. Every feature is on unless the config turns it off.
//
// "options": {
//   "features": { "prLeads": true, "reviewRequests": true, "assistant": true },
//   "reviewRequests": { "orgs": ["sureapp"], "dryRun": false, "policyDir": "~/path", "pollMs": 300000 },
//   "assistant": { "digestHour": 9, "workWindowDays": 14 }
// }
import { homedir } from "node:os";
import { DEFAULT_MEMORY_DIR } from "./assistant-memory";

export type Features = { prLeads: boolean; reviewRequests: boolean; assistant: boolean };

export type ReviewSettings = {
	// Only PRs in these GitHub orgs or users are reviewed. Empty means every owner.
	orgs: string[];
	// Write the review to a local report instead of posting it to GitHub.
	dryRun: boolean;
	// Optional private folder with review and voice rules (Markdown with frontmatter).
	policyDir: string | undefined;
	pollMs: number;
};

export type AssistantSettings = {
	// Local hour (0-23) for the daily digest.
	digestHour: number;
	// How far back recent OpenCode sessions count as current work.
	workWindowDays: number;
	// Folder holding MEMORY.md and daily/YYYY-MM-DD.md for the assistant.
	memoryDir: string;
};

export type Settings = { features: Features; reviewRequests: ReviewSettings; assistant: AssistantSettings };

type Options = { [key: string]: unknown };

function section(options: Options, name: string): Options {
	const value = options[name];
	return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

function flag(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function count(value: unknown, fallback: number, min: number, max: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function expand(path: string): string {
	return path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
}

export function settings(options: Options): Settings {
	const features = section(options, "features");
	const review = section(options, "reviewRequests");
	const assistant = section(options, "assistant");
	const orgs = Array.isArray(review.orgs) ? review.orgs.filter((org): org is string => typeof org === "string" && org.trim() !== "").map((org) => org.trim().toLowerCase()) : [];
	return {
		features: {
			prLeads: flag(features.prLeads, true),
			reviewRequests: flag(features.reviewRequests, true),
			assistant: flag(features.assistant, true),
		},
		reviewRequests: {
			orgs,
			dryRun: flag(review.dryRun, false),
			policyDir: typeof review.policyDir === "string" && review.policyDir.trim() ? expand(review.policyDir.trim()) : undefined,
			pollMs: count(review.pollMs, 300_000, 60_000, 86_400_000),
		},
		assistant: {
			digestHour: count(assistant.digestHour, 9, 0, 23),
			workWindowDays: count(assistant.workWindowDays, 14, 1, 90),
			memoryDir: expand(typeof assistant.memoryDir === "string" && assistant.memoryDir.trim() ? assistant.memoryDir.trim() : DEFAULT_MEMORY_DIR),
		},
	};
}
