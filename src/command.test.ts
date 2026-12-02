import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./command";

test.skipIf(process.platform !== "darwin" || !existsSync(join(homedir(), ".opencode", "bin", "opencode")))(
	"the macOS service can run its OpenCode CLI with a system-only PATH",
	async () => {
		const previous = process.env.PATH;
		process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
		try {
			const result = await exec("opencode", ["--version"], tmpdir(), AbortSignal.timeout(5000));
			expect(result.code).toBe(0);
			expect(result.stdout.trim()).toMatch(/^opencode v\d+\.\d+\.\d+/);
		} finally {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
		}
	},
);

test.skipIf(process.platform !== "darwin" || !["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].some(existsSync))(
	"the macOS service can run Homebrew gh with a system-only PATH",
	async () => {
		const previous = process.env.PATH;
		process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
		try {
			const result = await exec("gh", ["--version"], tmpdir(), AbortSignal.timeout(5000));
			expect(result.code).toBe(0);
			expect(result.stdout).toStartWith("gh version ");
		} finally {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
		}
	},
);

test("an explicit PATH gh takes precedence over the Homebrew fallback", async () => {
	const directory = mkdtempSync(join(tmpdir(), "shepherd-gh-path-"));
	const previous = process.env.PATH;
	writeFileSync(join(directory, "gh"), "#!/bin/sh\nprintf 'path-first-gh\\n'\n", { mode: 0o700 });
	process.env.PATH = directory;
	try {
		const result = await exec("gh", ["--version"], directory, AbortSignal.timeout(5000));
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("path-first-gh\n");
	} finally {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("other commands and the parent process keep the configured PATH", async () => {
	const previous = process.env.PATH;
	const configured = "/usr/bin:/bin:/usr/sbin:/sbin";
	process.env.PATH = configured;
	try {
		const result = await exec("/bin/sh", ["-c", "printf '%s' \"$PATH\""], tmpdir(), AbortSignal.timeout(5000));
		expect(result.code).toBe(0);
		expect(result.stdout).toBe(configured);
		expect(process.env.PATH).toBe(configured);
	} finally {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
	}
});
