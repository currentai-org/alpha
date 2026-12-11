<script lang="ts">
	import { m } from '$lib/paraglide/messages.js';
	import { getLocale } from '$lib/paraglide/runtime.js';
	// Account management over Better Auth's client: it ships listAccounts/linkSocial/
	// unlinkAccount/listSessions/revokeSession and the passkey plugin's
	// listUserPasskeys/deletePasskey/addPasskey, and this page calls them.
	// Every method below is the generic path-proxy (better-auth/dist/client/proxy.mjs) rather than a
	// hand-rolled fetch — `authClient.passkey.listUserPasskeys()` resolves to `/passkey/list-user-
	// passkeys`, `authClient.unlinkAccount(...)` to `/unlink-account`, checked against the installed
	// package's own route declarations, not assumed.
	//
	// Built on @aipotluck/alpha-ds (Surface cards, Button rows), matching login/+page.svelte.
	import { onMount } from "svelte";
	import { goto, invalidateAll } from "$app/navigation";
	import { Button, DangerRow, Input, Surface } from "@aipotluck/alpha-ds";
	import { page } from "$app/state";
	import { base } from "$lib/chat/paths";
	import { historyKeyring } from "$lib/chat/crypto/historyKeyring.svelte";
	import { exportRoute, summaryState, type ExportSummaryState } from "$lib/chat/utils/exportRoute";
	import { authClient } from "$lib/chat/authClient";
	import { deleteAllOpen, deleteAllAnchor, deleteAllMode } from "$lib/chat/stores/deleteAll";
	import { friendlyAuthErrorMessage } from "$lib/chat/authErrorMessages";
	import { describePlatform, suggestedPasskeyName } from "$lib/chat/utils/describePlatform";
	import { providerMeta, LINKABLE_PROVIDERS } from "$lib/chat/authProviderMeta";
	import RiLinkUnlink from "~icons/ri/link-unlink";
	import RiAddLine from "~icons/ri/add-line";
	import RiMailLine from "~icons/ri/mail-line";
	import RiFingerprintLine from "~icons/ri/fingerprint-line";
	import RiDeleteBinLine from "~icons/ri/delete-bin-line";
	import RiDeleteBinFill from "~icons/ri/delete-bin-fill";
	import RiComputerLine from "~icons/ri/computer-line";
	import RiDownload2Line from "~icons/ri/download-2-line";
	import RiUpload2Line from "~icons/ri/upload-2-line";
	import { useConversationsStore } from "$lib/chat/stores/conversations.svelte";
	import { claudeExportText, parseClaudeExport } from "$lib/chat/shared/openWebUiImport/claudeExport";
	import { batchForUpload } from "$lib/chat/shared/openWebUiImport/exportUpload";
	import { PLATFORM_BODY_BYTES } from "$lib/chat/constants/uploadLimits";
	import RiLogoutBoxLine from "~icons/ri/logout-box-line";
	import ChatGptImportRow from "$lib/chat/components/settings/ChatGptImportRow.svelte";

	import type { PageData } from "./$types";
	let { data }: { data: PageData } = $props();

	type LinkedAccount = {
		id: string;
		providerId: string;
		accountId: string;
		createdAt: string | Date;
		scopes: string[];
	};
	type PasskeyRow = {
		id: string;
		name?: string;
		deviceType: "singleDevice" | "multiDevice" | string;
		createdAt: string | Date;
	};
	type SessionRow = {
		id: string;
		token: string;
		createdAt: string | Date;
		updatedAt: string | Date;
		ipAddress?: string | null;
		userAgent?: string | null;
	};

	function fmtDate(d: string | Date) {
		return new Date(d).toLocaleDateString(getLocale(), {
			year: "numeric",
			month: "short",
			day: "numeric",
		});
	}

	function deviceTypeLabel(deviceType: string) {
		if (deviceType === "singleDevice") return m.account_thisDeviceOnly();
		if (deviceType === "multiDevice") return m.account_synced();
		return deviceType;
	}

	// Start from what +page.server.ts read, so the page arrives with its content. The
	// browser fetches only a section the server could not read.
	const initial = data.initial;
	type SessionResult = { session?: { token?: string } | null; user?: { email?: string | null; name?: string | null } | null } | null;
	const initialSession: SessionResult = initial.session.ok ? (initial.session.value as SessionResult) : null;
	const sessionsStartNotFresh = !initial.sessions.ok && initial.sessions.code === "SESSION_NOT_FRESH";

	let ready = $state(
		initial.accounts.ok &&
			initial.passkeys.ok &&
			(initial.sessions.ok || sessionsStartNotFresh) &&
			initial.session.ok
	);
	let accounts = $state<LinkedAccount[] | null>(
		initial.accounts.ok ? (initial.accounts.value as LinkedAccount[]) : null
	);
	let accountsError = $state("");
	let passkeys = $state<PasskeyRow[] | null>(
		initial.passkeys.ok ? (initial.passkeys.value as PasskeyRow[]) : null
	);
	let passkeysError = $state("");
	let sessions = $state<SessionRow[] | null>(
		initial.sessions.ok ? (initial.sessions.value as SessionRow[]) : null
	);
	let sessionsError = $state("");
	// Better Auth's own /list-sessions route gates on session freshness (default 24h since
	// creation, context/create-context.mjs) and, when the session is older, throws SESSION_NOT_FRESH
	// with error.message === error.code's own text ("Session is not fresh"), which is not fit for the
	// screen. Anyone signed in more than a day (the normal case; sessions last a week) hits this every
	// time, so it needs its own actionable state rather than folding into sessionsError's generic
	// string.
	let sessionsNeedsReauth = $state(sessionsStartNotFresh);
	let currentSessionToken = $state<string | null>(initialSession?.session?.token ?? null);
	// The address this account signs in with, shown as typed: the page named every linked provider
	// but never which account a person was actually looking at.
	let signedInEmail = $state<string | null>(initialSession?.user?.email ?? null);
	// The name this account shows on its account menu and to people in a shared workspace.
	// An email-code account starts with none, and a provider account starts with the provider's.
	// An account created without a name can carry its email in the name slot; that is not a name
	// anyone chose, so the field starts empty and the email shows as the placeholder.
	const chosenName = (s: SessionResult) => {
		const name = s?.user?.name ?? "";
		return name === (s?.user?.email ?? null) ? "" : name;
	};
	let displayName = $state(chosenName(initialSession));
	let savedName = $state(chosenName(initialSession));
	let nameSaved = $state(false);
	let reauthenticating = $state(false);

	// One key at a time — e.g. "unlink:<id>", "link:google", "add-passkey", "revoke:<sessionId>".
	let busy = $state<string | null>(null);
	let actionError = $state("");

	// "see what Alpha has kept for you, and delete it in two steps". This trigger is the only
	// one that deletes the account: it opens the shared wipe modal in "account" mode, which
	// asks for a typed confirmation and sends `?account=delete`, so the wipe also removes passkeys,
	// linked providers and sessions. "Forget everything" opens the same modal in "data" mode and leaves
	// the account in place.
	let deleteAccountBtnEl = $state<HTMLElement>();
	function openDeleteAccount() {
		deleteAllAnchor.set(deleteAccountBtnEl);
		deleteAllMode.set("account");
		deleteAllOpen.set(true);
	}

	async function loadAccounts() {
		const { data: res, error } = await authClient.listAccounts();
		if (error) {
			accountsError = error.message ?? m.account_loadProvidersFailed();
			return;
		}
		accountsError = "";
		accounts = res ?? [];
	}

	async function loadPasskeys() {
		const { data: res, error } = await authClient.passkey.listUserPasskeys();
		if (error) {
			passkeysError = error.message ?? m.account_loadPasskeysFailed();
			return;
		}
		passkeysError = "";
		passkeys = res ?? [];
	}

	async function loadSessions() {
		const { data: res, error } = await authClient.listSessions();
		if (error) {
			if (error.code === "SESSION_NOT_FRESH") {
				sessionsNeedsReauth = true;
				sessionsError = "";
				return;
			}
			sessionsError = error.message ?? m.account_loadSessionsFailed();
			return;
		}
		sessionsNeedsReauth = false;
		sessionsError = "";
		sessions = res ?? [];
	}

	// The only way to satisfy SESSION_NOT_FRESH is a session Better Auth itself considers
	// newly-created — there's no lighter "step up" endpoint for it. Same dual sign-out this app already
	// uses elsewhere (NavMenu.svelte's handleLogout) so it's correct regardless of which auth system
	// this visitor's session came from, then round-trips back here via login's existing `next` param
	// so a fresh sign-in lands the visitor right back on this list.
	async function reauthenticate() {
		if (reauthenticating) return;
		reauthenticating = true;
		actionError = "";
		// Better Auth answers a refused sign-out with { error } rather than throwing. Going on to /login
		// with the session still live would bounce straight back here (login's `next`), the same button
		// and no word of why, so a refusal stops here and says so.
		const result = await authClient.signOut().catch((e: unknown) => ({ error: e }));
		if (result?.error) {
			reauthenticating = false;
			actionError = m.account_signOutRefused();
			return;
		}
		await fetch(`${base}/logout`, { method: "POST" }).catch(() => undefined);
		window.location.href = `${base}/login?next=${encodeURIComponent(page.url.pathname)}`;
	}

	onMount(async () => {
		// The unauthenticated case is handled server-side now (+page.server.ts redirects before this
		// component ever mounts) -- no client-side requireAuthUser() gate needed here.
		// linkSocial needs an errorCallbackURL: without one a failed link (wrong provider email, no
		// email shared, etc.) falls through to Better Auth's default -- the bare app root with a
		// ?error=<code> query string and no page there to read it. So it round-trips back to this
		// page; read the code once, show it, then strip the query string so a refresh
		// doesn't re-show a stale error.
		const errorCode = page.url.searchParams.get("error");
		if (errorCode) {
			actionError = friendlyAuthErrorMessage(errorCode);
			goto(page.url.pathname, { replace: true, reset: false });
		}
		if (ready) return;
		const sessionPromise = initial.session.ok ? null : authClient.getSession();
		await Promise.all([
			initial.accounts.ok ? null : loadAccounts(),
			initial.passkeys.ok ? null : loadPasskeys(),
			initial.sessions.ok || sessionsStartNotFresh ? null : loadSessions(),
		]);
		if (sessionPromise) {
			const { data: session } = await sessionPromise;
			currentSessionToken = session?.session?.token ?? null;
			signedInEmail = session?.user?.email ?? null;
			savedName = displayName = chosenName(session);
		}
		ready = true;
	});

	let linkedProviderIds = $derived(new Set((accounts ?? []).map((a) => a.providerId)));
	let availableToLink = $derived(
		LINKABLE_PROVIDERS.filter((p) => {
			if (p === "google") return data.providers.google;
			if (p === "github") return data.providers.github;
			return true; // Hugging Face is always configured (betterAuth.ts)
		}).filter((p) => !linkedProviderIds.has(p))
	);

	const DISPLAY_NAME_MAX = 80;

	async function saveDisplayName(event: SubmitEvent) {
		event.preventDefault();
		const name = displayName.trim();
		if (busy || !name || name === savedName) return;
		busy = "name";
		actionError = "";
		nameSaved = false;
		const { error } = await authClient.updateUser({ name });
		if (error) {
			actionError = error.message ?? m.account_saveNameFailed();
			busy = null;
			return;
		}
		savedName = displayName = name;
		nameSaved = true;
		// The account menu reads the name from the layout's user, which the server re-reads per request.
		await invalidateAll();
		busy = null;
	}

	async function linkProvider(provider: (typeof LINKABLE_PROVIDERS)[number]) {
		if (busy) return;
		busy = `link:${provider}`;
		actionError = "";
		const { error } = await authClient.linkSocial({
			provider,
			callbackURL: `${base}/settings/account`,
			errorCallbackURL: `${base}/settings/account`,
		});
		if (error) {
			actionError = error.message ?? m.account_linkFailed({ provider: providerMeta(provider).label });
			busy = null;
			return;
		}
		// On success Better Auth redirects the browser to the provider — nothing else to do here.
	}

	async function unlinkProvider(account: LinkedAccount) {
		if (busy) return;
		busy = `unlink:${account.id}`;
		actionError = "";
		// The request body's `accountId` is the Better Auth ACCOUNT ROW id (account.id below) — a
		// same-named but different field from the response's `accountId` (the provider-side external
		// id). Confirmed against the installed route source (account.mjs): it matches on `account.id`.
		const { error } = await authClient.unlinkAccount({ accountId: account.id });
		busy = null;
		if (error) {
			actionError = error.message ?? m.account_unlinkFailed();
			return;
		}
		await loadAccounts();
	}

	// addPasskey() passes a `name` so each credential renders distinctly instead of as the same
	// literal "Passkey" fallback (line ~365). No rename-after-creation call exists in Better
	// Auth's client SDK, so whatever name is set here is the only shot. Simpler than an
	// AAGUID-registry lookup: prompt, pre-filled with a suggested browser + OS + date name, editable or
	// clearable before the ceremony starts. A cancelled prompt (null) skips registration entirely; an
	// emptied field falls back to the same suggested name rather than "".
	async function addPasskey() {
		if (busy) return;
		const suggested = suggestedPasskeyName(navigator.userAgent);
		const typed = window.prompt(m.account_namePasskey(), suggested);
		if (typed === null) return;
		const name = typed.trim() || suggested;
		busy = "add-passkey";
		actionError = "";
		const { error } = await authClient.passkey.addPasskey({ name });
		busy = null;
		if (error) {
			actionError = error.message ?? m.account_addPasskeyFailed();
			return;
		}
		await loadPasskeys();
	}

	async function removePasskey(pk: PasskeyRow) {
		if (busy) return;
		busy = `delete-passkey:${pk.id}`;
		actionError = "";
		const { error } = await authClient.passkey.deletePasskey({ id: pk.id });
		busy = null;
		if (error) {
			actionError = error.message ?? m.account_removePasskeyFailed();
			return;
		}
		await loadPasskeys();
	}

	async function revokeSession(sessionRow: SessionRow) {
		if (busy) return;
		busy = `revoke:${sessionRow.id}`;
		actionError = "";
		const { error } = await authClient.revokeSession({ token: sessionRow.token });
		busy = null;
		if (error) {
			actionError = error.message ?? m.account_endSessionFailed();
			return;
		}
		await loadSessions();
	}

	// What the ZIP will hold, said on the row before anyone downloads it, so a person can see
	// their conversations, files and each answer's provenance are in it without unzipping anything.
	// Until the counts arrive (or if they can't be read) the row keeps its general description.
	let exportSummary = $state<{
		conversations: number;
		answers: number;
		files: number;
		sealed?: number;
		nextExportAt?: string | null;
	} | null>(
		null
	);

	// One export an hour (api/v2/export). The server says when the last one's hour ends; a click on
	// this page starts the hour locally, since the page doesn't reload after a download.
	let exportedAt = $state<Date | null>(null);
	// A click before hydration follows the plain link and never reaches exportClick, so the summary
	// fetched on mount carries the server's hour too.
	let exportLockedUntil = $derived(
		data.nextExportAt
			? new Date(data.nextExportAt)
			: exportSummary?.nextExportAt
				? new Date(exportSummary.nextExportAt)
				: exportedAt
					? new Date(exportedAt.getTime() + 60 * 60 * 1000)
					: null
	);

	// The Thunderbolt file's own window: ten minutes, kept apart from the ZIP's hour.
	let thunderboltExportedAt = $state<Date | null>(null);
	let thunderboltLockedUntil = $derived(
		data.nextThunderboltExportAt
			? new Date(data.nextThunderboltExportAt)
			: thunderboltExportedAt
				? new Date(thunderboltExportedAt.getTime() + 10 * 60 * 1000)
				: null
	);

	// The Open WebUI file's window, ten minutes like Thunderbolt's.
	let openWebUiExportedAt = $state<Date | null>(null);
	let openWebUiLockedUntil = $derived(
		data.nextOpenWebUiExportAt
			? new Date(data.nextOpenWebUiExportAt)
			: openWebUiExportedAt
				? new Date(openWebUiExportedAt.getTime() + 10 * 60 * 1000)
				: null
	);

	// Claude.ai's export, opened here and sent in batches that each fit one request (claudeExport.ts),
	// so an export far past the request cap still comes in whole. The sidebar is refreshed after.
	const convsStore = useConversationsStore();
	let claudeInput = $state<HTMLInputElement | null>(null);
	let claudeImport = $state<
		| { kind: "idle" }
		| { kind: "working"; done: number; total: number }
		| { kind: "done"; imported: number; updated: number; unchanged: number; skipped: number; tooLarge: number }
		| { kind: "failed"; reason: string }
	>({ kind: "idle" });

	async function importClaude(file: File) {
		try {
			const conversations = parseClaudeExport(claudeExportText(new Uint8Array(await file.arrayBuffer())));
			// Under the platform cap with room for the request's own framing.
			const { batches, tooLarge } = batchForUpload(conversations, PLATFORM_BODY_BYTES - 100_000);
			const total = batches.reduce((n, b) => n + b.length, 0);
			const sum = { imported: 0, updated: 0, unchanged: 0, skipped: 0 };
			let done = 0;
			claudeImport = { kind: "working", done, total };
			for (const batch of batches) {
				const res = await fetch(`${base}/api/v2/import/claude`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(batch),
				});
				const body = (await res.json().catch(() => null)) as
					| { imported: number; updated: number; unchanged: number; skipped: number; refused: string | null; message?: string }
					| null;
				if (!res.ok || !body) throw new Error(body?.message ?? `the server answered ${res.status}`);
				if (body.refused) throw new Error(body.refused);
				sum.imported += body.imported;
				sum.updated += body.updated;
				sum.unchanged += body.unchanged;
				sum.skipped += body.skipped;
				done += batch.length;
				claudeImport = { kind: "working", done, total };
			}
			claudeImport = { kind: "done", ...sum, tooLarge: tooLarge.length };
			void convsStore.refresh();
		} catch (e) {
			claudeImport = { kind: "failed", reason: e instanceof Error ? e.message : String(e) };
		} finally {
			if (claudeInput) claudeInput.value = "";
		}
	}

	// A sealed conversation's text opens only with the person's history key, which the server does not
	// hold, so with any sealed conversation each download goes through the browser: it fetches the file,
	// opens the sealed conversations here and writes their text in before saving. It refuses
	// rather than saving a file without those words.
	let sealedExportBusy = $state<string | null>(null);
	async function heldIdentity(): Promise<string | null> {
		// The device key opens the history key a moment after the page loads.
		for (let i = 0; i < 50 && !historyKeyring.identity; i++) await new Promise((r) => setTimeout(r, 100));
		return historyKeyring.identity;
	}
	// Where the summary stands. No download takes the plain link until it says nothing is sealed: a click
	// before it answers waits for it, and a failed summary refuses with a reason (exportRoute.ts).
	let summaryStatus = $state<ExportSummaryState>({ status: "loading" });
	let summarySettled: Promise<ExportSummaryState> = new Promise(() => {});
	async function exportClick(
		e: MouseEvent,
		kind: "zip" | "open-webui" | "thunderbolt",
		href: string,
		onDownload: () => void
	) {
		let route = exportRoute(summaryStatus);
		if (route === "plain") {
			// After the click's own navigation has started the download; swapping the link out
			// synchronously could cancel it.
			setTimeout(onDownload, 0);
			return;
		}
		e.preventDefault();
		if (sealedExportBusy) return;
		sealedExportBusy = kind;
		actionError = "";
		try {
			if (route === "wait") route = exportRoute(await summarySettled);
			if (route === "refuse") {
				throw new Error(
					"We couldn't check whether any of your chats are sealed, so nothing was downloaded. Reload the page and try again."
				);
			}
			if (route === "plain") {
				window.location.assign(href);
				onDownload();
				return;
			}
			const [{ buildSealedExport, SealedExportError }, { downloadBlob }] = await Promise.all([
				import("$lib/chat/utils/sealedExport"),
				import("$lib/chat/utils/downloadBlob")
			]);
			try {
				const { blob, filename } = await buildSealedExport(kind, href, `${base}/api/v2/export/sealed`, await heldIdentity());
				downloadBlob(blob, filename);
				onDownload();
			} catch (err) {
				if (err instanceof SealedExportError && err.reason === "locked") historyKeyring.askToUnlock();
				throw err;
			}
		} catch (err) {
			actionError = err instanceof Error ? err.message : String(err);
		} finally {
			sealedExportBusy = null;
		}
	}
	// The page is server-rendered, so "Add a passkey" is on screen before its click handler exists;
	// held disabled until then, a click that early is refused visibly instead of silently doing nothing.
	let hydrated = $state(false);
	onMount(() => {
		hydrated = true;
	});
	onMount(() => {
		summarySettled = fetch(`${base}/api/v2/export/summary`)
			.then((r) => (r.ok ? r.json() : null))
			.then((summary) => {
				exportSummary = summary;
				return summaryState(summary);
			})
			.catch(() => summaryState(null))
			.then((state) => (summaryStatus = state));
	});
</script>


<div class="flex w-full flex-col gap-4 type-body text-fg-1">
	<!-- Title comes from the settings layout's PageHeader. -->
	{#if signedInEmail}
		<p
			class="text-center type-caption break-all text-fg-2 md:text-left"
			data-testid="account-email"
		>
			{m.account_signedInAs({ email: signedInEmail })}
		</p>
	{/if}

	{#if actionError}
		<Surface level="2" border="auto" class="px-3 py-2 type-caption">
			{actionError}
		</Surface>
	{/if}

	{#if !ready}
		<!-- shown only while the browser fetches a section +page.server.ts could not read
		     (that change moved the four Better Auth reads to the server). -->
		<div class="flex flex-col gap-4" aria-hidden="true">
			{#each Array.from({ length: 3 }) as _, i (i)}
				<div class="flex flex-col gap-2">
					<div class="h-4 w-32 animate-pulse bg-line-2"></div>
					<Surface level="2" border="auto">
						{#each Array.from({ length: 2 }) as _, j (j)}
							<div class="flex h-13 items-center gap-3 border-b border-line-surface px-3 last:border-b-0">
								<div class="size-4 flex-none animate-pulse bg-line-1"></div>
								<div class="h-3 w-40 animate-pulse bg-line-1"></div>
							</div>
						{/each}
					</Surface>
				</div>
			{/each}
		</div>
	{:else}
		<!-- Display name -->
		<section class="flex flex-col gap-2">
			<h3 class="type-caption text-fg-2 uppercase">
				<label for="account-display-name">{m.account_displayName()}</label>
			</h3>
			<form class="flex flex-col gap-2 sm:flex-row sm:items-center" onsubmit={saveDisplayName}>
				<Input
					id="account-display-name"
					class="flex-1"
					bind:value={displayName}
					maxlength={DISPLAY_NAME_MAX}
					autocomplete="name"
					placeholder={signedInEmail ?? m.account_yourName()}
					oninput={() => (nameSaved = false)}
				/>
				<Button
					type="submit"
					size="sm"
					casing="sentence"
					disabled={!!busy || !displayName.trim() || displayName.trim() === savedName}
				>
					{busy === "name" ? m.account_saving() : m.settings_save()}
				</Button>
			</form>
			<p class="type-caption text-fg-3" role="status">
				{nameSaved ? m.account_saved() : m.account_displayNameHelp()}
			</p>
		</section>

		<!-- Linked providers -->
		<section class="flex flex-col gap-2">
			<h3 class="type-caption text-fg-2 uppercase">{m.account_linkedProviders()}</h3>
			<Surface level="2" border="auto">
				<!-- Email code signs in any account with an address and nothing can remove it, so it is listed
				     first, without a button, and an email-code-only account never shows "Nothing linked yet.".
				     -->
				{#if signedInEmail}
					<div
						data-testid="sign-in-method-email"
						class="flex items-center gap-2.5 border-b border-line-surface px-3 py-3 last:border-b-0"
					>
						<RiMailLine class="size-4 flex-none" aria-hidden="true" />
						<div class="min-w-0">
							<div class="truncate type-body text-fg-1">Email code</div>
							<div class="truncate type-caption text-fg-3">{signedInEmail}</div>
							<div class="type-caption text-fg-3">
								You can always sign in with a code sent to this address, so it can’t be removed.
							</div>
						</div>
					</div>
				{/if}
				{#if accountsError}
					<p class="px-3 py-3 type-caption text-fg-1">{accountsError}</p>
				{:else if accounts && accounts.length === 0 && !signedInEmail}
					<p class="px-3 py-3 type-caption text-fg-3">{m.account_nothingLinked()}</p>
				{:else if accounts}
					{#each accounts as account (account.id)}
						{@const meta = providerMeta(account.providerId)}
						<div class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3 last:border-b-0">
							<div class="flex min-w-0 items-center gap-2.5">
								<meta.Icon class="size-4 flex-none" />
								<div class="min-w-0">
									<div class="truncate type-body text-fg-1">{meta.label}</div>
									<div class="type-caption text-fg-3">{m.account_linkedOn({ date: fmtDate(account.createdAt) })}</div>
									<!-- The reason Unlink is off is shown here, not only in the button's title, which a disabled
									     button rarely shows and touch never does. It names the real rule, the last
									     provider, since the email-code row above says it can always sign in. -->
									{#if (accounts?.length ?? 0) <= 1}
										<div id="unlink-last-reason-{account.id}" class="type-caption text-fg-3">
											{m.account_lastSignInReason()}
										</div>
									{/if}
								</div>
							</div>
							<Button
								size="sm"
								casing="sentence"
								aria-describedby={(accounts?.length ?? 0) <= 1 ? `unlink-last-reason-${account.id}` : undefined}
								disabled={!!busy || (accounts?.length ?? 0) <= 1}
								title={(accounts?.length ?? 0) <= 1
									? m.account_needOneSignIn()
									: m.account_unlinkProvider({ provider: meta.label })}
								onclick={() => unlinkProvider(account)}
							>
								<RiLinkUnlink aria-hidden="true" />
								<span>{busy === `unlink:${account.id}` ? m.account_unlinking() : m.account_unlink()}</span>
							</Button>
						</div>
					{/each}
				{/if}

				{#each availableToLink as provider (provider)}
					{@const meta = providerMeta(provider)}
					<div class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3 last:border-b-0">
						<div class="flex min-w-0 items-center gap-2.5">
							<meta.Icon class="size-4 flex-none" />
							<div class="truncate type-body text-fg-1">{meta.label}</div>
						</div>
						<Button size="sm" casing="sentence" disabled={!!busy} onclick={() => linkProvider(provider)}>
							<RiAddLine aria-hidden="true" />
							<span>{busy === `link:${provider}` ? m.account_redirecting() : m.account_link()}</span>
						</Button>
					</div>
				{/each}
			</Surface>
		</section>

		<!-- Passkeys -->
		<section class="flex flex-col gap-2">
			<h3 class="type-caption text-fg-2 uppercase">{m.account_passkeys()}</h3>
			<Surface level="2" border="auto">
				{#if passkeysError}
					<p class="px-3 py-3 type-caption text-fg-1">{passkeysError}</p>
				{:else if passkeys && passkeys.length === 0}
					<p class="px-3 py-3 type-caption text-fg-3">{m.account_noPasskeys()}</p>
				{:else if passkeys}
					{#each passkeys as pk (pk.id)}
						<div class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3 last:border-b-0">
							<div class="flex min-w-0 items-center gap-2.5">
								<RiFingerprintLine class="size-4 flex-none" />
								<div class="min-w-0">
									<div class="truncate type-body text-fg-1">{pk.name || m.account_passkey()}</div>
									<div class="type-caption text-fg-3">
										{deviceTypeLabel(pk.deviceType)} · {m.account_addedOn({ date: fmtDate(pk.createdAt) })}
									</div>
								</div>
							</div>
							<Button size="sm" casing="sentence" disabled={!!busy} onclick={() => removePasskey(pk)}>
								<RiDeleteBinLine aria-hidden="true" />
								<span>{busy === `delete-passkey:${pk.id}` ? m.account_removing() : m.account_remove()}</span>
							</Button>
						</div>
					{/each}
				{/if}
				<div class="px-3 py-3">
					<Button size="sm" casing="sentence" disabled={!hydrated || !!busy} onclick={addPasskey}>
						<RiAddLine aria-hidden="true" />
						<span>{busy === "add-passkey" ? m.account_waitingForDevice() : m.account_addPasskey()}</span>
					</Button>
				</div>
			</Surface>
		</section>

		<!-- Your key: the ways into the conversation-history key -->
		<!-- Loaded only with the flag on: it carries age-encryption, which no other visitor needs. -->
		{#if page.data.historyKeyEnabled && page.data.user?.id}
			{@const userId = page.data.user.id}
			{#await import("$lib/chat/components/historyKey/YourKeySection.svelte") then { default: YourKeySection }}
				<YourKeySection {userId} creatable={page.data.historyKeyCreatable === true} />
			{/await}
		{/if}

		<!-- Active sessions -->
		<section class="flex flex-col gap-2">
			<h3 class="type-caption text-fg-2 uppercase">{m.account_activeSessions()}</h3>
			<Surface level="2" border="auto">
				{#if sessionsNeedsReauth}
					<div class="flex items-center justify-between gap-3 px-3 py-3">
						<p class="type-caption text-fg-3">
							{m.account_reauthNeeded()}
						</p>
						<Button size="sm" casing="sentence" disabled={reauthenticating} onclick={reauthenticate}>
							<RiLogoutBoxLine aria-hidden="true" />
							<span>{reauthenticating ? m.account_signingOut() : m.account_signInAgain()}</span>
						</Button>
					</div>
				{:else if sessionsError}
					<p class="px-3 py-3 type-caption text-fg-1">{sessionsError}</p>
				{:else if sessions && sessions.length === 0}
					<p class="px-3 py-3 type-caption text-fg-3">{m.account_noSessions()}</p>
				{:else if sessions}
					{#each sessions as sessionRow (sessionRow.id)}
						{@const isCurrent = sessionRow.token === currentSessionToken}
						<div class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3 last:border-b-0">
							<div class="flex min-w-0 items-center gap-2.5">
								<RiComputerLine class="size-4 flex-none" />
								<div class="min-w-0">
									<!-- The raw user agent ("Mozilla/5.0 (Windows NT 10.0…") would make two of a person's own
									     browsers look identical, so a platform label leads and the full string stays as the tooltip.
									     -->
									<div
										class="truncate type-body text-fg-1"
										title={sessionRow.userAgent ?? undefined}
										data-testid="session-device"
									>
										{describePlatform(sessionRow.userAgent ?? "") ?? m.account_unknownDevice()}
									</div>
									<div class="type-caption text-fg-3">
										{sessionRow.ipAddress ?? m.account_unknownIp()} · {m.account_activeOn({ date: fmtDate(sessionRow.updatedAt) })}
									</div>
								</div>
							</div>
							{#if isCurrent}
								<span class="flex-none type-caption text-fg-2">{m.account_thisDevice()}</span>
							{:else}
								<Button size="sm" casing="sentence" disabled={!!busy} onclick={() => revokeSession(sessionRow)}>
									<RiLogoutBoxLine aria-hidden="true" />
									<span>{busy === `revoke:${sessionRow.id}` ? m.account_ending() : m.account_endSession()}</span>
								</Button>
							{/if}
						</div>
					{/each}
				{/if}
			</Surface>
		</section>

		<!-- A single-file download (Thunderbolt, Open WebUI). A plain link, like the ZIP's: the response carries
		     its own Content-Disposition. Inside the route's ten-minute window the row says when instead, since a
		     second click would land back here with nothing said. -->
		{#snippet fileExportRow(row: {
			kind: "open-webui" | "thunderbolt";
			href: string;
			title: string;
			help: string;
			aria: string;
			lockedUntil: Date | null;
			locked: (time: string) => string;
			lockedTestId: string;
			onDownload: () => void;
		})}
			{#if row.lockedUntil}
				<div
					class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3"
					data-testid={row.lockedTestId}
				>
					<div class="min-w-0">
						<div class="truncate type-body text-fg-1">{row.title}</div>
						<div class="type-caption text-fg-3" role="status">
							{row.locked(row.lockedUntil.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }))}
						</div>
					</div>
					<Button size="sm" casing="sentence" disabled>
						<RiDownload2Line aria-hidden="true" />
						<span>{m.account_download()}</span>
					</Button>
				</div>
			{:else}
				<a
					href={row.href}
					data-sveltekit-reload
					class="group flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3 no-underline"
					aria-label={row.aria}
					aria-busy={sealedExportBusy === row.kind}
					onclick={(e) => {
						void exportClick(e, row.kind, row.href, row.onDownload);
					}}
				>
					<div class="min-w-0">
						<div class="truncate type-body text-fg-1">{row.title}</div>
						<div class="type-caption text-fg-3">{row.help}</div>
					</div>
					<span
						class="inline-flex h-control-sm flex-none items-center gap-2 border border-line-surface bg-surface-raised px-2.5 type-body text-fg-2 transition-control group-hover:text-fg-1 group-hover:tint-hover rounded-sharp"
					>
						<RiDownload2Line aria-hidden="true" class="size-4" />
						<span>{m.account_download()}</span>
					</span>
				</a>
			{/if}
		{/snippet}

		<!-- what's kept + delete-in-two-steps. Conversations are the only stored data today —
		     document/file storage is out of scope until that change lands a storage path to show. -->
		<!-- `#your-data` is where conversation expiry's "Export yours" links land. -->
		<section id="your-data" class="flex scroll-mt-4 flex-col gap-2">
			<h3 class="type-caption text-fg-2 uppercase">{m.account_yourData()}</h3>
			<Surface level="2" border="auto">
				{#if exportLockedUntil}
					<!-- One export an hour. Said here, with the time, rather than letting a second click land
					     on the route's bare 429 page, which has no way back into the app. -->
					<div
						class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3"
						data-testid="export-row-locked"
					>
						<div class="min-w-0">
							<div class="truncate type-body text-fg-1">{m.account_downloadData()}</div>
							<div class="type-caption text-fg-3" role="status">
								{m.account_exportLocked({ time: exportLockedUntil.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }) })}
							</div>
						</div>
						<Button size="sm" casing="sentence" disabled>
							<RiDownload2Line aria-hidden="true" />
							<span>{m.account_download()}</span>
						</Button>
					</div>
				{:else}
					<!-- A plain link rather than a fetch: the response is a ZIP with its own
					     Content-Disposition, so the browser handles the download and there is no progress
					     state to invent. One export an hour. -->
					<a
						href={`${base}/api/v2/export`}
						data-sveltekit-reload
						class="group flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3 no-underline"
						aria-label={m.account_downloadAria()}
						aria-busy={sealedExportBusy === "zip"}
						onclick={(e) => {
							void exportClick(e, "zip", `${base}/api/v2/export`, () => (exportedAt = new Date()));
						}}
					>
						<div class="min-w-0">
							<div class="truncate type-body text-fg-1">{m.account_downloadData()}</div>
							<div class="type-caption text-fg-3" data-testid="export-summary">
								{#if exportSummary}
									{m.account_exportSummary({
										conversations: exportSummary.conversations === 1 ? m.account_oneConversation() : m.account_nConversations({ count: exportSummary.conversations }),
										files: exportSummary.files === 1 ? m.account_oneFile() : m.account_nFiles({ count: exportSummary.files }),
										answers: exportSummary.answers === 1 ? m.account_oneAnswerSource() : m.account_nAnswerSources({ count: exportSummary.answers })
									})}
								{:else}
									{m.account_exportGeneric()}
								{/if}
							</div>
						</div>
						<!-- Not a Button: the whole row is the link, and a button nested in a link is invalid.
						     Mirrors the secondary Button skin so it reads as one. -->
						<span
							class="inline-flex h-control-sm flex-none items-center gap-2 border border-line-surface bg-surface-raised px-2.5 type-body text-fg-2 transition-control group-hover:text-fg-1 group-hover:tint-hover rounded-sharp"
						>
							<RiDownload2Line aria-hidden="true" class="size-4" />
							<span>{m.account_download()}</span>
						</span>
					</a>
				{/if}
				{#if page.data.thunderboltExportEnabled}
					<!-- A .json of its own because Thunderbolt's import picker takes nothing else. -->
					{@render fileExportRow({
						kind: "thunderbolt",
						href: `${base}/api/v2/export/thunderbolt`,
						title: m.account_thunderboltTitle(),
						help: m.account_thunderboltHelp(),
						aria: m.account_thunderboltAria(),
						lockedUntil: thunderboltLockedUntil,
						locked: (time) => m.account_thunderboltLocked({ time }),
						lockedTestId: 'thunderbolt-row-locked',
						onDownload: () => (thunderboltExportedAt = new Date())
					})}
				{/if}
				<!-- Open WebUI's own chat file, so a person who came from Open WebUI can go back. Shown to
				     every signed-in account, like the ZIP above. -->
				{@render fileExportRow({
					kind: "open-webui",
					href: `${base}/api/v2/export/open-webui`,
					title: m.account_openWebUiTitle(),
					help: m.account_openWebUiHelp(),
					aria: m.account_openWebUiAria(),
					lockedUntil: openWebUiLockedUntil,
					locked: (time) => m.account_openWebUiLocked({ time }),
					lockedTestId: 'open-webui-row-locked',
					onDownload: () => (openWebUiExportedAt = new Date())
				})}
				{#if data.claudeImportEnabled}
					<!-- A Claude.ai export, brought into this account. The row is a label for the hidden file input,
					     so the whole row opens the picker, as the download rows are whole links. -->
					<div class="flex items-center justify-between gap-3 border-b border-line-surface px-3 py-3" data-testid="claude-import-row">
						<div class="min-w-0">
							<div class="truncate type-body text-fg-1">{m.account_claudeImportTitle()}</div>
							<div class="type-caption text-fg-3" role="status" aria-live="polite" data-testid="claude-import-status">
								{#if claudeImport.kind === "working"}
									{m.account_claudeImportWorking({ done: claudeImport.done, total: claudeImport.total })}
								{:else if claudeImport.kind === "done"}
									{m.account_claudeImportDone({ imported: claudeImport.imported, updated: claudeImport.updated, unchanged: claudeImport.unchanged })}
									{#if claudeImport.skipped || claudeImport.tooLarge}
										{m.account_claudeImportLeftOut({ count: claudeImport.skipped + claudeImport.tooLarge })}
									{/if}
								{:else if claudeImport.kind === "failed"}
									{m.account_claudeImportFailed({ reason: claudeImport.reason })}
								{:else}
									{m.account_claudeImportHelp()}
								{/if}
							</div>
						</div>
						<label
							class="inline-flex h-control-sm flex-none cursor-pointer items-center gap-2 border border-line-surface bg-surface-raised px-2.5 type-body text-fg-2 transition-control hover:text-fg-1 hover:tint-hover rounded-sharp"
							aria-busy={claudeImport.kind === "working"}
						>
							<RiUpload2Line aria-hidden="true" class="size-4" />
							<span>{m.account_claudeImportChoose()}</span>
							<input
								bind:this={claudeInput}
								type="file"
								accept=".zip,.json,application/zip,application/json"
								class="sr-only"
								aria-label={m.account_claudeImportAria()}
								disabled={claudeImport.kind === "working"}
								onchange={(e) => {
									const f = e.currentTarget.files?.[0];
									if (f) void importClaude(f);
								}}
							/>
						</label>
					</div>
				{/if}
				{#if data.chatgptImportEnabled}
					<ChatGptImportRow />
				{/if}
				<DangerRow
					title={m.account_deleteTitle()}
					bind:ref={deleteAccountBtnEl}
					onclick={openDeleteAccount}
					aria-label={m.account_deleteAria()}
				>
					{#snippet description()}{m.account_deleteHelp()}{/snippet}
					<RiDeleteBinFill aria-hidden="true" />
					<span>{m.account_deleteButton()}</span>
				</DangerRow>
			</Surface>
		</section>
	{/if}
</div>
