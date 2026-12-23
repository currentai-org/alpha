<script lang="ts">
	import { page } from '$app/state';
	import { m } from '$lib/paraglide/messages.js';
	import { gatewayProblemCopy, offersSignIn, signInAgainHref } from '$lib/chat/gatewayProblemCopy';
	import type { GatewayProblem } from '$lib/chat/types/GatewayProblem';
	import { Button, ComposerAccessory } from '@aipotluck/alpha-ds';
	import RiErrorWarningLine from '~icons/ri/error-warning-line';

	// MODEL_GATEWAY_USES_SIGN_IN: why the model gateway will not answer this person right now. The page asks
	// again every half minute (utils/modelsFresh.ts), so this goes on its own once access is back.
	let { problem }: { problem: GatewayProblem } = $props();

	const text = $derived(gatewayProblemCopy(problem, !!page.data.user));
</script>

{#if text}
	<ComposerAccessory.Notice icon={RiErrorWarningLine} data-testid="gateway-problem">
		<span role="alert">{text}</span>
		{#snippet action()}
			{#if offersSignIn(problem)}
				<!-- Leaving for sign-in keeps the draft (ChatWindow's beforeNavigate). -->
				<Button variant="secondary" size="sm" casing="sentence" href={signInAgainHref(page.url)}
					>{page.data.user ? m.account_signInAgain() : m.product_signIn()}</Button
				>
			{/if}
		{/snippet}
	</ComposerAccessory.Notice>
{/if}
