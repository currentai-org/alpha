// Getting a plugin from wherever its button is: a card, the feature at the top, or its own page. One
// installer per page holds the review that is open and what is under way, so every button for a plugin
// says the same thing. Nothing is installed until the person agrees to the review.
import { deserialize } from '$app/forms';
import { invalidate } from '$app/navigation';
import { getContext, setContext } from 'svelte';
import { base, CHAT_API_PATH } from '$lib/chat/paths';
import type { InstalledSummary, PluginListing } from '$lib/chat/plugins/listing';
import type { PluginView } from '$lib/chat/server/plugins/view';

/** What the loads of the Plugins pages depend on, so an install refreshes them and nothing else. */
export const PLUGINS_DEPENDENCY = 'chat:plugins';
const KEY = Symbol('plugin-installer');

const OFFLINE = 'You’re offline. Connect to the internet and try again.';
const FAILED = 'That didn’t work just now. Nothing was changed. Try again.';
const said = () => (typeof navigator !== 'undefined' && !navigator.onLine ? OFFLINE : FAILED);

export class PluginInstaller {
	/** The plugin whose review is being fetched, and the one being installed. */
	opening = $state<string | null>(null);
	installing = $state<string | null>(null);
	/** The review on screen. It keeps its content while the dialog closes. */
	review = $state.raw<PluginView | null>(null);
	reviewOpen = $state(false);
	/** Why the last try didn't work, shown in the review or, before one opened, on the page. */
	error = $state<string | null>(null);
	/** The last thing that happened, for a screen reader. */
	announcement = $state('');

	#installed: () => readonly InstalledSummary[];

	constructor(installed: () => readonly InstalledSummary[]) {
		this.#installed = installed;
	}

	installed(id: string): InstalledSummary | undefined {
		return this.#installed().find((p) => p.id === id);
	}

	/** Opens the review of what this plugin adds and asks for. */
	async get(plugin: Pick<PluginListing, 'id'>): Promise<void> {
		if (this.opening || this.installing) return;
		this.opening = plugin.id;
		this.error = null;
		try {
			const res = await fetch(`${CHAT_API_PATH}/plugins/${encodeURIComponent(plugin.id)}`);
			if (!res.ok) throw new Error(String(res.status));
			const view = (await res.json()) as PluginView;
			// Installed in another tab since this page loaded.
			if (view.installed) await invalidate(PLUGINS_DEPENDENCY);
			else this.show(view);
		} catch {
			this.error = said();
		} finally {
			this.opening = null;
		}
	}

	show(view: PluginView): void {
		this.error = null;
		this.review = view;
		this.reviewOpen = true;
	}

	/** Installs exactly what the open review shows. */
	async install(): Promise<void> {
		const view = this.review;
		if (!view?.review || this.installing) return;
		const { id, displayName } = view.listing;
		this.installing = id;
		this.error = null;
		const done = await this.act(id, 'install', { digest: view.review.digest });
		if (done.ok) {
			this.reviewOpen = false;
			this.announcement = `${displayName} is installed.`;
		} else {
			this.error = done.error;
		}
		this.installing = null;
	}

	/** Sends one of the plugin page's actions and refreshes what the page shows. */
	async act(id: string, action: 'install' | 'uninstall' | 'token' | 'check', fields: Record<string, string> = {}): Promise<{ ok: true } | { ok: false; error: string }> {
		try {
			const body = new FormData();
			for (const [name, value] of Object.entries(fields)) body.set(name, value);
			const res = await fetch(`${base}/settings/plugins/${encodeURIComponent(id)}?/${action}`, {
				method: 'POST',
				headers: { 'x-sveltekit-action': 'true', accept: 'application/json' },
				body
			});
			const result = deserialize(await res.text());
			if (result.type === 'failure') return { ok: false, error: String(result.data?.message ?? FAILED) };
			if (result.type !== 'success') return { ok: false, error: FAILED };
			await invalidate(PLUGINS_DEPENDENCY);
			return { ok: true };
		} catch {
			return { ok: false, error: said() };
		}
	}
}

export function setInstaller(installed: () => readonly InstalledSummary[]): PluginInstaller {
	return setContext(KEY, new PluginInstaller(installed));
}
export function getInstaller(): PluginInstaller {
	return getContext<PluginInstaller>(KEY);
}
