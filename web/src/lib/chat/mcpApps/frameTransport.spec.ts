import { describe, expect, it, vi } from "vitest";
import { frameTransport } from "./frameTransport";

const ORIGIN = "https://apps.example.org";
function setup() {
	const page = new EventTarget();
	const frame = { postMessage: vi.fn() };
	const transport = frameTransport(frame as never, ORIGIN, page as never);
	const heard = vi.fn();
	transport.onmessage = heard;
	const say = (over: { source?: unknown; origin?: string; data?: unknown }) =>
		page.dispatchEvent(Object.assign(new Event("message"), { source: frame, origin: ORIGIN, data: { jsonrpc: "2.0", method: "ping", id: 1 }, ...over }));
	return { frame, transport, heard, say };
}

describe("frameTransport", () => {
	it("posts to the sandbox origin alone, so a frame gone elsewhere receives nothing", async () => {
		const { frame, transport } = setup();
		const message = { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: {} } as const;
		await transport.send(message);
		expect(frame.postMessage).toHaveBeenCalledWith(message, ORIGIN);
	});
	it("hears only its own frame, at the sandbox origin, speaking JSON-RPC", async () => {
		const { transport, heard, say } = setup();
		await transport.start();
		say({ source: {} });
		say({ origin: "https://evil.example" });
		say({ data: "hello" });
		say({ data: null });
		expect(heard).not.toHaveBeenCalled();
		say({});
		expect(heard).toHaveBeenCalledTimes(1);
	});
	it("hears nothing once closed", async () => {
		const { transport, heard, say } = setup();
		await transport.start();
		await transport.close();
		say({});
		expect(heard).not.toHaveBeenCalled();
	});
});
