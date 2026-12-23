// A small agent built with the official SDK, for the specs here. Each prompt's text picks what it does.
import { agent, methods, RequestError, type AgentContext, type InitializeResponse, type SessionConfigOption } from "@agentclientprotocol/sdk";
import type { Stream } from "@agentclientprotocol/sdk";

/** Two message streams joined back to back, as a transport would join them. */
export function streamPair(): { ours: Stream; theirs: Stream; hangUp: () => void } {
	const up = new TransformStream();
	let hangUp = () => {};
	const down = new TransformStream({
		start(controller) {
			hangUp = () => controller.terminate();
		},
	});
	return {
		hangUp: () => hangUp(),
		ours: { writable: up.writable, readable: down.readable } as Stream,
		theirs: { writable: down.writable, readable: up.readable } as Stream,
	};
}

export type Seen = { method: string; params: unknown }[];

const effort = (value: string): SessionConfigOption => ({
	type: "select",
	id: "effort",
	name: "Effort",
	currentValue: value,
	options: [
		{ value: "low", name: "Low" },
		{ value: "high", name: "High" },
	],
});
const fast = (on: boolean): SessionConfigOption => ({ type: "boolean", id: "fast", name: "Fast", currentValue: on });

/** Everything the agent can do, so a spec takes away what it wants missing. */
export const FULL: InitializeResponse = {
	protocolVersion: 1,
	agentInfo: { name: "test-agent", title: "Test agent", version: "1.2.3" },
	agentCapabilities: {
		loadSession: true,
		promptCapabilities: { image: true, embeddedContext: true },
		mcpCapabilities: { http: true },
		sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, title: {} },
		auth: { logout: {}, status: {} },
	},
	authMethods: [
		{ id: "browser", name: "Browser" },
		{ type: "terminal", id: "tty", name: "Terminal" },
	],
};

/** The agent itself, for a spec or script that serves it some other way. */
export function testAgent(opts: { init?: InitializeResponse; signedIn?: boolean; ids?: string } = {}) {
	const seen: Seen = [];
	const note = (method: string, params: unknown) => void seen.push({ method, params });
	let signedIn = opts.signedIn ?? true;
	let sessions = 0;
	const stops = new Map<string, () => void>();
	const values = { effort: "low", fast: false };
	const config = () => [effort(values.effort), fast(values.fast)];
	const text = (client: AgentContext, sessionId: string, words: string, messageId?: string) =>
		client.notify(methods.client.session.update, {
			sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words }, ...(messageId ? { messageId } : {}) },
		});

	const app = agent({ name: "test-agent" })
		.onRequest(methods.agent.initialize, ({ params }) => {
			note("initialize", params);
			return opts.init ?? FULL;
		})
		.onRequest(methods.agent.auth.status, () => ({ state: signedIn ? "authenticated" : "unauthenticated", accounts: signedIn ? [{ label: "ada@example.org" }] : [] }))
		.onRequest(methods.agent.authenticate, ({ params }) => {
			note("authenticate", params);
			signedIn = true;
			return {};
		})
		.onRequest(methods.agent.logout, ({ params }) => {
			note("logout", params);
			signedIn = false;
			return {};
		})
		.onRequest(methods.agent.session.new, async ({ params, client }) => {
			note("session/new", params);
			if (!signedIn) throw RequestError.authRequired();
			const sessionId = `${opts.ids ?? "s"}${++sessions}`;
			// Ahead of the response, as real agents do.
			await client.notify(methods.client.session.update, {
				sessionId,
				update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan", description: "Make a plan", input: { hint: "goal" } }] },
			});
			return { sessionId, configOptions: config() };
		})
		.onRequest(methods.agent.session.load, async ({ params, client }) => {
			note("session/load", params);
			const { sessionId } = params;
			await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier question" } } });
			await text(client, sessionId, "earlier answer");
			return { configOptions: config() };
		})
		.onRequest(methods.agent.session.resume, ({ params }) => {
			note("session/resume", params);
			return {};
		})
		.onRequest(methods.agent.session.list, ({ params }) =>
			params.cursor
				? { sessions: [{ sessionId: "s1", cwd: "/work", title: "Mine", updatedAt: "2026-12-01T00:00:00Z" }] }
				: { sessions: [{ sessionId: "someone-elses", cwd: "/work", title: "Not mine" }], nextCursor: "2" }
		)
		.onRequest(methods.agent.session.delete, ({ params }) => {
			note("session/delete", params);
			return {};
		})
		.onRequest(methods.agent.session.close, ({ params }) => {
			note("session/close", params);
			return {};
		})
		.onRequest(methods.agent.session.setTitle, ({ params }) => {
			note("session/set_title", params);
			return { title: params.title };
		})
		.onRequest(methods.agent.session.setMode, ({ params }) => {
			note("session/set_mode", params);
			return {};
		})
		.onRequest(methods.agent.session.setConfigOption, ({ params }) => {
			note("session/set_config_option", params);
			if (params.configId === "effort") values.effort = String(params.value);
			else values.fast = params.value === true;
			return { configOptions: config() };
		})
		.onNotification(methods.agent.session.cancel, ({ params }) => {
			note("session/cancel", params);
			stops.get(params.sessionId)?.();
		})
		.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
			note("session/prompt", params);
			const { sessionId } = params;
			const first = params.prompt[0];
			const asked = first?.type === "text" ? first.text : "";
			if (asked === "permission") {
				await client.notify(methods.client.session.update, {
					sessionId,
					update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Remove build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } },
				});
				const { outcome } = await client.request(methods.client.session.requestPermission, {
					sessionId,
					toolCall: { toolCallId: "t1" },
					options: [
						{ optionId: "yes", name: "Allow once", kind: "allow_once" },
						{ optionId: "no", name: "Reject", kind: "reject_once" },
					],
				});
				note("permission-outcome", outcome);
				if (outcome.outcome === "cancelled") return { stopReason: "cancelled" };
				await client.notify(methods.client.session.update, {
					sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: outcome.optionId === "yes" ? "completed" : "failed" },
				});
				return { stopReason: "end_turn" };
			}
			if (asked === "form" || asked === "link") {
				const answer = await client.request(
					methods.client.elicitation.create,
					asked === "form"
						? {
								sessionId,
								mode: "form",
								message: "How careful?",
								requestedSchema: { type: "object", properties: { level: { type: "string", enum: ["low", "high"] } }, required: ["level"] },
							}
						: { sessionId, mode: "url", message: "Sign in", url: "https://example.org/connect", elicitationId: "e1" }
				);
				note("input-answer", answer);
				if (asked === "link") await client.notify(methods.client.elicitation.complete, { elicitationId: "e1" });
				return { stopReason: "end_turn" };
			}
			if (asked === "wait") {
				await new Promise<void>((resolve) => stops.set(sessionId, resolve));
				return { stopReason: "cancelled" };
			}
			if (asked === "plan") {
				await client.notify(methods.client.session.update, {
					sessionId,
					update: {
						sessionUpdate: "plan",
						entries: [
							{ content: "Read the notes", priority: "high", status: "completed" },
							{ content: "Write the summary", priority: "high", status: "in_progress" },
						],
					},
				});
				return { stopReason: "end_turn" };
			}
			if (asked === "fail") throw RequestError.internalError(undefined, "model is down");
			await text(client, sessionId, "Hel", "m1");
			await text(client, sessionId, "lo", "m1");
			await text(client, sessionId, "Second message", "m2");
			await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.5, currency: "USD" } } });
			return { stopReason: "end_turn" };
		});
	return { app, seen, of: (method: string) => seen.filter((s) => s.method === method).map((s) => s.params) };
}

export function startTestAgent(stream: Stream, opts: Parameters<typeof testAgent>[0] = {}) {
	const { app, ...rest } = testAgent(opts);
	return { ...rest, connection: app.connect(stream) };
}
