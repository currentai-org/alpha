// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
/// <reference types="@sveltejs/kit" />
/// <reference types="unplugin-icons/types/svelte" />

import type { Locale } from '$lib/i18n/locales';
import type { User } from '$lib/chat/types/User';
import type { GapMapMeta } from '$lib/types/scores';

// See https://svelte.dev/docs/kit/types#app.d.ts for information about these interfaces.
declare global {
	namespace App {
		/** Per-turn MCP server selection the client attaches to a chat POST, normalized
		 *  for the text-generation pipeline. Forward-looking plumbing: MCP tools are gated
		 *  off in the alpha, so nothing consumes this yet (see $lib/chat/server/mcp). */
		interface RequestMcpSelection {
			selectedServerNames?: string[];
			selectedServers: Array<{
				name: string;
				url: string;
				headers?: Record<string, string>;
			}>;
		}

		interface Locals {
			locale?: Locale;
			sessionId: string;
			user?: User;
			isAdmin: boolean;
			token?: string;
			/** Organization to bill inference requests to (from settings) */
			billingOrganization?: string;
			/** MCP selection forwarded by the client for this turn (see RequestMcpSelection). */
			mcp?: RequestMcpSelection;
			/** User's IANA timezone for this turn, so the tool prompt can localize the time. */
			timezone?: string;
			/** This request minted its guest session (it arrived with no cookie, or one the server never
			 *  issued). Read by routes that must not hand out a session, such as api/fetch-url. */
			guestSessionMinted?: boolean;
			/** This render served a stand-in for the CMS (a snapshot, an older value, an empty nav), so the
			 *  CDN may hold it only briefly (`$lib/cache/cdn.ts`). */
			servedStandIn?: boolean;
			/** Set only by the worker (worker/longTask.ts) when it posts a long task as a chat turn; a
			 *  browser request never carries it. The turn runs with a background task's longer bounds. */
			/** A long task's turn, posted by the worker. `resume`: the call a parked card asked about, with the
			 *  card's stored arguments and the person's answer, which the turn makes first (mcp/serversKit.ts). */
			backgroundTask?: {
				id: string;
				/** Called once the turn parked the task on a card, so the worker's run ends without finishing it. */
				onPark?: () => void;
				resume?: {
					call: string;
					args: Record<string, unknown>;
					decision: 'allow' | 'deny' | 'timeout';
					/** The rounds the parked turn ran before its card, sent again so the answer continues. */
					rounds?: import('$lib/chat/server/endpoints/types').PausedRounds;
					/** The parked card's id, so the resumed answer shows it decided. */
					confirmId?: string;
				};
			};
		}

		interface Error {
			status: number;
			message: string;
			errorId?: ReturnType<typeof crypto.randomUUID>;
			/** Stable machine-readable cause code, set by routes whose client needs to tell error
			 *  causes apart rather than show one generic failure message for all of them (e.g.
			 *  an elicitation answer's ownership mismatch vs not-found). Optional —
			 *  most routes only set `message`. */
			reason?: string;
			/** On a 429 that knows its window: whole seconds until a retry can pass. */
			retryAfterSeconds?: number;
		}
		/** Root-layout data every page carries (src/routes/+layout.server.ts). null when the gap map
		 *  database could not be read; absent on routes outside the root layout's load. */
		interface PageData {
			locale?: Locale;
			gapMapMeta?: GapMapMeta | null;
		}

		interface Platform {
			/** Vercel request context (adapter-vercel) — `waitUntil` keeps the function alive to finish
			 *  background work (e.g. a fire-and-forget warm) after the response is sent. */
			context?: { waitUntil?(promise: Promise<unknown>): void };
		}

		interface PageState {
			/** First message text carried from the home/model page to a new conversation. */
			pendingMessage?: string;
			/** Nonce for looking up File[] in the client-side pendingFiles Map. */
			pendingFilesNonce?: string;
			/**
			 * A map view's table sort after a header click. The URL carries it too, but replaceState
			 * records the pre-click URL for a later Back, so the sort comes back from here.
			 */
			mapSort?: { id: string; desc: boolean };
			/** The dataset's openness filter after a click, for the same reason as `mapSort`. */
			mapOpenness?: string[];
			/** The dataset's collapsed categories, so Back from a product page restores them. */
			mapCollapsed?: string[];
		}
	}

	// Injected by Vite `define` from package.json's "version" field.
	const __APP_VERSION__: string;
	// Injected by Vite `define`: canonical site origin (https://…) on Vercel, else
	// '' (URLs fall back to root-relative). Used for absolute og:image.
	const __SITE_ORIGIN__: string;
	// Injected by Vite `define`: whether this build has copy edit mode (every build but Vercel production).
	const __COPY_EDIT__: boolean;
	// Injected by Vite `define` from APP_SURFACE: which app this build serves (src/lib/surface.ts).
	const __APP_SURFACE__: 'site' | 'chat' | 'site-only';
	// Injected by Vite `define` from ALPHA_DESKTOP_BUILD: the desktop app's build (chat/server/localRuntime.ts).
	const __DESKTOP_BUILD__: boolean;
	// Injected by Vite `define` from the deployment file: the keys it sets (src/lib/deployment.ts).
	const __DEPLOYMENT__: Partial<import('$lib/deployment').Deployment>;
}

export {};
