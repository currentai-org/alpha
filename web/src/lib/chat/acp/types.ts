// Alpha's own picture of a conversation with an outside agent over the Agent Client Protocol.
//
// Nothing here is a protocol type. server/acp/fromV1.ts translates protocol v1 into these, so a later
// move to v2 changes that file and server/acp/connection.ts, not the page, the reducer or the routes.
import type { ElicitationField, ElicitationValue } from "$lib/chat/types/McpElicitation";

export type AgentPart =
	| { kind: "text"; text: string }
	| { kind: "image"; mimeType: string; data: string }
	| { kind: "link"; name: string; uri: string }
	| { kind: "file"; uri: string; text: string | null }
	/** Content this page cannot show. The label says what it was. */
	| { kind: "other"; label: string };

export type ToolDetail =
	| { kind: "part"; part: AgentPart }
	| { kind: "diff"; path: string; oldText: string | null; newText: string }
	| { kind: "other"; label: string };

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type AgentTool = {
	id: string;
	/** Written by the agent. The page shows the kind, paths and input beside it. */
	title: string;
	name?: string;
	kind: string;
	status: ToolStatus;
	details: ToolDetail[];
	locations: { path: string; line?: number }[];
	input?: string;
	output?: string;
};

export type AgentEntry =
	| { type: "message"; role: "user" | "agent" | "thought"; messageId?: string; parts: AgentPart[] }
	| { type: "tool"; tool: AgentTool }
	| { type: "notice"; severity: "info" | "warning" | "error"; title: string; description?: string }
	| { type: "stop"; reason: string };

export type AgentPlan = {
	/** "" for the one unnamed plan of an agent that does not use plan ids. */
	id: string;
	items: { text: string; status: "pending" | "in_progress" | "completed" }[];
	markdown?: string;
};

export type PermissionChoice = { id: string; name: string; kind: string };
export type PermissionAsk = { id: string; toolId: string; options: PermissionChoice[] };

export type InputAsk =
	| { id: string; mode: "form"; message: string; fields: ElicitationField[] }
	| { id: string; mode: "url"; message: string; url: string };

export type InputAnswer =
	| { action: "accept"; content?: Record<string, ElicitationValue> }
	| { action: "decline" }
	| { action: "cancel" };

export type AgentOption = { id: string; name: string; description?: string; category?: string } & (
	| { kind: "select"; value: string; choices: { value: string; name: string; description?: string; group?: string }[] }
	| { kind: "boolean"; value: boolean }
);

export type AgentCommand = { name: string; description: string; hint?: string };
export type AgentUsage = { used: number; size: number; cost?: { amount: number; currency: string } };

export type AgentSessionView = {
	id: string;
	title: string | null;
	entries: AgentEntry[];
	/** Entries dropped from the front to stay inside MAX_ENTRIES. */
	dropped: number;
	plans: AgentPlan[];
	commands: AgentCommand[];
	options: AgentOption[];
	usage: AgentUsage | null;
	running: boolean;
	stopping: boolean;
	permissions: PermissionAsk[];
	inputs: InputAsk[];
};

export type AgentSessionEvent =
	| { type: "chunk"; role: "user" | "agent" | "thought"; messageId?: string; part: AgentPart }
	| { type: "tool"; tool: Partial<AgentTool> & { id: string } }
	| { type: "plan"; plan: AgentPlan }
	| { type: "planRemoved"; id: string }
	| { type: "commands"; commands: AgentCommand[] }
	| { type: "options"; options: AgentOption[] }
	| { type: "optionValue"; id: string; value: string }
	| { type: "title"; title: string | null }
	| { type: "usage"; usage: AgentUsage }
	| { type: "notice"; severity: "info" | "warning" | "error"; title: string; description?: string }
	| { type: "turn" }
	| { type: "stopping" }
	| { type: "stop"; reason: string }
	| { type: "permission"; ask: PermissionAsk }
	| { type: "permissionDone"; id: string }
	| { type: "input"; ask: InputAsk }
	| { type: "inputDone"; id: string };

export type AgentAuthMethod = { id: string; name: string; description?: string };

/** What an agent said about itself. It stays on the server: a person gets the AgentInfo made for them. */
export type ReportedInfo = {
	/** What the agent calls itself. Shown as its own claim, never used to decide anything. */
	reportedName: string | null;
	reportedVersion: string | null;
	can: {
		image: boolean;
		files: boolean;
		history: boolean;
		remove: boolean;
		rename: boolean;
		signOut: boolean;
		mcpHttp: boolean;
	};
	authMethods: AgentAuthMethod[];
	/** null when the agent does not say. */
	signedIn: boolean | null;
	accounts: string[];
};

/** What one person's page may know about a connected agent (server/acp/access.ts, `infoFor`). */
export type AgentInfo = ReportedInfo & {
	/** Whether this person may sign the agent in and out. Without it, methods and accounts are empty. */
	managesSignIn: boolean;
};

export type AgentSessionSummary = { id: string; title: string | null; updatedAt: string; live: boolean; canOpen: boolean };

/** One message on the page's event stream. */
export type AgentStreamMessage<Info = AgentInfo> =
	| { type: "hello"; info: Info; sessions: AgentSessionView[]; inputs: InputAsk[] }
	| { type: "info"; info: Info }
	| { type: "session"; view: AgentSessionView }
	| { type: "event"; sessionId: string; event: AgentSessionEvent }
	/** A question that belongs to no session, such as one asked during sign-in. */
	| { type: "input"; ask: InputAsk }
	| { type: "inputDone"; id: string }
	| { type: "closed"; reason: string };

/** What the page posts to an agent's route. */
export type AgentAttachment =
	| { kind: "image"; name: string; mimeType: string; data: string }
	| { kind: "text"; name: string; text: string };
