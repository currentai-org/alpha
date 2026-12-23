<!-- Test harness: the pills read the session's figures from the store the chat shell puts in context. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { createSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import McpAppPills from './McpAppPills.svelte';

	let { onstore, compact = false }: { onstore: (s: ReturnType<typeof createSessionFootprintStore>) => void; compact?: boolean } =
		$props();
	const store = createSessionFootprintStore();
	untrack(() => onstore(store));
</script>

<McpAppPills messages={[]} meter {compact} />
