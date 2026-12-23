<!--
SPDX-FileCopyrightText: 2018- The Hugging Face team
SPDX-License-Identifier: Apache-2.0
Modified by Current AI from huggingface/chat-ui.
-->
<script lang="ts">
	import { page } from '$app/state';
	import ChatShell from '$lib/chat/components/ChatShell.svelte';
	import { setStandIns } from '$lib/chat/routing/standIns';
	import { isLocalModelId } from '$lib/chat/identity';
	import { keepModelsFresh } from '$lib/chat/utils/modelsFresh';
	import { safeInvalidate } from '$lib/chat/utils/safeInvalidate';

	let { data = $bindable(), children } = $props();

	// Name each model the gateway serves through a listed sibling at the sibling's version, in this
	// render and after every reload of the model list (standIns.ts).
	setStandIns(data.models);
	$effect.pre(() => setStandIns(data.models));

	// With MODEL_GATEWAY_USES_SIGN_IN on, a model the gateway gives this person or takes from them shows in an
	// open page, and so does the gateway starting or ceasing to answer them.
	$effect(() => {
		const everyMs = data.modelsRefreshMs;
		if (!everyMs) return;
		return keepModelsFresh(
			everyMs,
			() => ({
				models: data.models.map((model: { id: string }) => model.id).filter((id: string) => !isLocalModelId(id)),
				problem: data.gatewayProblem
			}),
			() => safeInvalidate('app:models')
		);
	});

	// The landing page (+page.server.ts) hands its head tags to a Payload page when one exists at
	// slug `chat`, and a public page that writes its own (languages/, `ownsHeadTags`) does the same;
	// ChatShell's own tags stand down only on those pages.
	const hasPageSeo = $derived(Boolean(page.data.landingSeoPage || page.data.ownsHeadTags));
</script>

<ChatShell bind:data {hasPageSeo}>
	{@render children?.()}
</ChatShell>
