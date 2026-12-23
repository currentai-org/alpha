// What an app's pill can say that changes as the chat goes on. An extra for Alpha's own apps: the server names
// one of these only on a server of Alpha's own (server/mcp/servers.ts `house`), and it is drawn by Alpha from
// the page's own state, never from anything an app sends. A plugin's pill says its name and works the same.
import type { Component } from 'svelte';
import type { LiveLabel } from '$lib/chat/mcpApps/payload';
import { m } from '$lib/paraglide/messages.js';
import { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
import { footprintShort } from '$lib/chat/utils/footprintShort';
import SessionFootprintFigures from '../SessionFootprintFigures.svelte';

export interface PillLabel {
	/** Drawn in place of the pill's icon and name. */
	figures: Component;
	/** The same in words, said after the pill's name. */
	words: () => string;
}

/** Call while a component is being set up: the session's figures come from its context. */
export function useLiveLabels(): Record<LiveLabel, PillLabel> {
	const usage = useSessionFootprintStore();
	return {
		'session-usage': { figures: SessionFootprintFigures, words: () => m.chat_footprintTrigger(footprintShort(usage)) }
	};
}
