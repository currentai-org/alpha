<!-- Test harness: the pills read the session's figures from the store the chat shell puts in context. -->
<script lang="ts">
	import { createSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
	import McpAppPills from './McpAppPills.svelte';

	let { onstore, compact = false }: { onstore: (s: ReturnType<typeof createSessionFootprintStore>) => void; compact?: boolean } =
		$props();
	onstore(createSessionFootprintStore());
</script>

<McpAppPills messages={[]} meter {compact} />
