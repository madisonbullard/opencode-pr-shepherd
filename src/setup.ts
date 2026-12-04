#!/usr/bin/env bun
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { absolute, agentChange, applyChanges, Config, globalConfig, object, pluginEntry, projectConfig, setPlugin, type Change } from "./setup-config";
import { settings } from "./settings";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const agents = [
	"pr-lead", "pr-planner", "pr-advisor", "pr-reviewer", "pr-review-finder", "pr-review-skeptic", "pr-review-writer", "assistant",
] as const;
type Agent = typeof agents[number];
type Models = Partial<{ [K in Agent]: string }>;
const startingModels: Models = {
	"pr-lead": "openrouter/openai/gpt-6-luna#high",
	"pr-planner": "openrouter/google/gemini-4-neon#high",
};

const help = `Usage: bun run setup [options]

Configure PR Shepherd and install its agent definitions in OpenCode.
Run in a terminal for prompts. Supplied flags answer their prompts in advance.

Setup:
  --config FILE                 Select the global OpenCode config file
  --non-interactive             Use flags and existing values or defaults; never prompt
  --dry-run                     Preview changes without writing files
  --json                        Print a JSON result (requires --non-interactive)
  --replace-agent-links         Allow repointing existing agent symlinks
  --help, -h                    Show this help

Plugin:
  --owner NAME                  Name used in plugin messages
  --pr-leads on|off              Enable PR lead sessions
  --outcome-coalesce-ms MS       Group lead outcomes; 0 turns grouping off
  --review-requests MODE        off, dry-run (local reports), or live (can post)
  --review-orgs ORG1,ORG2|all    Limit reviews to GitHub owners, or select all
  --policy-dir PATH|none        Private review rules folder
  --review-poll-ms MS            Review polling interval (60000–86400000)
  --assistant on|off             Enable the assistant session
  --digest-hour HOUR            Local digest hour (0–23)
  --work-window-days DAYS        Look back this many days for recent work (1–90)

Models:
  --model AGENT=MODEL            Repeat per agent; use 'inherit' to clear a pin
  --project DIR|FILE            Optional OpenCode project config to edit
  --project-model AGENT=MODEL    Repeat per agent; use 'global' to clear an override

A model is provider/model or provider/model#variant.
Agents: ${agents.join(", ")}.
New installs leave review requests off unless you enable them.
`;

function flags(args: string[]) {
	return parseArgs({ args, options: {
		help: { type: "boolean", short: "h" },
		config: { type: "string" },
		project: { type: "string" },
		"non-interactive": { type: "boolean" },
		"dry-run": { type: "boolean" },
		json: { type: "boolean" },
		"replace-agent-links": { type: "boolean" },
		owner: { type: "string" },
		"pr-leads": { type: "string" },
		"outcome-coalesce-ms": { type: "string" },
		"review-requests": { type: "string" },
		"review-orgs": { type: "string" },
		"policy-dir": { type: "string" },
		"review-poll-ms": { type: "string" },
		assistant: { type: "string" },
		"digest-hour": { type: "string" },
		"work-window-days": { type: "string" },
		model: { type: "string", multiple: true },
		"project-model": { type: "string", multiple: true },
	} }).values;
}

function pick<const T extends string>(choices: readonly T[]) {
	return (input: string): T => {
		const choice = choices.find((value) => value === input.toLowerCase());
		if (!choice) throw new Error(`Choose ${choices.join(", ")}.`);
		return choice;
	};
}

const onOff = pick(["on", "off"]);
const reviewMode = pick(["off", "dry-run", "live"]);
const on = (value: boolean) => value ? "on" : "off";
const text = (value: string) => value.trim();

function integer(min: number, max: number) {
	return (input: string) => {
		const value = Number(input);
		if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < min || value > max) {
			throw new Error(`Enter an integer from ${min} to ${max}.`);
		}
		return value;
	};
}

function orgList(value: string): string[] {
	if (value.toLowerCase() === "all") return [];
	const orgs = value.split(",").map((org) => org.trim().toLowerCase());
	if (orgs.some((org) => !/^[a-z\d]+(?:-[a-z\d]+)*$/i.test(org))) throw new Error("Enter comma-separated GitHub owners or 'all'.");
	return [...new Set(orgs)];
}

function policyDir(value: string): string {
	if (value === "none") return "";
	if (!value) throw new Error("Enter a directory or 'none'.");
	const path = absolute(value);
	if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Policy directory does not exist: ${path}`);
	return path;
}

function modelRef(clear: string) {
	return (value: string) => {
		if (value !== clear && !/^[^/\s#]+\/[^/\s#]+(?:\/[^/\s#]+)*(?:#[^/\s#]+)?$/.test(value)) {
			throw new Error(`Enter provider/model[#variant] or '${clear}'.`);
		}
		return value;
	};
}

function modelFlags(values: string[] | undefined, flag: string, clear: string) {
	const models = new Map<Agent, string>();
	for (const value of values ?? []) {
		const [name, ref, ...extra] = value.split("=");
		const agent = agents.find((item) => name === item);
		if (!agent || !ref || extra.length) throw new Error(`${flag} expects AGENT=MODEL for a PR Shepherd agent. See --help.`);
		if (models.has(agent)) throw new Error(`${flag} was given twice for ${agent}.`);
		models.set(agent, modelRef(clear)(ref));
	}
	return models;
}

type Ask = <T>(label: string, flag: string | undefined, fallback: string, validate: (value: string) => T, enabled?: boolean) => Promise<T>;

function prompt(): { ask: Ask; close: () => void } {
	const readline = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
	readline.on("SIGINT", () => readline.close());
	const lines = readline[Symbol.asyncIterator]();
	const ask: Ask = async (label, flag, fallback, validate, enabled = true) => {
		if (flag !== undefined || !enabled) return validate(flag ?? fallback);
		for (;;) {
			process.stderr.write(`${label}${fallback ? ` [${fallback}]` : ""}: `);
			const line = await lines.next();
			if (line.done) throw new Error("Setup cancelled. No files were changed.");
			try {
				return validate(line.value.trim() || fallback);
			} catch (error) {
				process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
			}
		}
	};
	return { ask, close: () => readline.close() };
}

function currentModel(config: Config, agent: Agent) {
	const native = object(object(config.data.agents, "agents")[agent], `agents.${agent}`).model;
	const legacy = object(object(config.data.agent, "agent")[agent], `agent.${agent}`).model;
	return typeof native === "string" ? native : typeof legacy === "string" ? legacy : undefined;
}

async function configureModels(config: Config, overrides: Map<Agent, string>, ask: Ask, clear: string, suggested: Models = {}) {
	const models: Models = {};
	for (const agent of agents) {
		const current = currentModel(config, agent);
		const validate = modelRef(clear);
		const model = await ask(`${agent} model (${clear} for no pin)`, overrides.get(agent), current ?? suggested[agent] ?? clear,
			(value) => value === current ? value : validate(value));
		if (model !== clear) models[agent] = model;
		if (model === (current ?? clear)) continue;
		const native = object(object(config.data.agents, "agents")[agent], `agents.${agent}`);
		const legacy = object(object(config.data.agent, "agent")[agent], `agent.${agent}`);
		if (model !== clear) config.set(["agents", agent, "model"], model);
		else if (native.model !== undefined) config.set(["agents", agent, "model"], undefined);
		if (legacy.model !== undefined) config.set(["agent", agent, "model"], undefined);
	}
	return models;
}

async function setup(args: string[]) {
	const values = flags(args);
	if (values.help) {
		console.log(help);
		return;
	}
	const interactive = !values["non-interactive"];
	if (interactive && (!process.stdin.isTTY || !process.stderr.isTTY || values.json)) {
		throw new Error("Use --non-interactive without a terminal or with --json.");
	}
	const overrides = modelFlags(values.model, "--model", "inherit");
	const projectOverrides = modelFlags(values["project-model"], "--project-model", "global");
	if (!interactive && projectOverrides.size && !values.project) throw new Error("--project-model requires --project.");

	const config = new Config(globalConfig(values.config));
	const existing = pluginEntry(config, root);
	const previous = existing?.options ?? {};
	const existingPolicy = object(previous.reviewRequests, "reviewRequests").policyDir;
	const defaults = settings(previous);
	const terminal = interactive ? prompt() : undefined;
	const ask: Ask = terminal?.ask ?? (async (_label, flag, fallback, validate) => validate(flag ?? fallback));
	try {
		if (interactive) process.stderr.write(`PR Shepherd setup\nGlobal config: ${config.location}\nPress Enter to keep the value in brackets.\n\n`);
		const owner = await ask("Your name (or none)", values.owner, typeof previous.owner === "string" && previous.owner ? previous.owner : "none",
			(value) => value === "none" ? "" : text(value));
		const prLeads = await ask("Enable PR leads (on/off)", values["pr-leads"], on(defaults.features.prLeads), onOff) === "on";
		const mode = await ask("Review requests (off/dry-run/live; live can post to GitHub)", values["review-requests"],
			!existing || !defaults.features.reviewRequests ? "off" : defaults.reviewRequests.dryRun ? "dry-run" : "live", reviewMode);
		const reviewEnabled = mode !== "off";
		const orgs = await ask("GitHub owners to review (comma-separated, or all)", values["review-orgs"],
			defaults.reviewRequests.orgs.join(",") || "all", orgList, reviewEnabled);
		const savedPolicy = typeof existingPolicy === "string" && existingPolicy.trim() ? existingPolicy : "none";
		const rules = await ask("Private policy directory (or none)", values["policy-dir"], savedPolicy,
			(value) => value === savedPolicy && value !== "none" && values["policy-dir"] === undefined ? value : policyDir(value), reviewEnabled);
		const pollMs = await ask("Review poll interval (ms)", values["review-poll-ms"], `${defaults.reviewRequests.pollMs}`, integer(60_000, 86_400_000), reviewEnabled);
		const assistant = await ask("Enable assistant (on/off)", values.assistant, on(defaults.features.assistant), onOff) === "on";
		const digestHour = await ask("Assistant digest hour (local time)", values["digest-hour"], `${defaults.assistant.digestHour}`, integer(0, 23), assistant);
		const workWindowDays = await ask("Assistant recent work (days)", values["work-window-days"], `${defaults.assistant.workWindowDays}`, integer(1, 90), assistant);
		const currentCoalesce = previous.outcomeCoalesceMs;
		const coalesceDefault = typeof currentCoalesce === "number" && currentCoalesce >= 0 && currentCoalesce <= 2_147_483_647 ? currentCoalesce : 15_000;
		const outcomeCoalesceMs = await ask("Lead outcome grouping window (ms)", values["outcome-coalesce-ms"], `${coalesceDefault}`, integer(0, 2_147_483_647), prLeads);
		const options = {
			owner, features: { prLeads, reviewRequests: reviewEnabled, assistant },
			reviewRequests: { orgs, dryRun: reviewEnabled ? mode === "dry-run" : defaults.reviewRequests.dryRun, policyDir: rules, pollMs },
			assistant: { digestHour, workWindowDays }, outcomeCoalesceMs,
		};
		if (interactive) {
			process.stderr.write("\nUse `opencode models` to see model IDs. A bare model ID uses its default reasoning.\n");
		}
		const models = await configureModels(config, overrides, ask, "inherit", existing ? {} : startingModels);
		setPlugin(config, root, options);
		const project = await ask("Project directory or config file for model overrides (optional)", values.project, "", text);
		if (!project && projectOverrides.size) throw new Error("--project-model requires --project.");

		const changes = agents.flatMap((agent) => {
			const change = agentChange(dirname(config.location), join(root, "agents", `${agent}.md`), values["replace-agent-links"] ?? false);
			return change ? [change] : [];
		});
		const configs: Config[] = [config];
		let projectModels: Awaited<ReturnType<typeof configureModels>> | undefined;
		if (project) {
			const selected = new Config(projectConfig(project));
			if (selected.path === config.path) throw new Error("Project and global configs must be different files.");
			if (pluginEntry(selected, root)) throw new Error(`${selected.location} already declares PR Shepherd. Consolidate the plugin entry in the global config.`);
			projectModels = await configureModels(selected, projectOverrides, ask, "global");
			if (selected.before || Object.keys(projectModels).length) configs.unshift(selected);
		}
		for (const file of configs) {
			const change = file.change();
			if (change) changes.push(change);
		}
		const files = changes.map(({ path, before, after }) => ({ path, action: before ? "update" : "create", kind: after.kind }));
		const status = { config: config.location, package: root, options, models, ...(projectModels && { projectModels }), files };
		if (!values.json) {
			console.log(`\nPR leads: ${on(prLeads)} | Review requests: ${mode} | Assistant: ${on(assistant)}`);
			if (owner) console.log(`Owner: ${owner}`);
			if (prLeads) console.log(`Outcome grouping: ${outcomeCoalesceMs} ms`);
			if (reviewEnabled) {
				console.log(`Review scope: ${orgs.join(", ") || "all GitHub owners"} | Poll: ${pollMs} ms | Policy: ${rules || "bundled"}`);
			}
			if (assistant) console.log(`Assistant: digest hour ${digestHour} local time | Recent work: ${workWindowDays} days`);
			console.log("Agent models:");
			for (const agent of agents) {
				const override = projectModels?.[agent];
				console.log(`  ${agent}: ${models[agent] ?? "OpenCode fallback"}${override ? ` (project: ${override})` : ""}`);
			}
			console.log(files.length ? files.map(({ action, path }) => `  ${action} ${path}`).join("\n") : "No changes needed.");
		}
		if (interactive && files.length && !values["dry-run"]) {
			const confirm = await ask("Apply these changes (yes/no)", undefined, "no", pick(["yes", "no"]));
			if (confirm !== "yes") {
				console.log("Cancelled. No files were changed.");
				return;
			}
		}
		const write = !values["dry-run"] && changes.length > 0;
		if (write) applyChanges(changes);
		if (values.json) console.log(JSON.stringify({ ...status, applied: write }));
		else if (values["dry-run"]) console.log("Dry run. No files were changed.");
		else if (write) console.log("PR Shepherd configured. Use /reload if OpenCode does not pick up the changes.");
	} finally {
		terminal?.close();
	}
}

setup(process.argv.slice(2)).catch((error: unknown) => {
	console.error(`PR Shepherd setup: ${error instanceof Error ? error.message : error}`);
	process.exitCode = 1;
});
