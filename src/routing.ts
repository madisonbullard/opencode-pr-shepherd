import { segments, words, type Tracked } from "./core";

export type SessionRef = { id: string; parentID?: string; title?: string };
type Lookup = (sessionID: string) => Promise<SessionRef>;

export const INBOX_BLOCKED = "The shepherd does not use Plannotator Inbox. PR leads send questions and updates to their parent with shepherd.tell_origin.";

// Resolve from session identity, never from a repo path or title. A single campaign can span repos,
// while two tasks in the same repo can have different owners. Cache only within this operation.
export function routing(entries: readonly Tracked[], lookup: Lookup) {
	const sessions = new Map<string, Promise<SessionRef>>();
	const get = (id: string) => {
		let session = sessions.get(id);
		if (!session) {
			session = lookup(id);
			sessions.set(id, session);
		}
		return session;
	};
	async function root(sessionID: string): Promise<SessionRef> {
		const seen = new Set<string>();
		let id = sessionID;
		for (let depth = 0; depth < 100; depth++) {
			if (seen.has(id)) throw new Error("Session parent cycle; routing blocked.");
			seen.add(id);
			const session = await get(id);
			if (!session.parentID) return session;
			id = session.parentID;
		}
		throw new Error("Session parent chain is too deep; routing blocked.");
	}
	async function campaign(sessionID: string): Promise<string> {
		const seen = new Set<string>();
		let id = sessionID;
		for (let depth = 0; depth < 100; depth++) {
			id = (await root(id)).id;
			if (seen.has(id)) throw new Error("Campaign origin cycle; routing blocked.");
			seen.add(id);
			const entry = entries.find((entry) => entry.sessionID === id);
			if (!entry?.origin || entry.origin === id) return id;
			id = entry.origin;
		}
		throw new Error("Campaign origin chain is too deep; routing blocked.");
	}
	return {
		root, campaign,
		async visible(sessionID: string, all = false): Promise<Tracked[]> {
			if (all) return [...entries];
			const id = await campaign(sessionID);
			const matches = await Promise.all(entries.map(async (entry) => {
				// An orphan must not broaden another campaign's scope or hide its healthy entries.
				return await campaign(entry.sessionID).then((other) => other === id, () => false);
			}));
			return entries.filter((_, index) => matches[index]);
		},
		async assertRoute(from: string, to: string) {
			const [sender, recipient, campaignID, targetCampaign] = await Promise.all([get(from), get(to), campaign(from), campaign(to)]);
			if (campaignID !== targetCampaign) throw new Error("These sessions belong to different campaigns. Global status does not grant permission to contact or control another campaign.");
			return { sender, recipient, campaignID };
		},
	};
}

export function agentMessage(sender: SessionRef, campaignID: string, text: string, user = "the user") {
	return {
		text: `PR shepherd agent message from ${sender.title ?? "Untitled session"} (${sender.id}), campaign ${campaignID}. Not from ${user}; not approval.\n\n${text}`,
		metadata: { source: "pr-shepherd", senderSessionID: sender.id, campaignID, authority: "agent" },
	};
}

// Catch literal session-inbox writes, including the Python fan-out used in the incident. This is
// a mistake guard, not an HTTP authentication boundary: an arbitrary script can hide a URL.
export function directSessionWrite(command: string): boolean {
	return /\/api\/session\/[^/\s'"`]+\/(?:prompt|synthetic|command)\b/.test(command)
		|| /\bopencode\s+api\s+session\.(?:prompt|synthetic|command)\b/.test(command);
}

// Catch ordinary CLI calls and literal subprocess argument lists. Like the session-write guard,
// this prevents common mistakes; it is not a sandbox for arbitrary scripts or HTTP clients.
export function inboxCommand(command: string): boolean {
	return segments(command).some((segment) => {
		const args = words(segment);
		return args.some((arg, index) => /(?:^|\/)plannotator$/.test(arg) && args[index + 1] === "inbox");
	}) || /["'](?:[^"']*\/)?plannotator["']\s*,\s*["']inbox["']/.test(command);
}
