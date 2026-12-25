import { writable } from "svelte/store";
import { base } from "$lib/chat/paths";

/**
 * Whether the next chat started from the landing is temporary (server/temporaryChat.ts): kept
 * out of every list, and deleted when its tab leaves it. Stays on until the person turns it off,
 * so a run of throwaway questions doesn't need the switch each time.
 */
export const temporaryNext = writable(false);

/** The landing's `?temporary=1` turns the switch on, so a link or bookmark can open straight into it. */
export function temporaryFromUrl(url: { searchParams: Pick<URLSearchParams, "get"> }): boolean {
	return url.searchParams.get("temporary") === "1";
}

/**
 * Deletes a temporary chat as its page goes away. `keepalive` lets the request outlive a closing
 * tab; one that never arrives is caught by the daily sweep.
 */
export function deleteTemporaryChat(id: string): void {
	void fetch(`${base}/api/v2/conversations/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => {
		// The daily sweep removes it within two days of its last turn.
	});
}
