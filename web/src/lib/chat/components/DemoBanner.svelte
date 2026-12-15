<script lang="ts">
	import { m } from '$lib/paraglide/messages.js';
	import { page } from '$app/state';
	import { Banner } from '$lib/components/ui/banner';
	import { SELF_HOST_URL } from '$lib/chat/constants/retention';

	// The no-data demo (server/demo.ts) says what it is on every page: nothing a visitor types is
	// kept, and running your own is where a chat lasts. Dismissed for the current view only, like the
	// maintenance banner, so it is back on the next load.
	let dismissed = $state(false);
</script>

{#if page.data.demo && !dismissed}
	<Banner dismissible ondismiss={() => (dismissed = true)} data-testid="demo-banner">
		<span>
			{m.chat_demoBanner()}
			<a href={SELF_HOST_URL} rel="noopener" target="_blank" class="underline underline-offset-2">{m.chat_demoSelfHost()}</a>
		</span>
	</Banner>
{/if}
