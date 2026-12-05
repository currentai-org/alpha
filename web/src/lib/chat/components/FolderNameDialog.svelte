<script lang="ts">
	import { m } from '$lib/paraglide/messages.js';
	import { Button, Dialog, Field, Inline } from '@aipotluck/alpha-ds'; // leakguard:allow (this repo's own design-system package)
	import { FOLDER_NAME_MAX } from '$lib/chat/utils/chatFolders';

	/** Name a new folder, or rename one, from the side rail's Folders section. */
	interface Props {
		open?: boolean;
		/** The dialog's heading: New folder, New subfolder or Rename folder. */
		heading: string;
		/** The name the field starts with; empty for a new folder. */
		name?: string;
		onsave: (name: string) => void;
	}

	let { open = $bindable(false), heading, name = '', onsave }: Props = $props();

	let draft = $state('');
	$effect(() => {
		if (open) draft = name;
	});

	let trimmed = $derived(draft.trim());
	let canSave = $derived(trimmed.length > 0 && trimmed !== name.trim());

	function save(e?: SubmitEvent) {
		e?.preventDefault();
		if (!canSave) return;
		onsave(trimmed);
		open = false;
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Portal>
		<Dialog.Backdrop />
		<Dialog.Popup size="sm" data-testid="folder-name-dialog">
			<Dialog.Title>{heading}</Dialog.Title>
			<form onsubmit={save} class="flex flex-col gap-4">
				<Field.Root>
					<Field.Label>{m.product_folderName()}</Field.Label>
					<Field.Control bind:value={draft} maxlength={FOLDER_NAME_MAX} autofocus />
				</Field.Root>
				<Inline justify="end" gap="2">
					<Dialog.Close>{m.product_folderCancel()}</Dialog.Close>
					<Button type="submit" variant="primary" disabled={!canSave}>{m.product_folderSave()}</Button>
				</Inline>
			</form>
			<Dialog.Close />
		</Dialog.Popup>
	</Dialog.Portal>
</Dialog.Root>
