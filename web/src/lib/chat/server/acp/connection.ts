// One live connection to one agent for one person, speaking Agent Client Protocol v1 through the
// official SDK. It is given a message stream and knows nothing about processes or sockets.
//
// It advertises only what works here. File access and terminals are left out on purpose: the server Alpha
// runs on is not the person's workspace, an agent has its own tools for both, and v2 removes them.
import {
	client,
	methods,
	PROTOCOL_VERSION,
	RequestError,
	type AgentCapabilities,
	type AuthStatusResponse,
	type ClientCapabilities,
	type ClientConnection,
	type ContentBlock,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type McpServer,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type Stream,
} from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import { logger } from "$lib/chat/server/logger";
import { normalizeElicitationRequest, validateElicitationContent } from "$lib/chat/server/mcp/elicitationSchema";
import { applyEvent, cut, emptyView } from "$lib/chat/acp/view";
import type { AgentPart, AgentSessionEvent, AgentSessionView, AgentStreamMessage, InputAnswer, InputAsk, ReportedInfo } from "$lib/chat/acp/types";
import { eventFrom, infoFrom, MODE_OPTION, optionsFrom, settingsFrom, toolFrom } from "./fromV1";

export const CLIENT_CAPABILITIES: ClientCapabilities = {
	session: { configOptions: { boolean: {} }, notices: {} },
	elicitation: { form: {}, url: {} },
	plan: {},
};

/** Sessions one connection keeps open at once. The oldest idle one is put away past this. */
const MAX_LIVE_SESSIONS = 8;
const HANDSHAKE_MS = 30_000;
const SETUP_MS = 60_000;
/** After Stop, how long the agent has to end the turn before the request itself is cancelled. */
const STOP_GRACE_MS = 10_000;
const MAX_LIST_PAGES = 10;

export type AgentErrorCode = "auth_required" | "busy" | "unknown_session" | "unsupported" | "bad_answer" | "closed" | "failed";

/** A failure with words a person can read. */
export class AgentError extends Error {
	constructor(
		readonly code: AgentErrorCode,
		message: string
	) {
		super(message);
		this.name = "AgentError";
	}
}

/** The agent's own error, as an AgentError. Its text is the agent's, so it is bounded and quoted as such. */
function agentError(e: unknown): AgentError {
	if (e instanceof AgentError) return e;
	if (e instanceof RequestError && e.code === -32000) return new AgentError("auth_required", "The agent is not signed in. An admin needs to sign it in first.");
	const said = e instanceof Error ? cut(e.message, 500) : "";
	return new AgentError("failed", said ? `The agent reported a problem: ${said}` : "The agent reported a problem.");
}

/** What a connection tells its listeners. It holds all the agent said, so it goes to a person only through `messageFor`. */
export type LinkMessage = AgentStreamMessage<ReportedInfo>;

type Pending = { sessionId: string | null; settle: (answer: unknown) => void; ask: "permission" | InputAsk; choices?: Set<string> };

export class AgentLink {
	info: ReportedInfo;
	/** When someone last watched or used this connection, for the idle sweep. */
	lastUsed = Date.now();
	private caps: AgentCapabilities = {};
	private readonly conn: ClientConnection;
	private readonly views = new Map<string, AgentSessionView>();
	private readonly opening = new Map<string, Promise<void>>();
	/** session/new requests in flight. Their first updates can outrun the response that names the session. */
	private creating = 0;
	/** Sessions replaying their history, the only time an agent's copy of the person's words is shown. */
	private readonly replaying = new Set<string>();
	private readonly stops = new Map<string, AbortController>();
	private readonly pending = new Map<string, Pending>();
	/** Links the person agreed to open, by the agent's id, until the agent says they finished. */
	private readonly openedLinks = new Map<string, string | null>();
	private readonly listeners = new Set<(m: LinkMessage) => void>();

	private constructor(
		stream: Stream,
		readonly cwd: string
	) {
		this.info = infoFrom({ protocolVersion: PROTOCOL_VERSION });
		this.conn = client({ name: "alpha" })
			.onNotification(methods.client.session.update, ({ params }) => {
				const event = eventFrom(params.update);
				if (!event) return;
				// Alpha already shows what the person sent; an agent that repeats it live would show it twice.
				if (event.type === "chunk" && event.role === "user" && !this.replaying.has(params.sessionId)) return;
				this.emit(params.sessionId, event);
			})
			.onRequest(methods.client.session.requestPermission, ({ params, signal }) => this.askPermission(params, signal))
			.onRequest(methods.client.elicitation.create, ({ params, signal }) => this.askInput(params, signal))
			.onNotification(methods.client.elicitation.complete, ({ params }) => {
				const sessionId = this.openedLinks.get(params.elicitationId);
				if (!this.openedLinks.delete(params.elicitationId) || !sessionId) return;
				this.emit(sessionId, { type: "notice", severity: "info", title: "The agent says the step in your browser is finished." });
			})
			.onNotification(methods.client.auth.statusUpdate, ({ params }) => {
				this.setAuth(params);
				this.send({ type: "info", info: this.info });
			})
			.connect(stream);
		void this.conn.closed.then(() => {
			for (const p of this.pending.values()) p.settle(null);
			this.send({ type: "closed", reason: "The agent disconnected." });
		});
	}

	static async open(stream: Stream, cwd: string, clientVersion: string): Promise<AgentLink> {
		const link = new AgentLink(stream, cwd);
		try {
			const init = await link.call(
				() =>
					link.conn.agent.request(methods.agent.initialize, {
						protocolVersion: PROTOCOL_VERSION,
						clientCapabilities: CLIENT_CAPABILITIES,
						clientInfo: { name: "alpha", title: "Alpha", version: clientVersion },
					}),
				HANDSHAKE_MS
			);
			if (init.protocolVersion !== PROTOCOL_VERSION) {
				throw new AgentError("unsupported", `This agent speaks version ${init.protocolVersion} of the protocol, and Alpha speaks version ${PROTOCOL_VERSION}.`);
			}
			link.caps = init.agentCapabilities ?? {};
			link.info = infoFrom(init);
			if (link.caps.auth?.status) {
				// Only a hint for the page. An agent that fails here can still answer session/new.
				await link.call(() => link.conn.agent.request(methods.agent.auth.status, {}), HANDSHAKE_MS).then(
					(s) => link.setAuth(s),
					(e) => logger.warn({ leg: "acp", err: agentError(e).message }, "[acp] auth/status failed")
				);
			}
			return link;
		} catch (e) {
			link.close();
			throw agentError(e);
		}
	}

	get closed(): Promise<void> {
		return this.conn.closed;
	}
	get isClosed(): boolean {
		return this.conn.signal.aborted;
	}
	get watched(): boolean {
		return this.listeners.size > 0;
	}
	get running(): boolean {
		return [...this.views.values()].some((v) => v.running);
	}

	close(): void {
		this.conn.close();
	}

	view(sessionId: string): AgentSessionView | undefined {
		return this.views.get(sessionId);
	}

	/** Hears everything from now on, after one `hello` with all that is open. */
	subscribe(listener: (m: LinkMessage) => void): () => void {
		const inputs = [...this.pending.values()].flatMap((p) => (p.sessionId === null && p.ask !== "permission" ? [p.ask] : []));
		listener({ type: "hello", info: this.info, sessions: [...this.views.values()], inputs });
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
			this.lastUsed = Date.now();
		};
	}

	async authenticate(methodId: string): Promise<void> {
		if (!this.info.authMethods.some((m) => m.id === methodId)) throw new AgentError("unsupported", "The agent does not offer that way to sign in.");
		// No deadline: signing in can mean a trip to a browser.
		await this.call(() => this.conn.agent.request(methods.agent.authenticate, { methodId }));
		await this.refreshAuth(true);
	}

	async signOut(): Promise<void> {
		if (!this.caps.auth?.logout) throw new AgentError("unsupported", "The agent has no sign-out.");
		await this.call(() => this.conn.agent.request(methods.agent.logout, {}), SETUP_MS);
		await this.refreshAuth(false);
	}

	async newSession(mcpServers: McpServer[]): Promise<string> {
		await this.makeRoom();
		this.creating++;
		try {
			const res = await this.call(() => this.conn.agent.request(methods.agent.session.new, { cwd: this.cwd, mcpServers }), SETUP_MS);
			this.track(res.sessionId, settingsFrom(res));
			return res.sessionId;
		} finally {
			this.creating--;
		}
	}

	/** Brings back a session from an earlier connection, with its messages when the agent can replay them. */
	async openSession(sessionId: string, mcpServers: McpServer[]): Promise<void> {
		if (this.views.has(sessionId) && !this.opening.has(sessionId)) return;
		let job = this.opening.get(sessionId);
		if (!job) {
			job = this.restore(sessionId, mcpServers).finally(() => this.opening.delete(sessionId));
			this.opening.set(sessionId, job);
		}
		await job;
	}

	private async restore(sessionId: string, mcpServers: McpServer[]): Promise<void> {
		const params = { sessionId, cwd: this.cwd, mcpServers };
		const canResume = Boolean(this.caps.sessionCapabilities?.resume);
		if (!this.caps.loadSession && !canResume) throw new AgentError("unsupported", "This agent cannot reopen an earlier session.");
		await this.makeRoom();
		this.views.set(sessionId, emptyView(sessionId));
		try {
			if (this.caps.loadSession) {
				this.replaying.add(sessionId);
				const res = await this.call(() => this.conn.agent.request(methods.agent.session.load, params), SETUP_MS);
				this.track(sessionId, settingsFrom(res ?? {}));
			} else {
				const res = await this.call(() => this.conn.agent.request(methods.agent.session.resume, params), SETUP_MS);
				this.emit(sessionId, { type: "notice", severity: "info", title: "The agent remembers this session but cannot show its earlier messages here." });
				this.track(sessionId, settingsFrom(res ?? {}));
			}
		} catch (e) {
			this.views.delete(sessionId);
			throw e;
		} finally {
			this.replaying.delete(sessionId);
		}
	}

	/** Starts a turn and returns once it is under way. What follows arrives as events. */
	prompt(sessionId: string, blocks: ContentBlock[], shown: AgentPart[]): void {
		const view = this.need(sessionId);
		if (view.running) throw new AgentError("busy", "The agent is still working on your last message.");
		const messageId = `alpha-${randomUUID()}`;
		for (const part of shown) this.emit(sessionId, { type: "chunk", role: "user", messageId, part });
		this.emit(sessionId, { type: "turn" });
		const stop = new AbortController();
		this.stops.set(sessionId, stop);
		const finish = (reason: string) => {
			this.stops.delete(sessionId);
			this.settleSession(sessionId);
			this.emit(sessionId, { type: "stop", reason });
		};
		this.call(() =>
			this.conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: blocks }, { cancellationSignal: stop.signal, stopWaitingOnCancel: true })
		).then(
			(res) => finish(res.stopReason),
			(e) => {
				if (stop.signal.aborted) return finish("cancelled");
				this.emit(sessionId, { type: "notice", severity: "error", title: agentError(e).message });
				finish("error");
			}
		);
	}

	/** Stops the turn. Every question still open in it is answered "cancelled", as the protocol requires. */
	async cancel(sessionId: string): Promise<void> {
		const view = this.need(sessionId);
		if (!view.running) return;
		this.emit(sessionId, { type: "stopping" });
		const stop = this.stops.get(sessionId);
		await this.conn.agent.notify(methods.agent.session.cancel, { sessionId });
		this.settleSession(sessionId);
		setTimeout(() => stop?.abort(), STOP_GRACE_MS).unref();
	}

	answerPermission(sessionId: string, id: string, optionId: string): void {
		const p = this.pending.get(id);
		if (!p || p.ask !== "permission" || p.sessionId !== sessionId) throw new AgentError("bad_answer", "That question is no longer open.");
		if (!p.choices?.has(optionId)) throw new AgentError("bad_answer", "The agent did not offer that answer.");
		p.settle(optionId);
	}

	answerInput(sessionId: string | null, id: string, answer: InputAnswer): void {
		const p = this.pending.get(id);
		if (!p || p.ask === "permission" || p.sessionId !== sessionId) throw new AgentError("bad_answer", "That question is no longer open.");
		if (answer.action === "accept" && p.ask.mode === "form") {
			const checked = validateElicitationContent(p.ask.fields, answer.content ?? {});
			if (!checked.ok) throw new AgentError("bad_answer", checked.error);
			return p.settle({ action: "accept", content: checked.content });
		}
		p.settle({ action: answer.action });
	}

	async setOption(sessionId: string, id: string, value: string | boolean): Promise<void> {
		const option = this.need(sessionId).options.find((o) => o.id === id);
		const offered = option && (option.kind === "boolean" ? typeof value === "boolean" : option.choices.some((c) => c.value === value));
		if (!offered) throw new AgentError("bad_answer", "The agent does not offer that setting.");
		if (id === MODE_OPTION) {
			await this.call(() => this.conn.agent.request(methods.agent.session.setMode, { sessionId, modeId: String(value) }), SETUP_MS);
			return this.emit(sessionId, { type: "optionValue", id, value: String(value) });
		}
		const res = await this.call(
			() =>
				this.conn.agent.request(
					methods.agent.session.setConfigOption,
					typeof value === "boolean" ? { sessionId, configId: id, type: "boolean", value } : { sessionId, configId: id, value }
				),
			SETUP_MS
		);
		// One choice can change the others, so the agent answers with the whole set.
		this.emit(sessionId, { type: "options", options: optionsFrom(res.configOptions) });
	}

	/** Titles by session id from the agent's own list, for the ids asked about. Null when it keeps no list. */
	async listed(ids: Set<string>): Promise<Map<string, { title: string | null; updatedAt: string | null }> | null> {
		if (!this.caps.sessionCapabilities?.list) return null;
		const found = new Map<string, { title: string | null; updatedAt: string | null }>();
		let cursor: string | null | undefined;
		for (let page = 0; page < MAX_LIST_PAGES && found.size < ids.size; page++) {
			const res = await this.call(() => this.conn.agent.request(methods.agent.session.list, { cwd: this.cwd, ...(cursor ? { cursor } : {}) }), SETUP_MS);
			// An agent may serve many people. Only sessions this person started here are ever looked at.
			for (const s of res.sessions) if (ids.has(s.sessionId)) found.set(s.sessionId, { title: s.title ?? null, updatedAt: s.updatedAt ?? null });
			cursor = res.nextCursor;
			if (!cursor) break;
		}
		return found;
	}

	async rename(sessionId: string, title: string): Promise<void> {
		if (!this.caps.sessionCapabilities?.title) throw new AgentError("unsupported", "This agent names its own sessions.");
		await this.call(() => this.conn.agent.request(methods.agent.session.setTitle, { sessionId, title }), SETUP_MS);
		if (this.views.has(sessionId)) this.emit(sessionId, { type: "title", title });
	}

	/** Ends the session here and, where the agent can, deletes the agent's copy. Says whether it did. */
	async remove(sessionId: string): Promise<boolean> {
		if (this.views.get(sessionId)?.running) await this.cancel(sessionId);
		const canDelete = Boolean(this.caps.sessionCapabilities?.delete);
		if (canDelete) await this.call(() => this.conn.agent.request(methods.agent.session.delete, { sessionId }), SETUP_MS);
		else if (this.views.has(sessionId)) await this.putAway(sessionId);
		this.settleSession(sessionId);
		this.views.delete(sessionId);
		return canDelete;
	}

	// ── inside ────────────────────────────────────────────────────────────────────────────────────

	private need(sessionId: string): AgentSessionView {
		const view = this.views.get(sessionId);
		if (!view || this.opening.has(sessionId)) throw new AgentError("unknown_session", "That session is not open.");
		return view;
	}

	private send(message: LinkMessage): void {
		for (const listener of this.listeners) listener(message);
	}

	private emit(sessionId: string, event: AgentSessionEvent): void {
		// An unknown session is one just being created, or one already put away, whose late updates are dropped.
		if (!this.views.has(sessionId) && !this.creating) return;
		this.views.set(sessionId, applyEvent(this.views.get(sessionId) ?? emptyView(sessionId), event));
		this.send({ type: "event", sessionId, event });
	}

	private track(sessionId: string, options: AgentSessionView["options"]): void {
		const view = this.views.get(sessionId) ?? emptyView(sessionId);
		const next = options.length ? { ...view, options } : view;
		this.views.set(sessionId, next);
		this.send({ type: "session", view: next });
	}

	private async makeRoom(): Promise<void> {
		if (this.views.size < MAX_LIVE_SESSIONS) return;
		// Map order is opening order, so the first idle one is the oldest.
		const idle = [...this.views.values()].find((v) => !v.running && !this.opening.has(v.id));
		if (!idle) throw new AgentError("busy", `You have ${MAX_LIVE_SESSIONS} sessions working with this agent. Wait for one to finish.`);
		await this.putAway(idle.id);
		this.views.delete(idle.id);
	}

	/** Lets the agent free what a session holds. Failing to is the agent's loss, not the person's. */
	private async putAway(sessionId: string): Promise<void> {
		if (!this.caps.sessionCapabilities?.close) return;
		await this.call(() => this.conn.agent.request(methods.agent.session.close, { sessionId }), SETUP_MS).catch((e) =>
			logger.warn({ leg: "acp", err: agentError(e).message }, "[acp] session/close failed")
		);
	}

	private settleSession(sessionId: string): void {
		for (const p of [...this.pending.values()]) if (p.sessionId === sessionId) p.settle(null);
	}

	private setAuth(status: AuthStatusResponse): void {
		this.info = {
			...this.info,
			signedIn: status.state === "unauthenticated" ? false : status.state === "authenticated" ? true : null,
			accounts: (status.accounts ?? []).map((a) => cut(a.email || a.label, 200)),
		};
	}

	private async refreshAuth(expected: boolean): Promise<void> {
		if (this.caps.auth?.status) this.setAuth(await this.call(() => this.conn.agent.request(methods.agent.auth.status, {}), HANDSHAKE_MS));
		else this.info = { ...this.info, signedIn: expected };
		this.send({ type: "info", info: this.info });
	}

	/** Runs one request with words for each way it can fail, and a deadline when given one. */
	private async call<T>(run: () => Promise<T>, ms?: number): Promise<T> {
		if (this.isClosed) throw new AgentError("closed", "The agent is not connected.");
		this.lastUsed = Date.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const gone = this.conn.closed.then(() => {
			throw new AgentError("closed", "The agent disconnected.");
		});
		const late = new Promise<never>((_, reject) => {
			if (ms) timer = setTimeout(() => reject(new AgentError("failed", "The agent did not answer in time.")), ms);
		});
		try {
			return await Promise.race([run(), gone, late]);
		} catch (e) {
			throw agentError(e);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Opens a question and waits for the person. Settles null when the turn, the request or the connection ends first. */
	private wait(entry: Omit<Pending, "settle">, id: string, signal: AbortSignal, announce: () => void): Promise<unknown> {
		return new Promise((resolve) => {
			const onAbort = () => settle(null);
			const settle = (answer: unknown) => {
				if (!this.pending.delete(id)) return;
				signal.removeEventListener("abort", onAbort);
				const done = entry.ask === "permission" ? "permissionDone" : "inputDone";
				if (entry.sessionId === null) this.send({ type: "inputDone", id });
				else this.emit(entry.sessionId, { type: done, id });
				resolve(answer);
			};
			this.pending.set(id, { ...entry, settle });
			signal.addEventListener("abort", onAbort, { once: true });
			announce();
			if (signal.aborted) settle(null);
		});
	}

	private async askPermission(
		params: RequestPermissionRequest,
		signal: AbortSignal
	): Promise<RequestPermissionResponse> {
		const { sessionId, toolCall, options } = params;
		const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
		const view = this.views.get(sessionId);
		// Nobody can be asked about a session that is not open or a turn that is being stopped.
		if (!view || view.stopping || !options.length) return cancelled;
		this.emit(sessionId, { type: "tool", tool: toolFrom(toolCall) });
		const id = randomUUID();
		const ask = { id, toolId: toolCall.toolCallId, options: options.map((o) => ({ id: o.optionId, name: cut(o.name, 200), kind: o.kind })) };
		const chosen = await this.wait({ sessionId, ask: "permission", choices: new Set(ask.options.map((o) => o.id)) }, id, signal, () =>
			this.emit(sessionId, { type: "permission", ask })
		);
		return typeof chosen === "string" ? { outcome: { outcome: "selected", optionId: chosen } } : cancelled;
	}

	private async askInput(params: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse> {
		const sessionId = "sessionId" in params && typeof params.sessionId === "string" ? params.sessionId : null;
		const view = sessionId === null ? null : this.views.get(sessionId);
		if (view === undefined || view?.stopping) return { action: "cancel" };
		const normalized = normalizeElicitationRequest(params);
		if (!normalized.ok) {
			logger.warn({ leg: "acp", reason: normalized.reason }, "[acp] agent asked for input this page cannot show");
			if (sessionId) this.emit(sessionId, { type: "notice", severity: "warning", title: "The agent asked a question this page cannot show, so it was told you cancelled." });
			return { action: "cancel" };
		}
		const id = randomUUID();
		const { message, mode, fields, url } = normalized.payload;
		const ask: InputAsk = mode === "url" ? { id, mode, message, url: url ?? "" } : { id, mode: "form", message, fields: fields ?? [] };
		const answer = (await this.wait({ sessionId, ask }, id, signal, () => {
			if (sessionId === null) this.send({ type: "input", ask });
			else this.emit(sessionId, { type: "input", ask });
		})) as CreateElicitationResponse | null;
		if (answer?.action === "accept" && "elicitationId" in params && typeof params.elicitationId === "string") {
			this.openedLinks.set(params.elicitationId, sessionId);
		}
		return answer ?? { action: "cancel" };
	}
}
