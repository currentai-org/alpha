// What each app is called in front of a person: its plugin's name, and its own title only where the plugin has
// several apps. The names are the servers' own words, so two that chose the same one are told apart by the
// names they were connected under, which no server picks.
import { m } from '$lib/paraglide/messages.js';
import type { McpAppPillInfo } from './payload';

export interface PillName {
	/** What the pill says. */
	text: string;
	/** The app in full. Starts with `text`, so the name a person sees is the name they can say. */
	name: string;
}

/** Counted over every app there is, shown or not, so a pill keeps its words when a neighbour joins it. */
export function pillName(app: McpAppPillInfo, all: readonly McpAppPillInfo[]): PillName {
	const taken = all.some((a) => a.server !== app.server && a.plugin === app.plugin);
	const plugin = taken ? app.server : app.plugin;
	const several = all.filter((a) => a.server === app.server).length > 1;
	const name = plugin === app.title ? plugin : m.product_mcpAppPillName({ plugin, title: app.title });
	return { text: several ? name : plugin, name };
}
