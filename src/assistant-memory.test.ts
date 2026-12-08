import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAssistantMemory, localDate, trimBudget } from "./assistant-memory";

describe("assistant-memory", () => {
	test("returns memory paths even when directory does not exist", async () => {
		const dir = join(tmpdir(), `assistant-memory-missing-${Date.now()}`);
		const now = new Date(2026, 11, 7, 12, 0, 0);
		const block = await loadAssistantMemory(dir, now);
		expect(block).toContain(`Curated memory: ${join(dir, "MEMORY.md")}`);
		expect(block).toContain(`Today's daily note: ${join(dir, "daily", "2026-12-07.md")}`);
		expect(block).not.toContain("### MEMORY.md");
		expect(block).not.toContain("### Daily Note");
	});

	test("loads MEMORY.md and today's daily note, ignoring other days", async () => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-memory-"));
		try {
			await mkdir(join(dir, "daily"), { recursive: true });
			await writeFile(join(dir, "MEMORY.md"), "- Prefers short answers.\n");
			await writeFile(join(dir, "daily", "2026-12-07.md"), "- Set up heartbeats.\n");
			await writeFile(join(dir, "daily", "2026-12-06.md"), "- Yesterday's note.\n");

			const block = await loadAssistantMemory(dir, new Date(2026, 11, 7, 15, 0, 0));
			expect(block).toContain("### MEMORY.md\n- Prefers short answers.");
			expect(block).toContain("### Daily Note (2026-12-07)\n- Set up heartbeats.");
			expect(block).not.toContain("Yesterday's note");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("trims by line and byte budget", () => {
		const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
		const byLines = trimBudget(lines, 3, 10_000);
		expect(byLines.truncated).toBe(true);
		expect(byLines.text).toBe("line 0\nline 1\nline 2");

		const byBytes = trimBudget("a".repeat(200), 200, 50);
		expect(byBytes.truncated).toBe(true);
		expect(Buffer.byteLength(byBytes.text, "utf8")).toBeLessThanOrEqual(50);
	});

	test("formats local date as YYYY-MM-DD", () => {
		expect(localDate(new Date(2026, 0, 5))).toBe("2026-01-05");
	});
});
