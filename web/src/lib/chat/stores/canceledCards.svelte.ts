import { SvelteSet } from "svelte/reactivity";

/**
 * The cards whose long task the person canceled while it waited on them. The saved card still has no
 * decision (its text may be sealed, so the server cannot write one in), and the task will never make its
 * call, so the page shows such a card as canceled. BackgroundTaskNotice fills this from the conversation's
 * tasks (`cardId`), on every load, so a reload shows the same.
 */
export const canceledCards = new SvelteSet<string>();

/** The decision to show for a card: its own, else canceled when its task was canceled while it waited. */
export function shownDecision<D extends string>(confirmId: string, decision: D | undefined): D | "canceled" | undefined {
	return decision ?? (canceledCards.has(confirmId) ? "canceled" : undefined);
}
