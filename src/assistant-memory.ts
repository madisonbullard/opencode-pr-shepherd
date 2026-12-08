// Two-tier Markdown memory for the assistant: curated MEMORY.md + daily notes.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_MEMORY_DIR = "~/.local/state/pr-shepherd/memory";
export const MAX_MEMORY_LINES = 200;
export const MAX_MEMORY_BYTES = 16_384;
export const MAX_DAILY_BYTES = 4_096;

export function localDate(now: Date): string {
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

export function trimBudget(text: string, maxLines: number, maxBytes: number): { text: string; truncated: boolean } {
	const lines = text.trimEnd().split("\n");
	let truncated = lines.length > maxLines;
	let kept = lines.slice(0, maxLines).join("\n");
	if (Buffer.byteLength(kept, "utf8") > maxBytes) {
		truncated = true;
		while (kept.length > 0 && Buffer.byteLength(kept, "utf8") > maxBytes) {
			kept = kept.slice(0, Math.max(0, kept.length - Math.ceil((Buffer.byteLength(kept, "utf8") - maxBytes) / 2)));
		}
		kept = kept.trimEnd();
	}
	return { text: kept, truncated };
}

async function readOptional(path: string): Promise<string | undefined> {
	try {
		const content = await readFile(path, "utf8");
		return content.trim() ? content : undefined;
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function loadAssistantMemory(memoryDir: string, now: Date = new Date()): Promise<string> {
	const today = localDate(now);
	const corePath = join(memoryDir, "MEMORY.md");
	const dailyPath = join(memoryDir, "daily", `${today}.md`);
	const [coreRaw, dailyRaw] = await Promise.all([readOptional(corePath), readOptional(dailyPath)]);

	const parts = [
		"## Assistant Memory",
		`Curated memory: ${corePath}`,
		`Today's daily note: ${dailyPath}`,
	];

	if (coreRaw) {
		const core = trimBudget(coreRaw, MAX_MEMORY_LINES, MAX_MEMORY_BYTES);
		parts.push(`### MEMORY.md\n${core.text}${core.truncated ? "\n\n[Truncated to budget. Prune stale entries.]" : ""}`);
	}

	if (dailyRaw) {
		const daily = trimBudget(dailyRaw, MAX_MEMORY_LINES, MAX_DAILY_BYTES);
		parts.push(`### Daily Note (${today})\n${daily.text}${daily.truncated ? "\n\n[Truncated to budget.]" : ""}`);
	}

	return parts.join("\n\n");
}
