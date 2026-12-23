import { on } from 'svelte/events';
import { base } from '$lib/chat/paths';

/** What the page is showing now: the ids of the gateway's models, and the problem it says there is. */
export type ShownModels = { models: string[]; problem: string | null };

/** Whether this person's models at the gateway differ from what the page shows. False when that can't be read. */
export async function modelsChanged(shown: ShownModels, fetcher: typeof fetch = fetch): Promise<boolean> {
	try {
		const res = await fetcher(`${base}/api/gateway-models`);
		if (!res.ok) return false;
		const now = (await res.json()) as ShownModels;
		return now.problem !== shown.problem || now.models.join('\n') !== shown.models.join('\n');
	} catch {
		return false;
	}
}

/**
 * Calls `reload` when this person's models change at the gateway, asking every `everyMs` while the tab is
 * visible and at once when it becomes visible again. It asks a small route first because reloading the
 * page's own data also picks new starters. Returns the stop.
 */
export function keepModelsFresh(everyMs: number, shown: () => ShownModels, reload: () => unknown): () => void {
	const tick = async () => {
		if (document.visibilityState === 'visible' && (await modelsChanged(shown()))) await reload();
	};
	const id = setInterval(tick, everyMs);
	const off = on(document, 'visibilitychange', tick);
	return () => {
		clearInterval(id);
		off();
	};
}
