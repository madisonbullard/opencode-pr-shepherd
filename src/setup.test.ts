import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { applyChanges, type Change } from "./setup-config";

const script = fileURLToPath(new URL("./setup.ts", import.meta.url));
let dir: string;
let config: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "shepherd-setup-test-"));
	config = join(dir, "opencode.jsonc");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
	return Bun.spawnSync([process.execPath, script, "--non-interactive", "--config", config, "--json", ...args], {
		cwd: dir, stdin: "ignore", stderr: "pipe", stdout: "pipe",
	});
}

test("previews and installs the full setup; reruns have no changes", () => {
	const project = join(dir, "project");
	const policy = join(dir, "private-policy");
	mkdirSync(project);
	mkdirSync(policy);
	const args = [
		"--owner", "Ada", "--pr-leads", "on", "--outcome-coalesce-ms", "0",
		"--review-requests", "live", "--review-orgs", "Acme,Other,ACME", "--policy-dir", policy, "--review-poll-ms", "60000",
		"--assistant", "on", "--digest-hour", "0", "--work-window-days", "28",
		"--model", "pr-planner=openrouter/google/gemini-4-neon", "--model", "pr-reviewer=openrouter/anthropic/claude-opus-5.5",
		"--project", project, "--project-model", "pr-planner=openai/gpt-6.2-sol#high",
	];
	const preview = run("--dry-run", ...args);
	expect(preview.exitCode).toBe(0);
	expect(JSON.parse(preview.stdout.toString())).toMatchObject({ applied: false, files: { length: 10 } });
	expect(existsSync(config)).toBe(false);
	expect(existsSync(join(dir, "agents"))).toBe(false);

	const installed = run(...args);
	expect(installed.exitCode).toBe(0);
	const status = JSON.parse(installed.stdout.toString());
	expect(status).toMatchObject({
		applied: true,
		options: {
			owner: "Ada", features: { prLeads: true, reviewRequests: true, assistant: true },
			reviewRequests: { orgs: ["acme", "other"], dryRun: false, policyDir: policy, pollMs: 60_000 },
			assistant: { digestHour: 0, workWindowDays: 28 }, outcomeCoalesceMs: 0,
		},
	});
	expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({
		plugins: [{ package: status.package, options: status.options }],
		agents: {
			"pr-planner": { model: "openrouter/google/gemini-4-neon" },
			"pr-reviewer": { model: "openrouter/anthropic/claude-opus-5.5" },
		},
	});
	expect(JSON.parse(readFileSync(join(project, "opencode.jsonc"), "utf8")).agents["pr-planner"].model).toBe("openai/gpt-6.2-sol#high");
	for (const change of status.files.filter((file: { kind: string }) => file.kind === "link")) {
		expect(existsSync(readlinkSync(change.path))).toBe(true);
	}
	expect(lstatSync(config).mode & 0o777).toBe(0o600);
	const again = run("--project", project);
	expect(again.exitCode).toBe(0);
	expect(JSON.parse(again.stdout.toString())).toMatchObject({ applied: false, files: [] });
});

test("updates a symlinked JSONC config without losing comments, other plugins, or custom fields", () => {
	const target = join(dir, "tracked.jsonc");
	writeFileSync(target, `{
  // My settings
  "model": "example/global",
  "agent": { "pr-lead": { "model": "example/lead", "temperature": 0 } },
  "plugin": [["other-legacy-plugin", { "foo": true }]],
  "plugins": [
    "example-plugin",
    {
      "package": "opencode-pr-shepherd",
      "options": {
        // Keep this note
        "owner": "Pat",
        "reviewRequests": { "dryRun": true, "futureOption": true },
      },
    },
  ],
}\n`, { mode: 0o640 });
	symlinkSync("tracked.jsonc", config);
	const result = run("--owner", "Ada", "--model", "pr-lead=inherit");
	expect(result.exitCode).toBe(0);
	expect(readlinkSync(config)).toBe("tracked.jsonc");
	expect(lstatSync(target).mode & 0o777).toBe(0o640);
	const text = readFileSync(config, "utf8");
	expect(text).toContain("// My settings");
	expect(text).toContain("// Keep this note");
	const data = parse(text);
	expect(data).toMatchObject({
		model: "example/global", agent: { "pr-lead": { temperature: 0 } },
		plugin: [["other-legacy-plugin", { foo: true }]],
		plugins: ["example-plugin", { options: { owner: "Ada", reviewRequests: { dryRun: true, futureOption: true } } }],
	});
	expect(data.agent["pr-lead"].model).toBeUndefined();
});

test("updates a legacy plugin tuple while preserving its options and other tuples", () => {
	writeFileSync(config, JSON.stringify({
		plugin: [["other-plugin", { custom: 2 }], ["opencode-pr-shepherd", { owner: "Ada", custom: 1 }]],
	}));
	const result = run("--review-requests", "off");
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({
		plugin: [["other-plugin", { custom: 2 }], [expect.stringContaining("shepherd"), {
			owner: "Ada", custom: 1, features: { reviewRequests: false },
		}]],
	});
});

test("clears the only model pin in a JSONC agent with a trailing comma", () => {
	const project = join(dir, "project");
	mkdirSync(project);
	const projectFile = join(project, "opencode.jsonc");
	writeFileSync(projectFile, `{"agents":{"pr-planner":{"model":"example/model" /* keep */,},},}`);
	const result = run("--project", project, "--project-model", "pr-planner=global");
	expect(result.exitCode).toBe(0);
	const text = readFileSync(projectFile, "utf8");
	expect(text).toContain("/* keep */");
	expect(parse(text).agents["pr-planner"]).toEqual({});
});

test("defaults to no review requests and refuses to overwrite custom agents", () => {
	const preview = run("--dry-run");
	expect(preview.exitCode).toBe(0);
	expect(JSON.parse(preview.stdout.toString()).options.features.reviewRequests).toBe(false);
	expect(JSON.parse(preview.stdout.toString()).models).toEqual({
		"pr-lead": "openrouter/openai/gpt-6-luna#high",
		"pr-planner": "openrouter/google/gemini-4-neon#high",
	});

	mkdirSync(join(dir, "agents"));
	const path = join(dir, "agents", "pr-planner.md");
	writeFileSync(path, "My custom agent");
	const result = run("--replace-agent-links");
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("custom agent file");
	expect(readFileSync(path, "utf8")).toBe("My custom agent");
	expect(existsSync(config)).toBe(false);
	expect(existsSync(join(dir, "agents", "pr-lead.md"))).toBe(false);
});

test("agent definitions leave model selection to OpenCode config", () => {
	const builtIn = new URL("../agents/", import.meta.url);
	for (const agent of ["pr-lead", "pr-planner", "pr-advisor", "pr-reviewer", "pr-review-finder", "pr-review-skeptic", "pr-review-writer", "assistant"]) {
		const frontmatter = readFileSync(new URL(`${agent}.md`, builtIn), "utf8").split(/^---\r?$/m, 3)[1];
		expect(frontmatter).toBeDefined();
		expect(frontmatter).not.toMatch(/^(model|variant):/m);
	}
});

test("invalid flags and invalid config do not write anything", () => {
	expect(run("--digest-hour", "24").exitCode).toBe(1);
	expect(run("--review-requests", "live", "--review-orgs", "acme,").exitCode).toBe(1);
	expect(run("--project-model", "pr-lead=example/model").exitCode).toBe(1);
	expect(run("--model", "build=example/model").exitCode).toBe(1);
	expect(existsSync(config)).toBe(false);
	writeFileSync(config, "{invalid");
	expect(run().exitCode).toBe(1);
	expect(readFileSync(config, "utf8")).toBe("{invalid");
});

test("rolls back earlier writes if a destination changes after the preview", () => {
	const path = join(dir, "pr-lead.md");
	writeFileSync(config, "external edit");
	const changes: Change[] = [
		{ path, after: { kind: "link", target: "new-agent.md" } },
		{ path: config, after: { kind: "file", text: "new settings", mode: 0o600 } },
	];
	expect(() => applyChanges(changes)).toThrow("changed during setup");
	expect(readFileSync(config, "utf8")).toBe("external edit");
	expect(() => lstatSync(path)).toThrow();
});

test("blocks a concurrent setup without changing or clearing its lock", () => {
	const lock = join(dir, ".shepherd-setup.lock");
	mkdirSync(lock);
	const result = run();
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("Setup is locked");
	expect(existsSync(lock)).toBe(true);
	expect(existsSync(config)).toBe(false);
	expect(existsSync(join(dir, "agents", "pr-lead.md"))).toBe(false);
});
