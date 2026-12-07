<!--
  @component
  The account page's "Bring your conversations from ChatGPT" row. The export is opened here, in the
  browser: the person unticks conversations they want to leave behind and names details to remove, and
  only then is anything sent, in batches that each fit one request (chatgptExport.ts). A removed detail
  never leaves this browser.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages.js";
	import { Button, Checkbox, Input } from "@aipotluck/alpha-ds"; // leakguard:allow (this repo's own design-system package)
	import RiUpload2Line from "~icons/ri/upload-2-line";
	import RiCloseLine from "~icons/ri/close-line";
	import { base } from "$lib/chat/paths";
	import { useConversationsStore } from "$lib/chat/stores/conversations.svelte";
	import {
		chatgptExportText,
		countDetails,
		parseChatGptExport,
		prepareChatGpt,
		summarizeChatGpt,
		type ChatGptConversation,
		type ChatGptSummary,
	} from "$lib/chat/shared/openWebUiImport/chatgptExport";
	import { batchForUpload } from "$lib/chat/shared/openWebUiImport/exportUpload";
	import { PLATFORM_BODY_BYTES } from "$lib/chat/constants/uploadLimits";

	const convsStore = useConversationsStore();
	let input = $state<HTMLInputElement | null>(null);
	let detailDraft = $state("");
	let flow = $state<
		| { kind: "idle" }
		| { kind: "picking"; conversations: ChatGptConversation[]; rows: ChatGptSummary[]; ticked: Record<string, boolean>; details: string[] }
		| { kind: "working"; done: number; total: number }
		| { kind: "done"; imported: number; updated: number; unchanged: number; skipped: number; tooLarge: number }
		| { kind: "failed"; reason: string }
	>({ kind: "idle" });

	const counts = $derived(flow.kind === "picking" ? countDetails(flow.conversations, flow.details) : new Map<string, number>());
	const tickedCount = $derived(flow.kind === "picking" ? flow.rows.filter((r) => flow.kind === "picking" && flow.ticked[r.id]).length : 0);

	async function open(file: File) {
		try {
			const conversations = parseChatGptExport(chatgptExportText(new Uint8Array(await file.arrayBuffer())));
			// A conversation with no turn a person saw (only a system message) has nothing to bring or untick.
			const rows = conversations.map(summarizeChatGpt).filter((r): r is ChatGptSummary => r !== null && r.messages > 0);
			rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
			flow = { kind: "picking", conversations, rows, ticked: Object.fromEntries(rows.map((r) => [r.id, true])), details: [] };
		} catch (e) {
			flow = { kind: "failed", reason: e instanceof Error ? e.message : String(e) };
		} finally {
			if (input) input.value = "";
		}
	}

	function addDetail() {
		const d = detailDraft.trim();
		if (flow.kind !== "picking" || !d) return;
		if (!flow.details.some((x) => x.toLowerCase() === d.toLowerCase())) flow.details = [...flow.details, d];
		detailDraft = "";
	}

	async function bringIn() {
		if (flow.kind !== "picking") return;
		const { conversations, rows, ticked, details } = flow;
		const keep = new Set(rows.filter((r) => ticked[r.id]).map((r) => r.id));
		const chosen = conversations
			.map((c) => prepareChatGpt(c, details))
			.filter((c) => typeof c.id === "string" && keep.has(c.id));
		try {
			// Under the platform cap with room for the request's own framing.
			const { batches, tooLarge } = batchForUpload(chosen, PLATFORM_BODY_BYTES - 100_000);
			const total = batches.reduce((n, b) => n + b.length, 0);
			const sum = { imported: 0, updated: 0, unchanged: 0, skipped: 0 };
			let done = 0;
			flow = { kind: "working", done, total };
			for (const batch of batches) {
				const res = await fetch(`${base}/api/v2/import/chatgpt`, {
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
				flow = { kind: "working", done, total };
			}
			flow = { kind: "done", ...sum, tooLarge: tooLarge.length };
			void convsStore.refresh();
		} catch (e) {
			flow = { kind: "failed", reason: e instanceof Error ? e.message : String(e) };
		}
	}
</script>

<div class="border-b border-line-surface px-3 py-3" data-testid="chatgpt-import-row">
	<div class="flex items-center justify-between gap-3">
		<div class="min-w-0">
			<div class="truncate type-body text-fg-1">{m.account_chatgptImportTitle()}</div>
			<div class="type-caption text-fg-3" role="status" aria-live="polite" data-testid="chatgpt-import-status">
				{#if flow.kind === "picking"}
					{m.account_chatgptImportPickTitle({ count: flow.rows.length })}
				{:else if flow.kind === "working"}
					{m.account_chatgptImportWorking({ done: flow.done, total: flow.total })}
				{:else if flow.kind === "done"}
					{m.account_chatgptImportDone({ imported: flow.imported, updated: flow.updated, unchanged: flow.unchanged })}
					{#if flow.skipped || flow.tooLarge}
						{m.account_chatgptImportLeftOut({ count: flow.skipped + flow.tooLarge })}
					{/if}
				{:else if flow.kind === "failed"}
					{m.account_chatgptImportFailed({ reason: flow.reason })}
				{:else}
					{m.account_chatgptImportHelp()}
				{/if}
			</div>
		</div>
		{#if flow.kind !== "picking"}
			<label
				class="inline-flex h-control-sm flex-none cursor-pointer items-center gap-2 border border-line-surface bg-surface-raised px-2.5 type-body text-fg-2 transition-control hover:text-fg-1 hover:tint-hover rounded-sharp"
				aria-busy={flow.kind === "working"}
			>
				<RiUpload2Line aria-hidden="true" class="size-4" />
				<span>{m.account_chatgptImportChoose()}</span>
				<input
					bind:this={input}
					type="file"
					accept=".zip,.json,application/zip,application/json"
					class="sr-only"
					aria-label={m.account_chatgptImportAria()}
					disabled={flow.kind === "working"}
					onchange={(e) => {
						const f = e.currentTarget.files?.[0];
						if (f) void open(f);
					}}
				/>
			</label>
		{/if}
	</div>

	{#if flow.kind === "picking"}
		{@const picking = flow}
		<ul class="mt-3 max-h-72 overflow-y-auto border border-line-surface rounded-sharp" data-testid="chatgpt-import-list">
			{#each picking.rows as row (row.id)}
				<li class="flex items-center gap-3 border-b border-line-surface px-3 py-2 last:border-b-0">
					<Checkbox.Root
						bind:checked={picking.ticked[row.id]}
						aria-label={m.account_chatgptImportPickAria({ title: row.title || m.account_chatgptImportUntitled() })}
					>
						<Checkbox.Indicator />
					</Checkbox.Root>
					<span class="min-w-0 flex-1 truncate type-body text-fg-1">{row.title || m.account_chatgptImportUntitled()}</span>
					<span class="flex-none type-caption text-fg-3">{m.account_chatgptImportMessages({ count: row.messages })}</span>
				</li>
			{/each}
		</ul>

		<form
			class="mt-3 flex items-end gap-2"
			onsubmit={(e) => {
				e.preventDefault();
				addDetail();
			}}
		>
			<label class="min-w-0 flex-1">
				<span class="type-caption text-fg-2">{m.account_chatgptImportDetailLabel()}</span>
				<Input bind:value={detailDraft} autocomplete="off" />
			</label>
			<Button type="submit" size="sm" casing="sentence" variant="secondary">{m.account_chatgptImportDetailAdd()}</Button>
		</form>
		<p class="mt-1 type-caption text-fg-3">{m.account_chatgptImportDetailHelp()}</p>
		{#if picking.details.length}
			<ul class="mt-2 flex flex-wrap gap-2" data-testid="chatgpt-import-details">
				{#each picking.details as detail (detail)}
					<li class="inline-flex items-center gap-1 border border-line-surface px-2 py-0.5 type-caption text-fg-2 rounded-sharp">
						<span>{detail}</span>
						<span class="text-fg-3">· {m.account_chatgptImportDetailCount({ count: counts.get(detail) ?? 0 })}</span>
						<button
							type="button"
							class="text-fg-3 hover:text-fg-1"
							aria-label={m.account_chatgptImportDetailDrop({ detail })}
							onclick={() => (picking.details = picking.details.filter((d) => d !== detail))}
						>
							<RiCloseLine aria-hidden="true" class="size-3.5" />
						</button>
					</li>
				{/each}
			</ul>
		{/if}

		<div class="mt-3 flex justify-end gap-2">
			<Button size="sm" casing="sentence" variant="ghost" onclick={() => (flow = { kind: "idle" })}>{m.account_chatgptImportCancel()}</Button>
			<Button size="sm" casing="sentence" variant="primary" disabled={tickedCount === 0} onclick={() => void bringIn()}>
				{m.account_chatgptImportStart({ count: tickedCount })}
			</Button>
		</div>
	{/if}
</div>
