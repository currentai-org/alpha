<script lang="ts">
	import { enhance } from "$app/forms";
	import { invalidateAll } from "$app/navigation";
	import { Badge, Button, Field, Inline, Stack, Switch, Toggle, ToggleGroup } from "@aipotluck/alpha-ds";
	import { page } from "$app/state";
	import { base, CHAT_API_PATH, mcpConnectPath } from "$lib/chat/paths";
	import { mcpToolPolicyFor, type McpToolPolicy } from "$lib/chat/mcpToolPolicy";
	import { m } from "$lib/paraglide/messages.js";
	import type { ChatDataField } from "$lib/chat/mcpApps/chatData";
	import { pillName } from "$lib/chat/mcpApps/pillNames";
	import { appChoice, withAppChoice } from "$lib/chat/mcpApps/pillRules";
	import { chooseApp } from "$lib/chat/mcpApps/appChoices.svelte";
	import McpAppIcon from "$lib/chat/components/mcpApps/McpAppIcon.svelte";
	import type { ActionData, PageData } from "./$types";

	// Settings → Connectors. Each service chat is connected to, its tools, and the person's
	// choice for each: always allow (no confirmation card), ask first (today's card for a tool that can
	// change something) or never (the tool is not offered and does not run). Saved with their settings.
	//
	// A signed-in person can add a server of their own and remove it again.
	let { data, form }: { data: PageData; form: ActionData } = $props();
	let adding = $state(false);
	// What a refused add sent back: the reason, and the name and address to put back in the form. The
	// token is never among them.
	const refused = $derived(
		form && "error" in form
			? { error: form.error, name: "name" in form ? form.name : "", url: "url" in form ? form.url : "" }
			: undefined
	);

	// The page owns the map once loaded; each change is saved whole, the way the server stores it.
	// svelte-ignore state_referenced_locally
	let policies = $state<Record<string, McpToolPolicy>>({ ...data.policies });
	let status = $state<"idle" | "saving" | "saved" | "failed">("idle");

	// What the Google callback sent back to this page (connectors/google/callback/+server.ts). It reports
	// the callback only: any later action on this page leaves the URL unchanged, so it clears the note
	// rather than let "Google is connected." stand beside an account just disconnected.
	let googleNoteCleared = $state(false);
	const clearGoogleNote = () => {
		googleNoteCleared = true;
	};
	const googleNote = $derived.by(() => {
		if (googleNoteCleared) return undefined;
		const q = page.url.searchParams;
		if (q.get("google") === "connected") return "Google is connected.";
		if (q.get("google") === "picked") {
			const n = Number(q.get("n"));
			return n === 1 ? "Chat can now read the Drive file you picked." : "Chat can now read the Drive files you picked.";
		}
		const err = q.get("google_error");
		if (err === "denied") return "Google wasn’t connected: you cancelled on Google’s screen.";
		if (err === "scopes") return "Google wasn’t connected: Gmail and Calendar both need to be ticked on Google’s screen.";
		if (err) return "Google couldn’t be connected just now. Try again.";
		return undefined;
	});

	// What the sign-in callback for a server of the person's own sent back
	// (api/connectors/mcp/callback/+server.ts). Cleared by any later action, like the Google note.
	const mcpNote = $derived.by(() => {
		if (googleNoteCleared) return undefined;
		const q = page.url.searchParams;
		if (q.get("mcp") === "connected") return "Your server is connected.";
		const err = q.get("mcp_error");
		if (err === "denied") return "Your server wasn’t connected: you cancelled on its sign-in page.";
		if (err === "needs_app")
			return "This server only lets in apps registered with it, and this Alpha has none registered there. Whoever runs this Alpha can add one (MCP_OAUTH_CLIENTS).";
		if (err) return "Your server couldn’t be connected just now. Try again.";
		return undefined;
	});

	const WRITE_OPTIONS: [McpToolPolicy, string][] = [
		["allow", "Always allow"],
		["ask", "Ask first"],
		["block", "Never"],
	];
	// A read-only, closed-world tool already runs without asking, so "ask" and "allow" are the same choice for it.
	const READ_OPTIONS: [McpToolPolicy, string][] = [
		["allow", "Allow"],
		["block", "Never"],
	];

	function shown(fnName: string, runsWithoutAsking: boolean): McpToolPolicy {
		const p = mcpToolPolicyFor(policies, fnName);
		return runsWithoutAsking && p === "ask" ? "allow" : p;
	}

	// The same for apps: which are in chat at all, and which chat data each server's may read. Pinning is done there.
	// svelte-ignore state_referenced_locally
	let pills = $state<Record<string, boolean>>({ ...data.apps?.pills });
	// svelte-ignore state_referenced_locally
	let grants = $state<Record<string, ChatDataField[]>>({ ...data.apps?.grants });
	/** A tool set to never run has no app to choose about. */
	const apps = $derived((data.apps?.list ?? []).filter((a) => mcpToolPolicyFor(policies, a.fnName) !== "block"));
	const FIELD_LABELS: Record<ChatDataField, () => string> = {
		"usage.energy": m.product_mcpAppFieldEnergy,
		"usage.water": m.product_mcpAppFieldWater,
		"usage.time": m.product_mcpAppFieldTime,
		"usage.answers": m.product_mcpAppFieldAnswers,
	};

	async function switchApp(fnName: string, on: boolean) {
		const before = appChoice(pills, fnName);
		const choice = on ? "listed" : "off";
		pills = withAppChoice(pills, fnName, choice);
		status = "saving";
		const saved = await chooseApp(fnName, choice);
		status = saved ? "saved" : "failed";
		if (!saved) pills = withAppChoice(pills, fnName, before);
		// The chat page has some of its apps from the layout's data.
		else await invalidateAll();
	}

	async function grant(key: string, field: ChatDataField, on: boolean) {
		const before = grants;
		const rest = (grants[key] ?? []).filter((f) => f !== field);
		grants = { ...grants, [key]: on ? [...rest, field] : rest };
		if (!(await save({ mcpAppGrants: grants }))) grants = before;
	}

	async function choose(fnName: string, next: McpToolPolicy) {
		const before = policies;
		policies = { ...policies, [fnName]: next };
		if (!(await save({ mcpToolPolicies: policies }))) policies = before;
	}

	/** Saves one choice map whole. False, with the page saying so, when it was not saved. */
	async function save(body: object): Promise<boolean> {
		status = "saving";
		try {
			const res = await fetch(`${base}/settings`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			await res.text();
			if (!res.ok) throw new Error(String(res.status));
			status = "saved";
			return true;
		} catch {
			status = "failed";
			return false;
		}
	}
</script>

<div class="flex flex-col gap-6">
	<p class="type-body text-fg-2">
		The services this chat is connected to, and what each of their tools may do. A tool that can change
		something asks you before it runs, unless you set it to always allow.
	</p>

	{#if apps.length > 0}
		<section class="flex flex-col gap-3" aria-labelledby="connector-apps" data-connector-apps>
			<h2 id="connector-apps" class="type-subhead text-fg-1">{m.product_mcpAppsSetting()}</h2>
			<p class="type-body text-fg-2">{m.product_mcpAppsSettingWhat()}</p>
			{#if apps.some((a) => a.takesInput)}
				<p class="type-body text-fg-2" data-connector-results-kept>{m.product_mcpAppsResultsKept()}</p>
			{/if}
			{#each apps as app (app.fnName)}
				<label class="flex items-center justify-between gap-4 type-body text-fg-1" data-connector-pill={app.fnName}>
					<span class="flex min-w-0 items-center gap-2">
						<McpAppIcon src={app.icon} />
						<span class="min-w-0 wrap-anywhere">
							{pillName(app, data.apps?.list ?? []).name}
							{#if app.takesInput}<span class="block type-caption text-fg-2">{m.product_mcpAppKeepsResults()}</span>{/if}
							{#if app.house?.live}<span class="block type-caption text-fg-2">{m.product_mcpAppMeterSetting()}</span>{/if}
						</span>
					</span>
					<Switch.Root
						checked={appChoice(pills, app.fnName) !== "off"}
						onCheckedChange={(on: boolean) => void switchApp(app.fnName, on)}><Switch.Thumb /></Switch.Root
					>
				</label>
			{/each}
		</section>
	{/if}

	{#if data.google}
		<section class="flex flex-col gap-3" aria-labelledby="connector-google-account" data-connector-google>
			<h2 id="connector-google-account" class="type-subhead text-fg-1">Google</h2>
			{#if !data.google.available}
				<p class="type-body text-fg-2" data-connector-google-state="unconfigured">
					Google isn’t set up on this server yet. Whoever runs it can turn it on (selfhost/README.md, “Google”).
				</p>
			{:else if !data.signedIn}
				<p class="type-body text-fg-2" data-connector-google-state="signed-out">Sign in to connect your Google account.</p>
			{:else if data.google.email}
				<div class="flex flex-wrap items-center justify-between gap-2" data-connector-google-state="connected">
					<span class="type-body text-fg-1">Connected as {data.google.email}</span>
					<form method="POST" action="?/disconnectGoogle" use:enhance={clearGoogleNote}>
						<Button type="submit" variant="secondary" size="sm">Disconnect</Button>
					</form>
				</div>
				<p class="type-body text-fg-2">
					{#if !data.google.driveReads}
						Chat can read your Gmail and Calendar, and never sends, deletes or changes anything there.
					{:else if data.google.driveWhole}
						Chat can read your Gmail, your Calendar and your whole Drive, and never sends, deletes or changes
						anything there.
					{:else}
						Chat can read your Gmail, your Calendar and the Drive files you choose, and never sends, deletes or
						changes anything there.
					{/if}
					Disconnect removes our copy of your Google sign-in. To remove Alpha at Google as well, take it off
					the third-party connections in your Google account.
				</p>
				{#if data.google.driveMissing}
					<div class="flex flex-wrap items-center justify-between gap-2" data-connector-google-drive="missing">
						<span class="type-body text-fg-2">Reconnect to let chat read your Drive files too, read-only.</span>
						<Button href="{CHAT_API_PATH}/connectors/google/connect" variant="secondary" size="sm" data-sveltekit-reload
							>Reconnect for Drive</Button
						>
					</div>
				{:else if data.google.picker && !data.google.driveWhole}
					<div class="flex flex-wrap items-center justify-between gap-2" data-connector-google-drive="picker">
						<span class="type-body text-fg-2">Chat reads only the Drive files you pick here.</span>
						<Button href="{CHAT_API_PATH}/connectors/google/picker" variant="secondary" size="sm" data-sveltekit-reload
							>Choose Drive files</Button
						>
					</div>
				{/if}
			{:else}
				<p class="type-body text-fg-2" data-connector-google-state="disconnected">
					{#if data.google.driveReads}
						Let chat read your Gmail, your Calendar and the Drive files you choose, for questions like “what’s on
						my calendar tomorrow?”. It can’t send, delete or change anything there.
					{:else}
						Let chat read your Gmail and your Calendar, for questions like “what’s on my calendar tomorrow?”. It
						can’t send, delete or change anything there.
					{/if}
				</p>
				<Inline justify="start">
					<Button href="{CHAT_API_PATH}/connectors/google/connect" variant="primary" data-sveltekit-reload>Connect Google</Button>
				</Inline>
			{/if}
			{#if googleNote}
				<p class="m-0 type-body text-fg-1" role="status" data-connector-google-note>{googleNote}</p>
			{/if}
		</section>
	{/if}

	{#if mcpNote}
		<p class="m-0 type-body text-fg-1" role="status" data-connector-mcp-note>{mcpNote}</p>
	{/if}

	{#if data.servers.length === 0}
		<p class="type-body text-fg-2" data-connectors-empty>No services are connected to this chat yet.</p>
	{/if}

	{#each data.servers as server (server.name)}
		<section class="flex flex-col gap-3" aria-labelledby="connector-{server.name}" data-connector={server.name}>
			<div class="flex flex-wrap items-baseline justify-between gap-2">
				<h2 id="connector-{server.name}" class="type-subhead text-fg-1">{server.name}</h2>
				<span class="type-caption text-fg-2">{server.host}</span>
			</div>
			<div class="flex flex-wrap items-center justify-between gap-2">
				<span
					class="type-caption text-fg-2"
					data-connector-status={server.signIn ?? (server.tools.length > 0 ? "connected" : "unreachable")}
				>
					{#if server.signIn === "connect"}Not signed in{:else if server.signIn === "reconnect"}Signed out{:else if server.tools.length > 0}Connected · {server.tools.length} {server.tools.length === 1 ? "tool" : "tools"}{:else}Not answering{/if}
				</span>
				{#if server.ownId}
					<Inline justify="end">
						{#if server.signIn}
							<!-- A full page load: the connect route sends the browser on to the server's own sign-in page. -->
							<Button
								href={mcpConnectPath(server.ownId)}
								variant="primary"
								size="sm"
								data-sveltekit-reload
								aria-label="{server.signIn === 'connect' ? 'Connect' : 'Reconnect'} {server.name}"
								>{server.signIn === "connect" ? "Connect" : "Reconnect"}</Button
							>
						{/if}
						<form method="POST" action="?/remove" use:enhance={clearGoogleNote}>
							<input type="hidden" name="id" value={server.ownId} />
							<Button type="submit" variant="secondary" size="sm" aria-label="Remove {server.name}">Remove</Button>
						</form>
					</Inline>
				{/if}
			</div>
			{#if server.signIn === "connect"}
				<p class="type-body text-fg-2">Sign in to this server to let chat use its tools.</p>
			{:else if server.signIn === "reconnect"}
				<p class="type-body text-fg-2">
					Your sign-in to this server stopped working, so its tools are left out of chat. Reconnect to sign in again.
				</p>
			{:else if server.tools.length === 0}
				<p class="type-body text-fg-2">This service didn’t answer just now, so its tools aren’t listed. They’re left out of chat until it does.</p>
			{:else}
				<ul class="flex flex-col gap-3" aria-label="Tools on {server.name}">
					{#each server.tools as tool (tool.fnName)}
						<li class="flex flex-col gap-2 border border-line-2 p-3 rounded-card" data-connector-tool={tool.fnName}>
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="type-label text-fg-1">{tool.name}</span>
								{#if tool.readOnly}
									<Badge tone="outline">Read-only</Badge>
								{:else}
									<Badge tone="caution">Changes something</Badge>
								{/if}
							</div>
							{#if tool.description}
								<p class="type-body text-fg-2">{tool.description}</p>
							{/if}
							<ToggleGroup
								value={[shown(tool.fnName, tool.runsWithoutAsking)]}
								onValueChange={(v: string[]) => v[0] && choose(tool.fnName, v[0] as McpToolPolicy)}
								aria-label="{tool.name} on {server.name}"
							>
								{#each tool.runsWithoutAsking ? READ_OPTIONS : WRITE_OPTIONS as [value, label] (value)}
									<Toggle {value}>{label}</Toggle>
								{/each}
							</ToggleGroup>
						</li>
					{/each}
				</ul>
			{/if}
			{#if data.apps && server.appData.asks.length > 0}
				<fieldset class="flex flex-col gap-2 border border-line-2 p-3 rounded-card" data-connector-chat-data={server.name}>
					<legend class="px-1 type-label text-fg-1">{m.product_mcpAppDataTitle()}</legend>
					<p class="type-body text-fg-2">{m.product_mcpAppDataWhat({ server: server.name })}</p>
					{#each server.appData.asks as field (field)}
						<label class="flex items-center justify-between gap-4 type-body text-fg-1">
							{FIELD_LABELS[field]()}
							<Switch.Root
								checked={grants[server.appData.key]?.includes(field) ?? false}
								onCheckedChange={(on: boolean) => void grant(server.appData.key, field, on)}><Switch.Thumb /></Switch.Root
							>
						</label>
					{/each}
				</fieldset>
			{/if}
		</section>
	{/each}

	{#if data.mcpServers}
	<section class="flex flex-col gap-3" aria-labelledby="connector-add">
		<h2 id="connector-add" class="type-subhead text-fg-1">Add your own server</h2>
		{#if data.signedIn}
			<form
				method="POST"
				action="?/add"
				class="flex flex-col gap-3"
				data-testid="connector-add-form"
				use:enhance={() => {
					clearGoogleNote();
					adding = true;
					return async ({ result, update }) => {
						// A server that has you sign in comes back as a redirect to its connect route, which
						// leaves this app for the server's own sign-in page: a full page load, never a client one.
						if (result.type === "redirect") {
							window.location.assign(result.location);
							return;
						}
						await update();
						adding = false;
					};
				}}
			>
				<Stack gap="3">
					<Field.Root>
						<Field.Label>Name</Field.Label>
						<Field.Control name="name" value={refused?.name ?? ""} autocomplete="off" placeholder="notes" required />
						<Field.Description>Lower-case letters, digits and hyphens. Its tools are named after it.</Field.Description>
					</Field.Root>
					<Field.Root>
						<Field.Label>Server URL</Field.Label>
						<Field.Control name="url" type="url" value={refused?.url ?? ""} autocomplete="off" placeholder="https://example.com/mcp" required />
						<Field.Description>A remote MCP server that speaks Streamable HTTP, at a public https:// address.</Field.Description>
					</Field.Root>
					<Field.Root>
						<Field.Label>Bearer token (optional)</Field.Label>
						<Field.Control name="token" type="password" autocomplete="off" />
						<Field.Description>
								Sent only to this server. Stored encrypted and never shown again. Leave it empty for a server
								that has you sign in: you’ll go to its sign-in page next.
							</Field.Description>
					</Field.Root>
				</Stack>
				{#if refused?.error}
					<p class="m-0 type-body text-fg-1" role="alert" data-testid="connector-add-error">{refused.error}</p>
				{/if}
				<Inline justify="end">
					<Button type="submit" variant="primary" disabled={adding}>{adding ? "Adding…" : "Add server"}</Button>
				</Inline>
			</form>
		{:else}
			<p class="type-body text-fg-2" data-connector-add-signin>Sign in to add an MCP server of your own.</p>
		{/if}
	</section>
	{/if}

	<p class="type-caption text-fg-2" aria-live="polite" data-connectors-status={status}>
		{#if status === "saving"}Saving…{:else if status === "saved"}Saved{:else if status === "failed"}Couldn’t save that change. Try again.{/if}
	</p>
</div>
