import { createSubscriber } from 'svelte/reactivity';
import { on } from 'svelte/events';

/** Less than any on-screen keyboard: a browser's own bars sliding in and out. */
const NOT_A_KEYBOARD_PX = 100;

/**
 * How much of the page's bottom the on-screen keyboard covers, in pixels. Phones lay the keyboard over the page
 * without resizing it, so anything fixed to the bottom would sit behind it.
 */
export function useKeyboardInset(): { readonly current: number } {
	const subscribe = createSubscriber((update) => {
		const view = window.visualViewport;
		if (!view) return;
		const off = (['resize', 'scroll'] as const).map((what) => on(view, what, update));
		return () => off.forEach((stop) => stop());
	});
	return {
		get current() {
			if (typeof window === 'undefined') return 0;
			subscribe();
			const view = window.visualViewport;
			// Zoomed in, the view is smaller for a reason of its own.
			if (!view || view.scale > 1.01) return 0;
			const covered = Math.round(window.innerHeight - view.height - view.offsetTop);
			return covered < NOT_A_KEYBOARD_PX ? 0 : covered;
		}
	};
}
