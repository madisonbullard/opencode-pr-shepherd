import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { exec } from "./command";
import { pin, wake } from "./coordinator";

const root = mkdtempSync(join(tmpdir(), "shepherd-coordinator-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const directory = "/state with spaces/pr-shepherd";
const locationPath = `/api/location?location[directory]=${encodeURIComponent(directory)}`;
const idleTimeout = (folder: string) => JSON.parse(readFileSync(join(folder, "opencode.json"), "utf8")).experimental.location_idle_timeout;

test("pin keeps the poller's folder loaded while no session is active", () => {
	const folder = mkdtempSync(join(root, "pin-"));
	pin(folder);
	expect(idleTimeout(folder)).toBe(false);
	const written = statSync(join(folder, "opencode.json")).mtimeMs;
	pin(folder);
	expect(statSync(join(folder, "opencode.json")).mtimeMs).toBe(written);
	expect(readdirSync(folder)).toEqual(["opencode.json"]);
});

test("pin restores the setting after the file changes", () => {
	const folder = mkdtempSync(join(root, "pin-"));
	writeFileSync(join(folder, "opencode.json"), JSON.stringify({ experimental: { location_idle_timeout: "60 minutes" } }));
	pin(folder);
	expect(idleTimeout(folder)).toBe(false);
});

test("wake loads the poller's folder and changes no session", async () => {
	const calls: { args: readonly string[]; cwd: string }[] = [];
	const run: typeof exec = async (command, args, cwd) => {
		expect(command).toBe("opencode");
		calls.push({ args, cwd });
		return { code: 0, stdout: "{}", stderr: "" };
	};
	await wake(directory, AbortSignal.timeout(1000), run);
	expect(calls).toEqual([{ args: ["api", "get", locationPath], cwd: directory }]);
});

test("a failed wake is reported, not treated as success", async () => {
	const run: typeof exec = async () => ({ code: 1, stdout: "", stderr: "Location not found" });
	await expect(wake(directory, AbortSignal.timeout(1000), run)).rejects.toThrow("Location not found");
});

test("wake passes cancellation to the child command", async () => {
	const controller = new AbortController();
	controller.abort(new Error("Plugin unloaded"));
	const run: typeof exec = async (_command, _args, _cwd, signal) => {
		signal.throwIfAborted();
		throw new Error("Child command should not start");
	};
	await expect(wake(directory, controller.signal, run)).rejects.toThrow("Plugin unloaded");
});
