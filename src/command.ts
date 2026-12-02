import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export function exec(
	command: string,
	args: readonly string[],
	cwd: string,
	signal: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		// launchd gives the macOS service only system paths. Keep explicit PATH tools first.
		const env = ["gh", "opencode"].includes(command) && process.platform === "darwin"
			? { ...process.env, PATH: [process.env.PATH ?? "/usr/bin:/bin", "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".opencode", "bin")].join(delimiter) }
			: process.env;
		const child = spawn(command, args, { cwd, signal, env, stdio: ["ignore", "pipe", "pipe"] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }),
		);
	});
}
