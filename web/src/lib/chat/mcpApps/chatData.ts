// The one way an MCP App learns anything about the chat it sits in.
//
// MCP Apps gives an app its own tool's arguments and result and nothing about the conversation. This adds a
// narrow, deliberate exception: the tool names the fields it wants (CHAT_DATA_META_KEY in its `_meta`), the
// person or web/config/mcpApps.ts grants some of them to that one server, and only fields that are both asked
// for and granted are read. Every other app gets no key at all, so it cannot even tell the feature exists.
//
// Only usage numbers are on the list. No message text, title, model, file or account detail is, and adding
// one is a decision to make here, not in a plugin. Alpha hands the numbers from the page straight to the
// app's frame, never through its own server. An app holding a figure can pass it to any host its page may
// connect to, so the grant in Settings says so; Alpha's own meter may connect to none.

/** Under this key a tool's `_meta` lists the fields its app wants, and the host context carries their values.
 *  An extension of ours: MCP Apps leaves room for one in both places and defines neither. */
export const CHAT_DATA_META_KEY = "org.aipotluck.alpha/chat-data";

export const CHAT_DATA_FIELDS = ["usage.energy", "usage.water", "usage.time", "usage.answers"] as const;
export type ChatDataField = (typeof CHAT_DATA_FIELDS)[number];

export interface ChatData {
	/** This session's estimated energy; null when no answer has an estimate. `guessedTokens` is the part
	 *  estimated from text length because the server sent no figure. */
	"usage.energy": { wh: number; minWh: number; maxWh: number; guessedTokens: number } | null;
	/** This session's estimated water; null when no answer has a figure. */
	"usage.water": { minL: number; maxL: number } | null;
	/** Time actively spent in this tab. */
	"usage.time": { activeMs: number };
	/** How many answers have a server estimate, and how many could not be estimated. */
	"usage.answers": { estimated: number; notEstimated: number };
}

/** The session meter's store, as far as these fields read it (stores/sessionFootprint.svelte.ts). */
export interface UsageSource {
	hasEnergy: boolean;
	energyWh: number;
	energyRangeWh: { min: number; max: number };
	outputTokens: number;
	waterRangeL: { min: number; max: number } | null;
	elapsedMs: number;
	serverTurns: number;
	unpricedTurns: number;
}

const READ: { [F in ChatDataField]: (s: UsageSource) => ChatData[F] } = {
	"usage.energy": (s) =>
		s.hasEnergy
			? { wh: s.energyWh, minWh: s.energyRangeWh.min, maxWh: s.energyRangeWh.max, guessedTokens: s.outputTokens }
			: null,
	"usage.water": (s) => (s.waterRangeL ? { minL: s.waterRangeL.min, maxL: s.waterRangeL.max } : null),
	"usage.time": (s) => ({ activeMs: s.elapsedMs }),
	"usage.answers": (s) => ({ estimated: s.serverTurns, notEstimated: s.unpricedTurns }),
};

const isField = (v: unknown): v is ChatDataField => (CHAT_DATA_FIELDS as readonly unknown[]).includes(v);

/** The fields a tool's `_meta` asks for. Anything unknown is dropped, so a plugin cannot ask by a new name. */
export function requestedFields(meta: unknown): ChatDataField[] {
	const asked = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[CHAT_DATA_META_KEY] : undefined;
	return Array.isArray(asked) ? CHAT_DATA_FIELDS.filter((f) => asked.includes(f)) : [];
}

/** What an app gets: the fields both asked for and granted. */
export function sharedFields(requested: readonly unknown[], granted: readonly unknown[] | undefined): ChatDataField[] {
	return CHAT_DATA_FIELDS.filter((f) => requested.includes(f) && (granted ?? []).includes(f));
}

/** The values for `fields` alone, or undefined for none: reads no field that is not named. */
export function chatDataFor(fields: readonly unknown[], source: UsageSource): Partial<ChatData> | undefined {
	const known = fields.filter(isField);
	if (known.length === 0) return undefined;
	return Object.fromEntries(known.map((f) => [f, READ[f](source)])) as Partial<ChatData>;
}
