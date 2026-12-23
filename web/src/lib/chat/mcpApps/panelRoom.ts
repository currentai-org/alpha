// How tall an open app may be, so that opening one never moves the message box or pushes it off screen.

/** What the thread keeps of its height, so the newest lines stay readable above an open app. */
const THREAD_KEEPS = 144;
/** Below this an app is no use, so on a very short window it takes the thread's share too. */
const USEFUL = 200;
/** What a floating app is given by moving the message box down, when the space above it is less than useful. */
const FLOATING_WANTS = 360;
const FLOATING_USEFUL = 280;
/** Under the panel, and clear of the header or the window's edge. */
const GAP = 8;

export type Room =
	/** In a chat the app takes its height from the thread: `shared` is what the two have between them. */
	| { floating: false; shared: number }
	/** On the new-chat page it floats above the pills: `above` is the space over them. */
	| { floating: true; above: number };

/**
 * On the new-chat page of a small screen there can be too little space above the message box for any app. How
 * far the box then moves down: never so far that it, or the pills under it, leaves the screen (`below` is the
 * space under them), and not at all where the space above is enough.
 */
export function floatingDrop(space: { above: number; below: number }): number {
	const room = space.above - GAP * 2;
	if (room >= FLOATING_USEFUL) return 0;
	return Math.floor(Math.max(0, Math.min(FLOATING_WANTS - room, space.below - GAP)));
}

export function panelRoom(room: Room): number {
	if (room.floating) return Math.max(0, Math.floor(room.above - GAP * 2));
	const all = Math.max(0, room.shared - GAP);
	return Math.floor(Math.max(all - THREAD_KEEPS, Math.min(all, USEFUL)));
}
