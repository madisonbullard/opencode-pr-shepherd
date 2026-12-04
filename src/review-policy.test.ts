import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRules, matchesPath, parseRule } from "./review-policy";

const dir = mkdtempSync(join(tmpdir(), "shepherd-policy-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const rule = (id: string, kind: string, body: string, extra = "") => `---\nid: ${id}\nname: Rule ${id}\napplies_to: ${kind}\n${extra}---\n\n${body}\n`;
const write = (path: string, content: string) => {
	mkdirSync(join(dir, path, ".."), { recursive: true });
	writeFileSync(join(dir, path), content);
};

test("a rule file has an id, a kind, optional path globs, and a body", () => {
	expect(parseRule(rule("a", "review", "Body."))).toEqual({ id: "a", name: "Rule a", appliesTo: "review", paths: [], body: "Body." });
	expect(parseRule(rule("b", "voice", "Body.", 'paths:\n  - "src/**"\n  - lib/*.ts\nseverity_hint: nit\n'))).toMatchObject({ appliesTo: "voice", paths: ["src/**", "lib/*.ts"] });
	expect(parseRule(rule("c", "review", "Body.", "paths: [a/**, b/*.md]\n"))?.paths).toEqual(["a/**", "b/*.md"]);
	expect(parseRule(rule("d", "other", "Body."))).toBeUndefined();
	expect(parseRule("No frontmatter")).toBeUndefined();
	expect(parseRule("---\nname: x\napplies_to: review\n---\nBody")).toBeUndefined();
});

test("globs treat ** as any folders, * as one name part, and braces as choices", () => {
	expect(matchesPath("src/**", "src/a/b.ts")).toBe(true);
	expect(matchesPath("**/*.ts", "a.ts")).toBe(true);
	expect(matchesPath("**/*.ts", "x/y/a.ts")).toBe(true);
	expect(matchesPath("src/*.ts", "src/a/b.ts")).toBe(false);
	expect(matchesPath("**/*webhook*/**", "app/github-webhooks/run.py")).toBe(true);
	expect(matchesPath("src/{a,b}.ts", "src/b.ts")).toBe(true);
	expect(matchesPath("src/{a,b}.ts", "src/c.ts")).toBe(false);
	expect(matchesPath("a.b", "axb")).toBe(false);
});

test("without a policy folder, the shipped neutral rules apply", () => {
	const rules = loadRules(undefined, "core", ["a.ts"]);
	expect(rules.review).toContain("Review standard");
	expect(rules.voice).toContain("Comment voice");
	expect(loadRules(join(dir, "missing"), "core", ["a.ts"])).toEqual(rules);
});

test("policy rules replace shipped rules of their kind; repo rules override defaults by id and need a matching path", () => {
	write("rules/defaults/standard.md", rule("standard", "review", "Company standard."));
	write("rules/defaults/voice.md", rule("voice", "voice", "Company voice."));
	write("rules/Core/standard.md", rule("standard", "review", "Core standard."));
	write("rules/Core/web.md", rule("web", "review", "Web rule.", 'paths:\n  - "web/**"\n'));
	write("rules/other/never.md", rule("never", "review", "Other repo."));
	write("rules/defaults/broken.md", "not a rule");
	const rules = loadRules(dir, "core", ["api/a.py"]);
	expect(rules.review).toContain("Core standard.");
	expect(rules.review).not.toContain("Company standard.");
	expect(rules.review).not.toContain("Web rule.");
	expect(rules.review).not.toContain("Other repo.");
	expect(rules.review).not.toContain("Review standard");
	expect(rules.voice).toBe("## Rule voice\n\nCompany voice.");
	expect(loadRules(dir, "core", ["web/x.ts"]).review).toContain("Web rule.");
});

test("a policy folder with only review rules keeps the shipped voice rules", () => {
	const only = mkdtempSync(join(tmpdir(), "shepherd-policy-only-"));
	mkdirSync(join(only, "rules/defaults"), { recursive: true });
	writeFileSync(join(only, "rules/defaults/a.md"), rule("a", "review", "Mine."));
	try {
		const rules = loadRules(only, "core", []);
		expect(rules.review).toContain("Mine.");
		expect(rules.voice).toContain("Comment voice");
	} finally {
		rmSync(only, { recursive: true, force: true });
	}
});
