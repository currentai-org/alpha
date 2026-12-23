// The app's half of MCP Apps (ext-apps 2026-01-26), for the views Alpha ships itself: the handshake, the host
// context, the tool's result, size reports and teardown. Written out rather than taken from the SDK's `App`,
// which adds about half a megabyte to a page loaded each time a pill opens; the chat's side is the SDK's own
// AppBridge, which checks every message sent here against the spec's schemas.
type Message = { jsonrpc: "2.0"; id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
type Context = Record<string, unknown> & {
	theme?: string;
	styles?: { variables?: Record<string, string | undefined> };
};

const PROTOCOL_VERSION = "2026-01-26";

export function connectToHost(view: {
	name: string;
	/** The whole context, on connecting and after every change to it. */
	onContext: (context: Context) => void;
	onResult: (result: { structuredContent?: unknown }) => void;
}): void {
	// The proxy page is the parent, on an origin this frame is not told. Nothing private is sent to it.
	const post = (message: Omit<Message, "jsonrpc">) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
	let context: Context = {};

	function apply(change: Context): void {
		context = { ...context, ...change };
		const style = document.documentElement.style;
		if (context.theme === "light" || context.theme === "dark") style.colorScheme = context.theme;
		for (const [name, value] of Object.entries(change.styles?.variables ?? {})) {
			if (name.startsWith("--") && value) style.setProperty(name, value);
		}
		view.onContext(context);
	}

	const reportSize = () => {
		const { width, height } = document.body.getBoundingClientRect();
		post({ method: "ui/notifications/size-changed", params: { width: Math.ceil(width), height: Math.ceil(height) } });
	};

	addEventListener("message", (event) => {
		if (event.source !== parent) return;
		const msg = event.data as Message;
		if (msg?.jsonrpc !== "2.0") return;
		if (msg.id === 1 && msg.result) {
			apply(((msg.result as { hostContext?: Context }).hostContext ?? {}) as Context);
			post({ method: "ui/notifications/initialized", params: {} });
			new ResizeObserver(reportSize).observe(document.body);
		} else if (msg.method === "ui/notifications/host-context-changed") apply((msg.params ?? {}) as Context);
		else if (msg.method === "ui/notifications/tool-result") view.onResult(msg.params ?? {});
		else if ((msg.method === "ui/resource-teardown" || msg.method === "ping") && msg.id !== undefined)
			post({ id: msg.id, result: {} });
	});

	post({
		id: 1,
		method: "ui/initialize",
		params: {
			protocolVersion: PROTOCOL_VERSION,
			appInfo: { name: view.name, version: "1.0.0" },
			appCapabilities: { availableDisplayModes: ["inline"] },
		},
	});
}
