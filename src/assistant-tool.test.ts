import { expect, test } from "bun:test";
import { parseTell, tellSource } from "./assistant-tool";
import { parseRemote } from "./assistant-wire";

test("only PR agents may tell the assistant", () => {
	expect(tellSource("pr-lead")).toBe("pr-lead");
	expect(tellSource("pr-planner")).toBe("pr-planner");
	expect(tellSource("pr-advisor")).toBe("pr-advisor");
	expect(tellSource("pr-reviewer")).toBe("pr-reviewer");
	expect(() => tellSource("build")).toThrow("Only PR leads");
	expect(() => tellSource(undefined)).toThrow("Only PR leads");
});

test("the tool input is trimmed and checked", () => {
	expect(parseTell({ title: " Retries moved ", body: "Now in the queue.", urgency: "urgent", repo: "acme/core", paths: [" a.ts "] })).toEqual({ title: "Retries moved", body: "Now in the queue.", urgency: "urgent", repo: "acme/core", paths: ["a.ts"] });
	expect(parseTell({ title: "t", body: "b", urgency: "digest" })).toEqual({ title: "t", body: "b", urgency: "digest" });
	expect(() => parseTell({ title: "", body: "b", urgency: "digest" })).toThrow("title");
	expect(() => parseTell({ title: "t", body: "b".repeat(2001), urgency: "digest" })).toThrow("body");
	expect(() => parseTell({ title: "t", body: "b", urgency: "soon" })).toThrow("urgency");
	expect(() => parseTell({ title: "t", body: "b", urgency: "digest", extra: 1 })).toThrow("Only title");
	expect(() => parseTell({ title: "t", body: "b", urgency: "digest", paths: [1] })).toThrow("paths");
	expect(() => parseTell("x")).toThrow("Expected");
});

test("a Git remote becomes owner/name", () => {
	expect(parseRemote("https://github.com/Acme/Core.git\n")).toBe("acme/core");
	expect(parseRemote("git@github.com:acme/core.git")).toBe("acme/core");
	expect(parseRemote("https://github.com/acme/core")).toBe("acme/core");
	expect(parseRemote("https://example.com/acme/core.git")).toBeUndefined();
});
