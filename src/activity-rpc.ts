import { Rpc } from "@opencode/plugin/rpc";

export type LeadActivityInput = { parentID: string; activeSessionIDs: string[] };
export type LeadActivity = {
	sessionID: string;
	label: string;
	title: string;
	activeSessionIDs: string[];
};

const sessionIDs = { type: "array", items: { type: "string" } } as const;

export const Activity = Rpc.define({
	id: "pr-shepherd.activity",
	methods: {
		leadActivity: {
			input: {
				type: "object",
				properties: { parentID: { type: "string" }, activeSessionIDs: sessionIDs },
				required: ["parentID", "activeSessionIDs"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: {
					leads: {
						type: "array",
						items: {
							type: "object",
							properties: {
								sessionID: { type: "string" },
								label: { type: "string" },
								title: { type: "string" },
								activeSessionIDs: sessionIDs,
							},
							required: ["sessionID", "label", "title", "activeSessionIDs"],
							additionalProperties: false,
						},
					},
				},
				required: ["leads"],
				additionalProperties: false,
			},
		},
	},
	events: {},
});
