import AgentConfirmPrompt from './AgentConfirmPrompt.svelte';
import { render } from 'vitest-browser-svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

// after Allow, the resolved card fell back to the agent's raw call title, which arrives
// HTML-escaped ("Approve terminal: rm &amp;&amp; ls"), while the open card led with the plain sentence.
const card = {
	conversationId: 'c1',
	taskId: 't1',
	confirmId: 'k1',
	kind: 'execute',
	title: 'Approve terminal: rm &amp;&amp; ls',
	summary: 'rm notes.txt && ls',
	plain: 'This deletes the file notes.txt, so I need your confirmation',
};

describe('a resolved agent approval card', () => {
	it('reads its plain sentence, not the raw call title, once allowed', async () => {
		const { container } = await render(AgentConfirmPrompt, { ...card, decision: 'allow' });
		expect(container.textContent).toContain(
			'This deletes the file notes.txt, so I need your confirmation — Allowed.'
		);
		expect(container.textContent).not.toContain('Approve terminal');
	});

	it('falls back to the call title when the frame carries no plain sentence', async () => {
		const { container } = await render(AgentConfirmPrompt, {
			...card,
			plain: undefined,
			title: 'run set_setting on stub',
			decision: 'allow',
		});
		expect(container.textContent).toContain('run set_setting on stub — Allowed.');
	});
});

// A card for a tool the person's Settings → Connectors choice governs offers "Always allow": one yes that also
// sets the tool to allow, after which the card says the choice holds and where to change it.
describe("an MCP tool's card", () => {
	const mcp = { ...card, kind: 'mcp', plain: undefined, title: 'run run_code on sandbox', channel: 'mcp' as const };
	afterEach(() => vi.unstubAllGlobals());

	it('offers always allow, sends it as a yes, and says where to undo it', async () => {
		const sent: unknown[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) => {
				sent.push(JSON.parse(String(init.body)));
				return new Response(JSON.stringify({ ok: true, resume: true, always: true }), { status: 200 });
			})
		);
		const screen = await render(AgentConfirmPrompt, { ...mcp, alwaysAllow: true });
		await screen.getByRole('button', { name: 'Always allow', exact: true }).click();
		expect(sent).toEqual([{ elicitationId: 'k1', action: 'accept', always: true }]);
		await expect.element(screen.getByText(/now runs without asking, here and in later chats/)).toBeVisible();
		await expect
			.element(screen.getByRole('link', { name: 'Settings → Connectors' }))
			.toHaveAttribute('href', expect.stringMatching(/\/settings\/connectors$/));
	});

	it('says the choice was not kept when the server could not save it', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, always: false }), { status: 200 })));
		const screen = await render(AgentConfirmPrompt, { ...mcp, alwaysAllow: true });
		await screen.getByRole('button', { name: 'Always allow', exact: true }).click();
		await expect.element(screen.getByText(/Allowed this once/)).toBeVisible();
	});

	it("offers no always allow on a card whose tool asks every time (a long task's own card)", async () => {
		const screen = await render(AgentConfirmPrompt, { ...mcp, title: 'run it in the background' });
		await expect.element(screen.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
		expect(screen.container.textContent).not.toContain('Always allow');
	});
});
