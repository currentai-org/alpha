<script lang="ts">
	// Agent confirmation gate: the sandbox service paused a tool call under
	// ACP_PERMISSION_POLICY=confirm and is waiting on a real answer — "the confirmation IS the security
	// boundary, so it must be legible" (constraint 4). Renders WHILE the turn is still loading
	// (ChatMessage does not gate this on `!loading` the way every other notice is) — the whole point is
	// acting on it inside the sandbox service's own timeout window, not after the turn already finished.
	//
	// Deliberately NEITHER button carries an accent color. design-system.md's rule picks Accent 1 for
	// "the one thing this screen most wants the user to do" — but a security decision that visually
	// nudges toward one answer is the opposite of legible, so both Allow and Deny stay identically
	// neutral (Border 2 pill, white icon) and are told apart by label and icon only.
	//
	// A click does NOT set `decision` locally — the authoritative resolution is the `confirm_result` SSE
	// frame the already-open event stream delivers (see messageProvenance.agentConfirmResolved). This
	// component only tracks its OWN transient "a request is in flight" state, separate from that.
	import { base } from '$lib/chat/paths';
	import RiCheckLine from '~icons/ri/check-line';
	import RiCloseLine from '~icons/ri/close-line';
	import RiCheckDoubleLine from '~icons/ri/check-double-line';
	import { pendingConfirm } from '$lib/chat/stores/pendingConfirm.svelte';
	import { revealIfFollowing } from '$lib/chat/actions/snapScrollToBottom';
	import { tick } from 'svelte';

	interface Props {
		conversationId: string;
		confirmId: string;
		kind: string;
		title: string;
		summary: string;
		/** Auto mode's plain sentence; the card leads with it and tucks the raw call away. */
		plain?: string;
		decision?: 'allow' | 'deny' | 'canceled';
		reason?: string;
		/** Epoch ms this confirmation auto-denies at. Absent on an older/coarse frame that
		 *  predates the sandbox service reporting its own timeout — the static fallback copy covers that case. */
		deadlineAt?: number;
		/** "mcp" when this asks before an MCP tool runs. Its answer goes to the elicitation
		 *  route, which the confirming turn polls. Any other card is from a stored agent answer. */
		channel?: 'agent' | 'mcp';
		/** Offers "Always allow": the tool follows the person's Settings → Connectors choice, which it sets. */
		alwaysAllow?: boolean;
		/** What asks, before the call it wants to make. A turn by default; an app's pill says it is the app. */
		lead?: string;
		/** Hears the person's answer once the server has it, for a card no event stream resolves. */
		onanswered?: (allowed: boolean) => void;
	}
	let {
		conversationId,
		confirmId,
		kind,
		title,
		summary,
		plain,
		decision: givenDecision,
		reason,
		deadlineAt,
		channel,
		alwaysAllow = false,
		lead = 'This turn wants to:',
		onanswered,
	}: Props = $props();

	// Only an MCP confirmation can still be answered, through the elicitation route. A gate
	// the sandbox service opened on a stored answer belongs to a task chat no longer runs, so it reads as canceled.
	const decision = $derived(givenDecision ?? (channel === 'mcp' ? undefined : 'canceled'));

	let sending: 'allow' | 'always' | 'deny' | null = $state(null);
	// What the server said about "Always allow": true once the tool is set to allow for later turns, false
	// when the yes went through and the choice was not kept. Unset until that answer.
	let kept: boolean | undefined = $state();
	let card: HTMLDivElement | undefined = $state();

	// a card can open below the fold (a long answer pinned to the top doesn't follow its growth),
	// and one nobody sees times out to Deny. Bring it into view once, when it opens unanswered, unless the
	// person has scrolled up to read: revealIfFollowing keeps the chat autoscroll's own rule.
	let revealed = false;
	$effect(() => {
		if (!card || decision || revealed) return;
		revealed = true;
		const el = card;
		void tick().then(() => revealIfFollowing(el));
	});
	let sendError: string | null = $state(null);

	// Ticks once a second only while there's a real deadline to count down and nobody has answered yet —
	// $effect re-runs (and cleans up its own previous interval) whenever `deadlineAt`/`decision` change,
	// so this stops ticking the instant a confirm_result frame resolves the card.
	let now = $state(Date.now());
	$effect(() => {
		if (deadlineAt === undefined || decision) return;
		const id = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(id);
	});
	const secondsLeft = $derived(
		deadlineAt !== undefined ? Math.max(0, Math.ceil((deadlineAt - now) / 1000)) : undefined
	);

	// Put this card's unanswered state somewhere the tab title can see it — the card itself
	// is inside the message body, so someone in another window gets no signal that anything is waiting.
	// Keyed on `decision` rather than on mount: this component is NOT replaced when its confirmation
	// resolves (ChatMessage keys the #each on confirmId and the `decision` prop changes underneath),
	// so mount/unmount alone would leave a resolved card counted until the whole message unmounted.
	// The cleanup covers navigation away with one still open.
	$effect(() => {
		if (decision) {
			pendingConfirm.resolve(confirmId);
			return;
		}
		pendingConfirm.open(confirmId);
		return () => pendingConfirm.resolve(confirmId);
	});

	// A refusal carries a stable `reason` alongside
	// its message specifically so this doesn't collapse different causes into one generic
	// string — an ownership mismatch, a dead task and an unreachable service all need someone to do
	// something different about them, and only one of those someones is "click retry."
	const SEND_ERROR_COPY: Record<string, string> = {
		not_yours: "This confirmation isn't yours to answer.",
		not_found: 'This request is no longer available.',
		service_unreachable: 'The agent service is unreachable right now.',
	};

	async function answer(choice: 'allow' | 'always' | 'deny') {
		if (sending || decision) return;
		sending = choice;
		sendError = null;
		try {
			const res = await fetch(`${base}/conversation/${encodeURIComponent(conversationId)}/elicitation`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					elicitationId: confirmId,
					action: choice === 'deny' ? 'decline' : 'accept',
					...(choice === 'always' ? { always: true } : {}),
				}),
			});
			if (res.ok) {
				if (choice === 'always') {
					const body: { always?: boolean } = await res.json().catch(() => ({}));
					kept = body.always === true;
				}
				onanswered?.(choice !== 'deny');
				return;
			}
			// 409 (already resolved) is not a failure to report — the confirm_result frame already
			// carries, or is about to carry, the real outcome. Leave the buttons disabled; the SSE
			// frame replaces this whole branch with the resolved view shortly.
			if (res.status === 409) return;
			const body: { reason?: string } = await res.json().catch(() => ({}));
			sendError = (body.reason && SEND_ERROR_COPY[body.reason]) || "Couldn't send that — try again.";
			sending = null;
		} catch {
			sendError = "Couldn't reach the server — try again.";
			sending = null;
		}
	}

	const resolvedCopy = $derived(
		decision === 'allow'
			? 'Allowed.'
			: decision === 'canceled'
				? 'Canceled.'
				: reason === 'timeout'
					? 'Not answered in time — paused here.'
					: 'Denied.'
	);
</script>

<div
	bind:this={card}
	data-agent-confirm-card
	class="mt-1.5 flex flex-col gap-1.5 border border-[var(--ap-border-2)] bg-[var(--ap-paper-2)] px-3 py-2 text-[color:var(--ap-ink)] rounded-card"
>
	{#if decision}
		<div class="flex items-center gap-2 text-[length:var(--ap-text-2)] text-[color:var(--ap-ink-3)]">
			<span
				class="inline-block size-[6px] shrink-0 rounded-full"
				style="background: var(--ap-ink-3)"
			></span>
			<span>{plain || title || kind} — {resolvedCopy}</span>
		</div>
	{:else}
		<div class="flex items-start gap-2">
			<span
				class="relative top-1 inline-block size-[6px] shrink-0 rounded-full"
				style="background: var(--ap-building)"
			></span>
			<div class="flex flex-col gap-0.5">
				<span class="text-[length:var(--ap-text-2)] font-medium">
					{lead} {plain || title || kind}
				</span>
				{#if plain}
					<details class="text-small text-fg-3">
						<summary class="cursor-pointer">Details</summary>
						<span class="block">{title || kind}</span>
						{#if summary}<span class="block max-h-64 overflow-y-auto whitespace-pre-wrap break-all">{summary}</span>{/if}
					</details>
				{:else if summary}
					<span
						data-agent-confirm-summary
						class="block max-h-64 overflow-y-auto whitespace-pre-wrap break-all text-[length:var(--ap-text-2)] text-[color:var(--ap-ink-3)]"
						>{summary}</span
					>
				{/if}
			</div>
		</div>
		<div class="flex flex-wrap items-center gap-1.5">
			<button
				type="button"
				disabled={sending !== null}
				onclick={() => answer('allow')}
				class="flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--ap-border-2)] bg-[var(--ap-paper-2)] px-2.5 text-[length:var(--ap-text-2)] text-[color:var(--ap-ink)] transition-colors hover:bg-white/15 disabled:opacity-50"
			>
				<RiCheckLine class="size-3.5" />
				{sending === 'allow' ? 'Allowing…' : 'Allow'}
			</button>
			{#if channel === 'mcp' && alwaysAllow}
				<button
					type="button"
					disabled={sending !== null}
					onclick={() => answer('always')}
					class="flex h-7 shrink-0 items-center gap-1.5 rounded-pill border border-line-2 bg-bg-2 px-2.5 text-small text-fg-1 transition-colors hover:bg-surface-2 disabled:opacity-50"
				>
					<RiCheckDoubleLine class="size-3.5" />
					{sending === 'always' ? 'Allowing…' : 'Always allow'}
				</button>
			{/if}
			<button
				type="button"
				disabled={sending !== null}
				onclick={() => answer('deny')}
				class="flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--ap-border-2)] bg-[var(--ap-paper-2)] px-2.5 text-[length:var(--ap-text-2)] text-[color:var(--ap-ink)] transition-colors hover:bg-white/15 disabled:opacity-50"
			>
				<RiCloseLine class="size-3.5" />
				{sending === 'deny' ? 'Denying…' : 'Deny'}
			</button>
			<span class="text-[length:var(--ap-text-1)] text-[color:var(--ap-ink-3)]">
				{secondsLeft !== undefined
					? `Pauses in ${secondsLeft}s if nobody answers`
					: 'Pauses if nobody answers.'}
			</span>
		</div>
		{#if sendError}
			<span class="text-[length:var(--ap-text-2)] text-[color:var(--ap-ink-3)]">{sendError}</span>
		{/if}
	{/if}
	{#if kept !== undefined}
		<span data-always-allow-note class="text-small text-fg-3">
			{#if kept}
				This tool now runs without asking, here and in later chats. To be asked again, change it in
				<a class="underline" href="{base}/settings/connectors">Settings → Connectors</a>.
			{:else}
				Allowed this once. The always-allow choice couldn't be saved; you can set it in
				<a class="underline" href="{base}/settings/connectors">Settings → Connectors</a>.
			{/if}
		</span>
	{/if}
</div>
