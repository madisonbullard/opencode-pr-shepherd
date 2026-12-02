import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "./command";

// OpenCode unloads a folder after 60 minutes without session activity there. Session renames
// are not activity, and nothing else happens in the poller's folder. This project config
// keeps that folder, and so the poller, loaded until OpenCode stops.
const CONFIG = `${JSON.stringify({ experimental: { location_idle_timeout: false } }, null, "\t")}\n`;

export function pin(directory: string) {
	const file = join(directory, "opencode.json");
	let current: string | undefined;
	try {
		current = readFileSync(file, "utf8");
	} catch {}
	if (current === CONFIG) return;
	// Every folder runs this at load. Replace the file in one step, so OpenCode never reads half of it.
	const temporary = join(directory, `.opencode.json.${randomUUID()}`);
	writeFileSync(temporary, CONFIG);
	renameSync(temporary, file);
}

// Loads the poller's folder, for example after OpenCode restarts. The location API loads a
// folder; a session update does not.
export async function wake(directory: string, signal: AbortSignal, run = exec) {
	const path = `/api/location?location[directory]=${encodeURIComponent(directory)}`;
	const result = await run("opencode", ["api", "get", path], directory, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
	if (result.code !== 0) throw new Error(result.stderr.trim() || `opencode exited with code ${result.code}`);
}
