import { ComposerPill, createLatest, Plugin } from "@opencode/plugin/gui";
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Activity, type LeadActivity } from "./activity-rpc";

export default Plugin.define({
	icons: {
		active: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">
			<circle cx="8" cy="8" r="4" fill="currentColor">
				<animate attributeName="opacity" values="1;0.45;1" dur="1.6s" repeatCount="indefinite"/>
			</circle>
		</svg>`,
	},
	setup(ctx) {
		const target = createMemo(() => {
			const session = ctx.sessions.current();
			if (!session?.server.connected || !session.location) return;
			return { id: session.id, key: Symbol(), client: session.server.client, location: session.location };
		});
		const active = createMemo(() => {
			const session = ctx.sessions.current();
			if (!session?.server.connected || !session.location) return [];
			return session.server.data.session.active().filter((id) => id !== session.id);
		});
		const refreshing = createMemo(() => active().length > 0);
		const [revision, refresh] = createSignal(0);
		createEffect(() => {
			if (!refreshing()) return;
			// Ownership can change without an execution event (for example, untracking a running lead).
			const timer = setInterval(() => refresh((value) => value + 1), 5_000);
			onCleanup(() => clearInterval(timer));
		});

		const activity = createLatest(() => {
			const parent = target();
			const activeSessionIDs = active();
			if (!parent || !activeSessionIDs.length) return;
			revision();
			return { ...parent, activeSessionIDs };
		}, async ({ id, key, client, location, activeSessionIDs }, signal) => {
			const { leads } = await client.rpc(Activity).leadActivity({ parentID: id, activeSessionIDs }, { signal, location }) as { leads: LeadActivity[] };
			return { key, leads };
		});
		const activeIDs = createMemo(() => new Set(active()));

		ctx.add(ComposerPill, {
			id: "lead-activity",
			show(input) {
				const session = input.session;
				const result = activity.latest;
				if (!result || activity.error || result.key !== target()?.key || session.visit !== ctx.sessions.current()?.visit) return;
				const leads = result.leads.filter((lead) => lead.activeSessionIDs.some((id) => activeIDs().has(id)));
				if (!leads.length) return;
				return {
					label: `${leads.length} PR ${leads.length === 1 ? "lead" : "leads"} active`,
					icon: ctx.icons.active,
					title: "Active PR leads",
					rows: leads.map((lead) => ({
						id: lead.sessionID,
						label: lead.title || lead.label,
						detail: lead.title ? lead.label : undefined,
						run: () => ctx.tabs.open({ server: session.server.id, id: lead.sessionID }, { focus: true }),
					})),
				};
			},
		});
	},
});
