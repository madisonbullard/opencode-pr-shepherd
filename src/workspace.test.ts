import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./command";
import { verifyWorktree } from "./workspace";

test("verifies a real linked worktree against PR identity, head, cleanliness, and active sessions", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "shepherd-worktree-")));
	const checkout = join(root, "source");
	const worktree = join(root, "linked");
	const pr = { owner: "acme", repo: "app", number: 1, url: "https://github.com/acme/app/pull/1", title: "fix: test" };
	const signal = AbortSignal.timeout(10_000);
	const git = async (cwd: string, ...args: string[]) => {
		const result = await exec("git", args, cwd, signal);
		if (result.code) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	try {
		await git(root, "init", checkout);
		await git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base");
		const head = await git(checkout, "rev-parse", "HEAD");
		await git(checkout, "remote", "add", "origin", "git@github.com:Acme/App.git");
		await git(checkout, "worktree", "add", "--detach", worktree, head);
		const verify = (directory = worktree, expected = head, active: string[] = []) =>
			verifyWorktree(pr, directory, expected, async () => active, signal);
		expect((await verify()).directory).toBe(worktree);
		await expect(verify(checkout)).rejects.toThrow("linked Git worktree");
		await expect(verify(worktree, "0".repeat(40))).rejects.toThrow("current PR head");
		await expect(verify(worktree, head, [worktree])).rejects.toThrow("active session");
		await git(checkout, "remote", "set-url", "origin", "https://github.com/acme/other");
		await expect(verify()).rejects.toThrow("tracked PR repository");
		await git(checkout, "remote", "set-url", "origin", "https://github.com/acme/app.git");
		await writeFile(join(worktree, "user-work"), "uncommitted");
		await expect(verify()).rejects.toThrow("unpreserved changes");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
