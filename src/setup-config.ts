import {
	chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync,
	statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	applyEdits, createScanner, findNodeAtLocation, modify, parse, parseTree, printParseErrorCode, SyntaxKind,
	type JSONPath, type ParseError,
} from "jsonc-parser";

type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = { [key: string]: Json | undefined };
type Snapshot = { kind: "file"; text: string; mode: number } | { kind: "link"; target: string };
export type Change = { path: string; before?: Snapshot; after: Snapshot };

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

export function snapshot(path: string): Snapshot | undefined {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) return { kind: "link", target: readlinkSync(path) };
		if (stat.isFile()) return { kind: "file", text: readFileSync(path, "utf8"), mode: stat.mode & 0o777 };
		throw new Error(`Expected a file or symbolic link at ${path}.`);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) throw error;
	}
}

export function absolute(path: string, base = process.cwd()): string {
	return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(base, path);
}

function configPath(directory: string, candidates: string[]): string {
	const paths = candidates.map((candidate) => join(directory, candidate));
	const present = paths.filter((path) => snapshot(path) !== undefined);
	if (present.length > 1) throw new Error(`Multiple OpenCode configs found: ${present.join(", ")}. Select a specific file.`);
	return present[0] ?? paths[0];
}

export function globalConfig(explicit?: string): string {
	if (explicit !== undefined) {
		if (!explicit.trim()) throw new Error("--config needs a file path.");
		return absolute(explicit);
	}
	const directory = process.env.OPENCODE_CONFIG_DIR
		? absolute(process.env.OPENCODE_CONFIG_DIR)
		: absolute(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"));
	return configPath(directory, ["opencode.jsonc", "opencode.json"]);
}

export function projectConfig(project: string): string {
	const path = absolute(project);
	if (/^opencode\.jsonc?$/.test(basename(path))) {
		if (!statSync(dirname(path)).isDirectory()) throw new Error(`Project config directory does not exist: ${dirname(path)}`);
		return path;
	}
	if (!statSync(path).isDirectory()) throw new Error(`Expected a project directory: ${path}`);
	return configPath(path, ["opencode.jsonc", "opencode.json", ".opencode/opencode.jsonc", ".opencode/opencode.json"]);
}

export function object(value: Json | undefined, label: string): JsonObject {
	if (value === undefined) return {};
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
	return value;
}

export class Config {
	readonly path: string;
	readonly before: Extract<Snapshot, { kind: "file" }> | undefined;
	#text: string;
	#data: JsonObject;
	readonly #format: { insertSpaces: boolean; tabSize: number; eol: string };

	constructor(readonly location: string) {
		const entry = snapshot(location);
		this.path = entry?.kind === "link" ? realpathSync(location) : location;
		const before = entry?.kind === "link" ? snapshot(this.path) : entry;
		if (before?.kind === "link") throw new Error(`Cannot resolve config link ${location}.`);
		this.before = before;
		this.#text = before?.text ?? '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
		const indent = /^([ \t]+)"/m.exec(this.#text)?.[1] ?? "  ";
		this.#format = { insertSpaces: !indent.startsWith("\t"), tabSize: indent.length, eol: this.#text.includes("\r\n") ? "\r\n" : "\n" };
		this.#data = this.parse();
	}

	private parse(): JsonObject {
		const errors: ParseError[] = [];
		const value: Json = parse(this.#text, errors, { allowTrailingComma: true });
		const error = errors[0];
		if (error) throw new Error(`${this.location}: ${printParseErrorCode(error.error)} at offset ${error.offset}.`);
		return object(value, this.location);
	}

	get data(): JsonObject {
		return this.#data;
	}

	set(path: JSONPath, value: Json | undefined) {
		// jsonc-parser leaves a trailing comma when it removes an object's only property.
		if (value === undefined) {
			const tree = parseTree(this.#text);
			const property = tree && findNodeAtLocation(tree, path)?.parent;
			if (property?.type === "property" && property.parent?.children?.length === 1) {
				const scanner = createScanner(this.#text, true);
				scanner.setPosition(property.offset + property.length);
				if (scanner.scan() === SyntaxKind.CommaToken) {
					const comma = scanner.getTokenOffset();
					this.#text = this.#text.slice(0, comma) + this.#text.slice(comma + 1);
				}
			}
		}
		this.#text = applyEdits(this.#text, modify(this.#text, path, value, { formattingOptions: this.#format }));
		this.#data = this.parse();
	}

	change(): Change | undefined {
		if (this.#text === this.before?.text) return;
		return { path: this.path, before: this.before, after: { kind: "file", text: this.#text, mode: this.before?.mode ?? 0o600 } };
	}
}

function shepherdPackage(spec: string, directory: string, root: string): boolean {
	if (/^(?:npm:)?opencode-pr-shepherd(?:@.*)?$|^(?:github:)?madisonbullard\/opencode-pr-shepherd(?:#.*)?$/.test(spec)) return true;
	if (!isAbsolute(spec) && !spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("~/")) return false;
	const path = absolute(spec, directory);
	if (path === root) return true;
	try {
		const manifest: { name?: string } = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
		return manifest.name === "opencode-pr-shepherd";
	} catch (error) {
		if (!hasCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error;
		return false;
	}
}

export function pluginEntry(config: Config, root: string) {
	const matches: { key: "plugins" | "plugin"; index: number; spec: string; options: JsonObject; shorthand: boolean }[] = [];
	for (const key of ["plugins", "plugin"] as const) {
		const entries = config.data[key] ?? [];
		if (!Array.isArray(entries)) throw new Error(`${config.location}: ${key} must be an array.`);
		for (const [index, entry] of entries.entries()) {
			const shorthand = typeof entry === "string";
			const label = `${key}[${index}]`;
			const tuple = Array.isArray(entry);
			if (!shorthand && (key === "plugin" ? !tuple : tuple)) continue;
			const spec = shorthand ? entry : Array.isArray(entry) ? entry[0] : object(entry, label).package;
			if (typeof spec !== "string" || !shepherdPackage(spec, dirname(config.location), root)) continue;
			const options = shorthand ? {} : object(Array.isArray(entry) ? entry[1] : object(entry, label).options, `${label}.options`);
			matches.push({ key, index, spec, options, shorthand });
		}
	}
	if (matches.length > 1) throw new Error(`${config.location}: more than one PR Shepherd entry. Keep one entry and rerun setup.`);
	return matches[0];
}

export function setPlugin(config: Config, root: string, options: JsonObject) {
	const entry = pluginEntry(config, root);
	const patchOptions = (path: JSONPath, previous: JsonObject, next: JsonObject) => {
		for (const [key, value] of Object.entries(next)) {
			const old = previous[key];
			if (value && typeof value === "object" && !Array.isArray(value) && old !== undefined) {
				patchOptions([...path, key], object(old, key), value);
			} else if (JSON.stringify(old) !== JSON.stringify(value)) {
				config.set([...path, key], value);
			}
		}
	};
	if (!entry) {
		if (!config.data.plugins) config.set(["plugins"], []);
		config.set(["plugins", -1], { package: root, options });
		return;
	}
	const path = [entry.key, entry.index];
	if (entry.key === "plugin") {
		if (entry.shorthand) config.set(path, [root, options]);
		else {
			if (entry.spec !== root) config.set([...path, 0], root);
			patchOptions([...path, 1], entry.options, options);
		}
		return;
	}
	if (entry.shorthand) {
		config.set(path, { package: root, options });
		return;
	}
	if (entry.spec !== root) config.set([...path, "package"], root);
	patchOptions([...path, "options"], entry.options, options);
}

export function agentChange(directory: string, source: string, replaceLinks: boolean): Change | undefined {
	if (!statSync(source).isFile()) throw new Error(`Bundled agent is not a file: ${source}`);
	const name = basename(source);
	const path = join(directory, "agents", name);
	const legacy = join(directory, "agent", name);
	if (snapshot(legacy)) throw new Error(`Found a legacy agent file at ${legacy}. Move it to agents/ or remove it before setup.`);
	const before = snapshot(path);
	if (before?.kind === "link" && resolve(dirname(path), before.target) === source) return;
	if (before?.kind === "file" && before.text === readFileSync(source, "utf8")) return;
	if (before?.kind === "link" && !replaceLinks) throw new Error(`Agent link already exists at ${path}. Use --replace-agent-links to repoint it.`);
	if (before?.kind === "file") throw new Error(`A custom agent file exists at ${path}. Move it aside before setup.`);
	return { path, before, after: { kind: "link", target: source } };
}

function write(path: string, value: Snapshot | undefined) {
	if (!value) {
		unlinkSync(path);
		return;
	}
	const directory = dirname(path);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const temporary = mkdtempSync(join(directory, ".shepherd-"));
	const staging = join(temporary, "entry");
	try {
		if (value.kind === "link") symlinkSync(value.target, staging, "file");
		else {
			writeFileSync(staging, value.text, { mode: 0o600 });
			chmodSync(staging, value.mode);
		}
		renameSync(staging, path);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}

const same = (left?: Snapshot, right?: Snapshot) => JSON.stringify(left) === JSON.stringify(right);

export function applyChanges(changes: Change[]) {
	const locks: string[] = [];
	try {
		const directories = [...new Set(changes.map(({ path }) => dirname(path)))].sort();
		for (const directory of directories) {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			const path = join(realpathSync(directory), ".shepherd-setup.lock");
			if (locks.includes(path)) continue;
			try {
				mkdirSync(path, { mode: 0o700 });
			} catch (error) {
				if (!hasCode(error, "EEXIST")) throw error;
				throw new Error(`Setup is locked at ${path}. If no setup is running, remove that empty directory and retry.`);
			}
			locks.push(path);
		}
		writeChanges(changes);
	} finally {
		for (const path of locks.reverse()) rmdirSync(path);
	}
}

function writeChanges(changes: Change[]) {
	const applied: Change[] = [];
	try {
		for (const change of changes) {
			if (!same(snapshot(change.path), change.before)) throw new Error(`${change.path} changed during setup. Rerun setup to review it again.`);
			write(change.path, change.after);
			applied.push(change);
		}
	} catch (error) {
		const failures: string[] = [];
		for (const change of applied.reverse()) {
			try {
				if (!same(snapshot(change.path), change.after)) throw new Error("File changed after setup wrote it.");
				write(change.path, change.before);
			} catch {
				failures.push(change.path);
			}
		}
		if (failures.length) throw new Error(`${error instanceof Error ? error.message : error}\nCould not restore: ${failures.join(", ")}`);
		throw error;
	}
}
