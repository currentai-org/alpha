<script lang="ts">
	// One open MCP App: the sandboxed frame and the host's half of the protocol (ext-apps 2026-01-26), run by
	// the SDK's AppBridge. The app gets its own call and result, Alpha's look and language, and the chat fields
	// it was granted. It may ask for its own server's tools and resources and to open a link (appRequests.ts), and
	// for nothing else: no messages, model context, downloads or other display modes are offered to it.
	import type { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
	import { onDestroy, onMount } from 'svelte';
	import { Spinner } from '@aipotluck/alpha-ds';
	import { m } from '$lib/paraglide/messages.js';
	import { getLocale } from '$lib/paraglide/runtime.js';
	import { CHAT_DATA_META_KEY, chatDataFor, type UsageSource } from '$lib/chat/mcpApps/chatData';
	import type { AppRequests } from '$lib/chat/mcpApps/appRequests';
	import { frameTransport } from '$lib/chat/mcpApps/frameTransport';
	import { hostLook, houseType, HOUSE_TYPE_KEY } from '$lib/chat/mcpApps/hostStyles';
	import { APP_BLOCKED, type McpAppPayload } from '$lib/chat/mcpApps/payload';
	import type { McpAppCall } from '$lib/chat/mcpApps/pillRules';

	interface Props {
		app: McpAppPayload;
		call: McpAppCall;
		title: string;
		usage: UsageSource;
		/** Answers what the app asks for. */
		requests: AppRequests;
		/** The tallest the frame may be; an app with more to show scrolls inside it. */
		maxHeight: number;
		/** Also tell the app the theme's type: an extra for Alpha's own (hostStyles.ts `houseType`). */
		houseLook?: boolean;
		/** The app asked to be closed. */
		onclose: () => void;
	}
	let { app, call, title, usage, requests, maxHeight, houseLook = false, onclose }: Props = $props();

	/** Nothing heard by then: the app is broken, or its frame was blocked. */
	const START_TIMEOUT_MS = 15_000;
	/** How long an app may take to put itself away before its frame goes regardless. */
	const TEARDOWN_MS = 250;
	const MIN_HEIGHT = 64;
	/** The frame's height until the app says its own. An app drawn to fill its window has none to say but the
	 *  height it was given, so this is also what such an app keeps. */
	const START_HEIGHT = 400;
	/** How long a started app has to say its height before it is shown at the one it was given. */
	const SIZE_WAIT_MS = 200;

	let box = $state<HTMLDivElement>();
	let frame = $state<HTMLIFrameElement>();
	let phase = $state<'starting' | 'running' | 'failed'>('starting');
	/** What the app last asked for. */
	let wanted = $state(START_HEIGHT);
	/** Its height is settled enough to show, so a small app does not flash tall as it opens. */
	let sized = $state(false);
	const most = $derived(Math.max(MIN_HEIGHT, Math.min(maxHeight, 720)));
	const height = $derived(Math.min(Math.max(wanted, MIN_HEIGHT), most));
	/** The browser refused to run code this app made as it ran. Apps also try that just to see, and go on without it,
	 *  so it says something only about one that never started. */
	let blocked = $state(false);
	let bridge: AppBridge | undefined;
	let gone = false;

	const chatData = $derived(chatDataFor(app.fields, usage));

	function context() {
		const look = hostLook(box as HTMLDivElement);
		return {
			theme: look.theme,
			// The spec's type names every variable; a host may send any of them.
			styles: { variables: look.variables as never },
			locale: getLocale(),
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			displayMode: 'inline' as const,
			availableDisplayModes: ['inline' as const],
			containerDimensions: { width: box?.clientWidth ?? 0, maxHeight: most },
			platform: 'web' as const,
			...(houseLook ? { [HOUSE_TYPE_KEY]: houseType(box as HTMLDivElement) } : {}),
			...(chatData ? { [CHAT_DATA_META_KEY]: chatData } : {})
		};
	}

	onMount(() => {
		const timer = setTimeout(() => {
			if (phase === 'starting') phase = 'failed';
		}, START_TIMEOUT_MS);
		void start().catch(() => (phase = 'failed'));
		// A change of mode or theme reaches an open app too.
		const refresh = () => phase === 'running' && bridge?.setHostContext(context());
		const observer = new MutationObserver(refresh);
		observer.observe(document.documentElement, { attributes: true, subtree: false });
		observer.observe(document.body, { attributes: true, subtree: false });
		const system = matchMedia('(prefers-color-scheme: dark)');
		system.addEventListener('change', refresh);
		return () => {
			clearTimeout(timer);
			observer.disconnect();
			system.removeEventListener('change', refresh);
		};
	});

	async function start() {
		const { AppBridge } = await import('@modelcontextprotocol/ext-apps/app-bridge');
		const target = frame?.contentWindow;
		if (gone || !frame || !target) return;
		const b = new AppBridge(
			null,
			{ name: 'Alpha', version: __APP_VERSION__ },
			// Only what is answered below; an app hides or drops what its host does not offer.
			{ sandbox: { csp: $state.snapshot(app.csp) }, serverTools: {}, serverResources: {}, openLinks: {} },
			{ hostContext: context() }
		);
		bridge = b;
		// Results pass through as the server sent them; the bridge checks them against the spec's schemas.
		b.oncalltool = async ({ name, arguments: args }) =>
			(await requests.callTool({ name, ...(args ? { arguments: args } : {}) })) as Awaited<ReturnType<NonNullable<typeof b.oncalltool>>>;
		b.onreadresource = async ({ uri }) =>
			(await requests.readResource({ uri })) as Awaited<ReturnType<NonNullable<typeof b.onreadresource>>>;
		b.onlistresources = async (params) =>
			(await requests.listResources(params)) as Awaited<ReturnType<NonNullable<typeof b.onlistresources>>>;
		b.onopenlink = async ({ url }) => ((await requests.openLink(url)) ? {} : { isError: true });
		// The proxy says it is ready once. A second time is a page that has been replaced, which gets nothing.
		let handed = false;
		b.addEventListener('sandboxready', () => {
			if (handed) return;
			handed = true;
			void b.sendSandboxResourceReady({ html: app.html, sandbox: 'allow-scripts', csp: $state.snapshot(app.csp) });
		});
		b.fallbackNotificationHandler = async ({ method }) => {
			if (method === APP_BLOCKED) blocked = true;
		};
		b.addEventListener('initialized', () => {
			if (phase === 'running') return;
			phase = 'running';
			setTimeout(() => (sized = true), SIZE_WAIT_MS);
			const { arguments: args, result } = $state.snapshot(call);
			void b.sendToolInput({ arguments: args });
			void b.sendToolResult(result as Parameters<typeof b.sendToolResult>[0]);
			// What changed between building the first context and now.
			b.setHostContext(context());
		});
		b.addEventListener('sizechange', ({ height: asked }) => {
			if (!asked) return;
			wanted = asked;
			sized = true;
		});
		b.addEventListener('requestteardown', () => onclose());
		await b.connect(frameTransport(target, new URL(app.sandboxUrl).origin));
		if (!gone) frame.src = app.sandboxUrl;
	}

	// The granted figures are live, so each change is sent to the open app, as is a change in the room it has.
	$effect(() => {
		void chatData;
		void most;
		if (phase === 'running') bridge?.setHostContext(context());
	});

	/** Tells the app it is closing, as the spec requires, and waits briefly for it to say it is done. */
	export async function teardown(): Promise<void> {
		if (phase !== 'running' || !bridge) return;
		await Promise.race([
			bridge.teardownResource({}).catch(() => {}),
			new Promise((done) => setTimeout(done, TEARDOWN_MS))
		]);
	}

	onDestroy(() => {
		gone = true;
		void bridge?.close();
	});
</script>

<div
	bind:this={box}
	class={['relative w-full overflow-hidden', phase !== 'failed' && !sized && 'h-16']}
	data-mcp-app={app.toolName}
	data-mcp-app-state={phase}
>
	{#if phase === 'failed'}
		<p class="m-0 p-4 type-body text-fg-2" role="alert">{blocked ? m.product_mcpAppBlocked() : m.product_mcpAppFailed()}</p>
	{:else}
		{#if !sized}
			<div class="absolute inset-0 grid place-items-center"><Spinner label={m.product_mcpAppLoading()} /></div>
		{/if}
		<!-- The proxy page's own sandbox, as the spec sets it; the app inside it gets scripts and nothing more. -->
		<iframe
			bind:this={frame}
			{title}
			sandbox="allow-scripts allow-same-origin"
			referrerpolicy="no-referrer"
			class="block w-full border-0 bg-transparent"
			class:invisible={!sized}
			{height}
		></iframe>
	{/if}
</div>
