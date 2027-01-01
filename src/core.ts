export const TRACKED = "pr/";
export const INBOX_TOOL = "plannotator_inbox";

export type PullRequest = {
	owner: string;
	repo: string;
	number: number;
	url: string;
	title: string;
};

export type DiffStat = {
	additions: number;
	deletions: number;
};

export type Tracked = {
	pr: PullRequest;
	sessionID: string;
	// The session that opened or handed over the PR. The lead sends it needed updates.
	origin: string | null;
	trackedAt: string;
	// Optional linked Git worktree created by the author before handoff.
	worktree?: string;
	// Diff size when first tracked, surfaced as an honest drift signal on later change requests.
	baseline?: DiffStat;
};

export function key(pr: Pick<PullRequest, "owner" | "repo" | "number">): string {
	return `${pr.owner}/${pr.repo}/${pr.number}`.toLowerCase();
}

export function label(pr: Pick<PullRequest, "owner" | "repo" | "number">): string {
	return `${pr.owner}/${pr.repo}#${pr.number}`;
}

const URL_PATTERN = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

export function words(command: string): string[] {
	const result: string[] = [];
	const pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
	for (const match of command.matchAll(pattern)) result.push(match[1] ?? match[2] ?? match[3]);
	return result;
}

// Splits a shell command at ;, &, |, and newlines that are outside quotes.
export function segments(command: string): string[] {
	const result: string[] = [];
	let current = "";
	let quote: string | null = null;
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (quote) {
			if (char === "\\" && quote === '"') {
				current += char + (command[++index] ?? "");
				continue;
			}
			if (char === quote) quote = null;
			current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			current += char;
		} else if (char === ";" || char === "&" || char === "|" || char === "\n") {
			result.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	result.push(current);
	return result.filter((segment) => segment.trim() !== "");
}

// Resolves simple literal shell variable assignments (e.g. u=https://...; gh pr ready "$u")
// within one command string so guards do not reject valid commands on unexpanded "$u" tokens.
export function expandSimpleVars(command: string): string {
	const vars = new Map<string, string>();
	const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"\\$`]*)"|'([^']*)'|([^\s"'`$]+))$/;
	const expandSegment = (segment: string) => {
		let out = "";
		let quote: string | null = null;
		for (let i = 0; i < segment.length; i++) {
			const ch = segment[i];
			if (quote === "'") {
				if (ch === "'") quote = null;
				out += ch;
				continue;
			}
			if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
				out += ch + segment[++i];
				continue;
			}
			if (ch === '"' || (!quote && ch === "'")) {
				quote = quote === ch ? null : ch;
				out += ch;
				continue;
			}
			if (ch === "$") {
				const rest = segment.slice(i + 1);
				const braced = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
				const plain = !braced ? /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest) : null;
				const name = braced?.[1] ?? plain?.[1];
				if (name && vars.has(name)) {
					out += vars.get(name)!;
					i += braced ? braced[0].length : plain![0].length;
					continue;
				}
			}
			out += ch;
		}
		return out;
	};
	const parts = segments(command);
	const expanded: string[] = [];
	for (const part of parts) {
		const trimmed = part.trim();
		const m = assign.exec(trimmed);
		if (m) {
			vars.set(m[1], m[2] ?? m[3] ?? m[4] ?? "");
			expanded.push(trimmed);
		} else {
			expanded.push(vars.size > 0 ? expandSegment(trimmed) : trimmed);
		}
	}
	return expanded.join("; ");
}

// The PR URL from a successful `gh pr create`, wherever it is in a compound shell command.
export function createdPullRequest(command: string, output: string): string | undefined {
	const creates = segments(command).some((segment) => {
		const parts = words(segment);
		let start = 0;
		while (parts[start] === "env" || parts[start] === "command" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[start] ?? "")) start++;
		return parts[start] === "gh" && parts[start + 1] === "pr" && parts[start + 2] === "create";
	});
	if (!creates) return undefined;
	return /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/.exec(output)?.[0];
}

export function isPullRequestURL(value: string): boolean {
	return URL_PATTERN.test(value);
}

export function parsePullRequest(output: string): PullRequest {
	const view: { url?: unknown; title?: unknown } = JSON.parse(output);
	const url = typeof view.url === "string" ? view.url : "";
	const match = URL_PATTERN.exec(url);
	if (!match) throw new Error(`gh returned no pull request URL: ${output.slice(0, 200)}`);
	return {
		owner: match[1],
		repo: match[2],
		number: Number(match[3]),
		url,
		title: typeof view.title === "string" ? view.title : "",
	};
}

const isNonNegInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0;

export function parseDiffStat(output: string): DiffStat | undefined {
	let view: { additions?: unknown; deletions?: unknown };
	try {
		view = JSON.parse(output);
	} catch {
		return undefined;
	}
	if (!view || typeof view !== "object" || !isNonNegInt(view.additions) || !isNonNegInt(view.deletions)) return undefined;
	return { additions: view.additions, deletions: view.deletions };
}

export function formatChangeSignal(current?: DiffStat, baseline?: DiffStat, count?: number): string {
	const parts: string[] = [];
	if (current) {
		const diff = `diff +${current.additions}/-${current.deletions}`;
		parts.push(baseline ? `${diff}, was +${baseline.additions}/-${baseline.deletions} at handoff` : diff);
	}
	if (isNonNegInt(count) && count > 0) parts.push(`change_request #${count}`);
	return parts.join("; ");
}

export function prArgument(input: unknown): string {
	const value = typeof input === "object" && input !== null && "pr" in input ? input.pr : undefined;
	if (typeof value !== "string" || value.trim() === "") throw new Error("pr must be a non-empty string");
	return value.trim();
}

export function decodeTracked(value: unknown): Tracked | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const entry: Partial<Tracked> = value;
	const pr = entry.pr;
	if (
		!pr ||
		typeof pr.owner !== "string" ||
		typeof pr.repo !== "string" ||
		typeof pr.number !== "number" ||
		typeof pr.url !== "string" ||
		typeof entry.sessionID !== "string" ||
		typeof entry.trackedAt !== "string"
	) {
		return undefined;
	}
	const title = typeof pr.title === "string" ? pr.title : "";
	const rawBase = entry.baseline as Partial<DiffStat> | undefined;
	const baseline = rawBase && typeof rawBase === "object" && isNonNegInt(rawBase.additions) && isNonNegInt(rawBase.deletions)
		? { additions: rawBase.additions, deletions: rawBase.deletions }
		: undefined;
	return {
		pr: { owner: pr.owner, repo: pr.repo, number: pr.number, url: pr.url, title },
		sessionID: entry.sessionID,
		origin: typeof entry.origin === "string" ? entry.origin : null,
		trackedAt: entry.trackedAt,
		...(typeof entry.worktree === "string" && entry.worktree.trim() ? { worktree: entry.worktree.trim() } : {}),
		...(baseline ? { baseline } : {}),
	};
}

const ENTITIES = new Map([
	["&amp;", "&"],
	["&lt;", "<"],
	["&gt;", ">"],
	["&quot;", '"'],
	["&#39;", "'"],
]);

export function summary(body: string, limit = 140): string {
	const line = body
		.replace(/<!--[\s\S]*?-->/g, "")
		.split("\n")
		.map((part) =>
			part
				.replace(/<[^>]*>/g, "")
				.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES.get(entity) ?? entity)
				.replace(/^[#>*\-\s]+/, "")
				.replaceAll("**", "")
				.trim(),
		)
		.find((part) => part.length > 0 && !part.startsWith(":::"));
	if (!line) return "Needs your attention";
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function describe(entries: readonly (Tracked & { originTitle?: string })[]): string {
	if (entries.length === 0) return "No tracked pull requests.";
	const sorted = [...entries].sort((a, b) => a.trackedAt.localeCompare(b.trackedAt));
	return sorted
		.map((entry) => {
			const origin = entry.origin ?? entry.sessionID;
			return `- ${label(entry.pr)} ${entry.pr.title}\n  ${entry.pr.url}\n  lead session ${entry.sessionID}\n  origin ${origin}: ${entry.originTitle ?? "title unavailable"}`;
		})
		.join("\n");
}
