import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { exec } from "./command";
import type { PullRequest } from "./core";

export type Worktree = { directory: string; gitDir: string };

export async function verifyWorktree(
	pr: PullRequest,
	path: string,
	head: string,
	activeDirectories: () => Promise<string[]>,
	signal: AbortSignal,
): Promise<Worktree> {
	if (!isAbsolute(path)) throw new Error("Use an absolute worktree directory");
	const directory = await realpath(path);
	const git = async (...args: string[]) => {
		const result = await exec("git", args, directory, signal);
		if (result.code !== 0) throw new Error(`Could not verify worktree: git ${args[0]} failed`);
		return result.stdout.trimEnd();
	};
	const [gitPath, commonPath, top, localHead] = (await git(
		"rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel", "HEAD",
	)).split("\n");
	if (!gitPath || !commonPath || !top || await realpath(top) !== directory) throw new Error("Expected a Git worktree root");
	const gitDir = await realpath(gitPath);
	if (gitDir === await realpath(commonPath)) throw new Error("Expected a linked Git worktree, not the source checkout");
	const remote = (await git("remote", "get-url", "origin"))
		.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
	if (remote?.[1].toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase()) throw new Error("Worktree origin does not match the tracked PR repository");
	if (localHead !== head) throw new Error("Worktree HEAD does not match the current PR head");
	for (const active of await activeDirectories()) {
		const child = relative(directory, await realpath(active));
		if (child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))) {
			throw new Error("Another active session is in the recorded worktree");
		}
	}
	if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) throw new Error("Worktree has unpreserved changes");
	return { directory, gitDir };
}
