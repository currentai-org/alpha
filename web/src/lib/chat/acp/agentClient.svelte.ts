// The page's side of one agent: it listens to the agent's event stream, applies each event with the same
// reducer the server uses, and posts what the person does.
import { base } from '$lib/chat/paths';
import { applyEvent } from './view';
import type { AgentAttachment, AgentInfo, AgentSessionSummary, AgentSessionView, AgentStreamMessage, InputAnswer, InputAsk } from './types';

export class AgentRequestError extends Error {
	constructor(
		message: string,
		readonly code?: string
	) {
		super(message);
	}
}

export class AgentClient {
	status = $state<'connecting' | 'connected' | 'closed'>('connecting');
	reason = $state('');
	info = $state.raw<AgentInfo | null>(null);
	views = $state.raw<Record<string, AgentSessionView>>({});
	inputs = $state.raw<InputAsk[]>([]);
	sessions = $state.raw<AgentSessionSummary[]>([]);
	private source: EventSource | null = null;
	private readonly path: string;

	constructor(readonly agent: string) {
		this.path = `${base}/api/agents/${encodeURIComponent(agent)}`;
	}

	connect(): void {
		this.disconnect();
		this.status = 'connecting';
		const source = new EventSource(`${this.path}/events`);
		this.source = source;
		source.onmessage = (e: MessageEvent<string>) => this.receive(JSON.parse(e.data) as AgentStreamMessage);
		source.onerror = () => {
			// The browser retries a dropped stream by itself; it gives up only on a refusal.
			if (source.readyState === EventSource.CLOSED && this.source === source) this.status = 'closed';
			else if (this.source === source) this.status = 'connecting';
		};
	}

	disconnect(): void {
		this.source?.close();
		this.source = null;
	}

	private receive(message: AgentStreamMessage): void {
		switch (message.type) {
			case 'hello':
				this.info = message.info;
				this.views = Object.fromEntries(message.sessions.map((v) => [v.id, v]));
				this.inputs = message.inputs;
				this.status = 'connected';
				void this.refresh().catch(() => {});
				return;
			case 'info':
				this.info = message.info;
				return;
			case 'session':
				this.views = { ...this.views, [message.view.id]: message.view };
				return;
			case 'event': {
				const view = this.views[message.sessionId];
				if (view) this.views = { ...this.views, [message.sessionId]: applyEvent(view, message.event) };
				return;
			}
			case 'input':
				this.inputs = [...this.inputs, message.ask];
				return;
			case 'inputDone':
				this.inputs = this.inputs.filter((i) => i.id !== message.id);
				return;
			case 'closed':
				// Left closed for the person to reopen: reconnecting by itself would restart a failing agent forever.
				this.disconnect();
				this.reason = message.reason;
				this.status = 'closed';
		}
	}

	private async post<T>(body: Record<string, unknown>): Promise<T> {
		const res = await fetch(this.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
		const answer = (await res.json().catch(() => ({}))) as T & { message?: string; code?: string };
		if (!res.ok) throw new AgentRequestError(answer.message ?? '', answer.code);
		return answer;
	}

	async refresh(): Promise<void> {
		this.sessions = (await this.post<{ sessions: AgentSessionSummary[] }>({ op: 'sessions' })).sessions;
	}
	async create(share: string[]): Promise<string> {
		return (await this.post<{ sessionId: string }>({ op: 'new', share })).sessionId;
	}
	open(sessionId: string) {
		return this.post({ op: 'open', sessionId });
	}
	prompt(sessionId: string, text: string, attachments: AgentAttachment[]) {
		return this.post({ op: 'prompt', sessionId, text, attachments });
	}
	cancel(sessionId: string) {
		return this.post({ op: 'cancel', sessionId });
	}
	permit(sessionId: string, id: string, optionId: string) {
		return this.post({ op: 'permission', sessionId, id, optionId });
	}
	answer(sessionId: string | null, id: string, answer: InputAnswer) {
		return this.post({ op: 'input', sessionId, id, answer });
	}
	setOption(sessionId: string, id: string, value: string | boolean) {
		return this.post({ op: 'option', sessionId, id, value });
	}
	rename(sessionId: string, title: string) {
		return this.post({ op: 'rename', sessionId, title });
	}
	remove(sessionId: string) {
		return this.post<{ agentDeleted: boolean }>({ op: 'delete', sessionId });
	}
	authenticate(methodId: string) {
		return this.post({ op: 'authenticate', methodId });
	}
	signOut() {
		return this.post({ op: 'signOut' });
	}
}
