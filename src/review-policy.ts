import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type Rule = { id: string; name: string; appliesTo: "review" | "voice"; paths: string[]; body: string };

const DEFAULTS = fileURLToPath(new URL("../policy/defaults", import.meta.url));

const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, "$2");

export function parseRule(source: string): Rule | undefined {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
	if (!match) return undefined;
	const meta: { [key: string]: string } = {};
	const paths: string[] = [];
	let listing = false;
	for (const line of match[1].split(/\r?\n/)) {
		const item = /^\s+-\s+(.+)$/.exec(line);
		if (item && listing) {
			paths.push(unquote(item[1]));
			continue;
		}
		const pair = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
		listing = false;
		if (!pair) continue;
		if (pair[1] === "paths") {
			listing = pair[2] === "";
			if (!listing) paths.push(...pair[2].replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean));
		} else meta[pair[1]] = unquote(pair[2]);
	}
	const appliesTo = meta.applies_to === "review" || meta.applies_to === "voice" ? meta.applies_to : undefined;
	const body = match[2].trim();
	return meta.id && appliesTo && body ? { id: meta.id, name: meta.name || meta.id, appliesTo, paths, body } : undefined;
}

function globPattern(glob: string): RegExp {
	let out = "";
	for (let index = 0; index < glob.length; index++) {
		const char = glob[index];
		if (char === "*" && glob[index + 1] === "*") {
			const slash = glob[index + 2] === "/";
			out += slash ? "(?:.*/)?" : ".*";
			index += slash ? 2 : 1;
		} else if (char === "*") out += "[^/]*";
		else if (char === "?") out += "[^/]";
		else if (char === "{") out += "(?:";
		else if (char === "}") out += ")";
		else if (char === ",") out += glob.slice(0, index).lastIndexOf("{") > glob.slice(0, index).lastIndexOf("}") ? "|" : ",";
		else out += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

export const matchesPath = (glob: string, path: string) => globPattern(glob).test(path);

const applies = (rule: Rule, changed: readonly string[]) => rule.paths.length === 0 || changed.some((path) => rule.paths.some((glob) => matchesPath(glob, path)));

function folder(directory: string): Rule[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory).filter((name) => name.endsWith(".md")).sort().flatMap((name) => {
		try {
			const rule = parseRule(readFileSync(join(directory, name), "utf8"));
			return rule ? [rule] : [];
		} catch {
			return [];
		}
	});
}

const section = (rules: readonly Rule[]) => rules.map((rule) => `## ${rule.name}\n\n${rule.body}`).join("\n\n");

// Rules in `<dir>/rules/defaults` and `<dir>/rules/<repo>`. A repo rule replaces a default with the same id.
// A kind without rules in the policy folder uses the shipped neutral rules.
export function loadRules(dir: string | undefined, repo: string, changed: readonly string[]): { review: string; voice: string } {
	const found = new Map<string, Rule>();
	if (dir) {
		const rules = join(dir, "rules");
		const own = existsSync(rules) ? readdirSync(rules).find((name) => name.toLowerCase() === repo.toLowerCase()) : undefined;
		for (const rule of [...folder(join(rules, "defaults")), ...(own ? folder(join(rules, own)) : [])]) found.set(rule.id, rule);
	}
	const pick = (kind: Rule["appliesTo"]) => {
		const own = [...found.values()].filter((rule) => rule.appliesTo === kind);
		return section((own.length ? own : folder(DEFAULTS).filter((rule) => rule.appliesTo === kind)).filter((rule) => applies(rule, changed)));
	};
	return { review: pick("review"), voice: pick("voice") };
}
