// Messages between the chat page and an MCP App's sandbox proxy, for the SDK's AppBridge.
//
// The SDK's own PostMessageTransport posts to any origin ("*"), checks only which window a message came from,
// and logs each one to the console. This carries the session's figures, so it posts to the sandbox origin
// alone: if that frame were ever navigated elsewhere, the browser would drop the message.
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";

type Transport = Parameters<AppBridge["connect"]>[0];
type JsonRpc = Parameters<NonNullable<Transport["onmessage"]>>[0];

export function frameTransport(frame: Window, origin: string, page: Window = window): Transport {
	const listen = (event: MessageEvent) => {
		if (event.source !== frame || event.origin !== origin) return;
		if (event.data?.jsonrpc !== "2.0") return;
		transport.onmessage?.(event.data as JsonRpc);
	};
	const transport: Transport = {
		async start() {
			page.addEventListener("message", listen);
		},
		async send(message) {
			frame.postMessage(message, origin);
		},
		async close() {
			page.removeEventListener("message", listen);
			transport.onclose?.();
		},
	};
	return transport;
}
