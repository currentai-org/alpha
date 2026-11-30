<script lang="ts">
	import RiStickyNoteLine from '~icons/ri/sticky-note-line';
	import AnswerNote from './AnswerNote.svelte';
	import { base } from '$lib/chat/paths';
	import type { LoadedMemoryNote } from '$lib/chat/types/Message';

	// This answer was written with some of the person's memory notes in front of the model. The note
	// names each one and why it was read, so the person can see what shaped the answer and fix the note.
	let { notes }: { notes: ReadonlyArray<LoadedMemoryNote> } = $props();
</script>

<div data-testid="memory-notes-note">
	<AnswerNote icon={RiStickyNoteLine} title="Used your memory notes" tone="info">
		<ul class="flex flex-col gap-0.5">
			{#each notes as note (note.id)}
				<li data-testid="memory-notes-note-item">
					{note.title}
					<span class="text-fg-3">
						· {note.reason === 'every-conversation' ? 'used in every conversation' : `matched ${(note.matched ?? []).map((w) => `"${w}"`).join(', ')}`}
					</span>
				</li>
			{/each}
		</ul>
		<p><a class="underline decoration-line-3 underline-offset-2 hover:text-fg-1" href="{base}/settings/memory">Edit your memory notes</a></p>
	</AnswerNote>
</div>
