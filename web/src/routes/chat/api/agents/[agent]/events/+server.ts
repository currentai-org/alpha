// One stream of everything a person's connection to an agent does, for the Agents page. It opens the
// connection if there is none. It starts with all that is open, so a reconnect needs no cursor.
import type { RequestHandler } from "@sveltejs/kit";
import { messageFor, requireAgent } from "$lib/chat/server/acp/access";
import { AgentError } from "$lib/chat/server/acp/connection";
import { linkFor } from "$lib/chat/server/acp/manager";
import type { AgentStreamMessage } from "$lib/chat/acp/types";

const HEARTBEAT_MS = 20_000;

export const GET: RequestHandler = async ({ locals, params, request }) => {
	const { userId, agent, managesSignIn } = requireAgent(locals, params.agent ?? "");
	const encoder = new TextEncoder();
	let stop = () => {};
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const beat = setInterval(() => controller.enqueue(encoder.encode(": heartbeat\n\n")), HEARTBEAT_MS);
			let unsubscribe = () => {};
			let ended = false;
			stop = () => {
				if (ended) return;
				ended = true;
				clearInterval(beat);
				unsubscribe();
			};
			const send = (message: AgentStreamMessage) => {
				if (ended) return;
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
				if (message.type !== "closed") return;
				stop();
				controller.close();
			};
			request.signal.addEventListener("abort", () => stop(), { once: true });
			try {
				const link = await linkFor(userId, agent);
				if (!ended) unsubscribe = link.subscribe((message) => send(messageFor(message, managesSignIn)));
			} catch (e) {
				send({ type: "closed", reason: e instanceof AgentError ? e.message : `Alpha could not reach ${agent.title}.` });
			}
		},
		cancel() {
			stop();
		},
	});
	return new Response(stream, {
		headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
	});
};
