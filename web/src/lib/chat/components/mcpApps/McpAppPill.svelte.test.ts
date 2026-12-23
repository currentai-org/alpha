import { cleanup, render } from 'vitest-browser-svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
import McpAppPill from './McpAppPill.svelte';

const pill: McpAppPillInfo = {
	fnName: 'maps__show_map',
	server: 'maps',
	tool: 'show_map',
	title: 'Map',
	needsInput: false,
	asks: true,
	policy: 'ask',
	builtIn: false
};
const CONFIRM_ID = 'a'.repeat(24);
const usage = {} as never;

/** Records what the pill sends, and answers each open with the next of `opens`. */
function server(...opens: { status: number; body: unknown }[]) {
	const sent: { url: string; body: Record<string, unknown> }[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit) => {
			sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
			const next = String(url).endsWith('/mcp-apps/open') ? opens.shift() : { status: 200, body: { ok: true } };
			return new Response(JSON.stringify(next?.body ?? {}), { status: next?.status ?? 500 });
		})
	);
	return { sent, opens: () => sent.filter((s) => s.url.endsWith('/mcp-apps/open')) };
}
const card = {
	status: 'confirm',
	confirmId: CONFIRM_ID,
	title: 'run show_map on maps',
	summary: '{}',
	deadlineAt: Date.now() + 60_000
};

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("an app's pill", () => {
	it('calls nothing until the person opens it', async () => {
		const calls = server();
		const screen = await render(McpAppPill, { pill, usage });
		await expect.element(screen.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-expanded', 'false');
		expect(calls.sent).toEqual([]);
	});

	it('opens and closes from the keyboard, and gives the pill its focus back', async () => {
		const calls = server({ status: 403, body: { reason: 'not_allowed' } });
		const screen = await render(McpAppPill, { pill, usage });
		const button = screen.getByRole('button', { name: 'Map', exact: true });
		(button.element() as HTMLElement).focus();
		await userEvent.keyboard('{Enter}');
		await expect.element(screen.getByRole('alert')).toBeVisible();
		await userEvent.keyboard('{Escape}');
		await expect.element(screen.getByRole('alert')).not.toBeInTheDocument();
		await expect.element(button).toHaveFocus();
		expect(calls.opens()).toHaveLength(1);
	});

	it('asks before a tool that may change something, and runs it only with the yes it was given', async () => {
		const calls = server({ status: 200, body: card }, { status: 502, body: {} });
		const screen = await render(McpAppPill, { pill, usage, conversationId: 'c1' });
		await screen.getByRole('button', { name: 'Map', exact: true }).click();
		const allow = screen.getByRole('button', { name: 'Allow', exact: true });
		await expect.element(allow).toBeVisible();
		expect(calls.opens().map((c) => c.body.confirmId)).toEqual([undefined]);
		await allow.click();
		await expect.element(screen.getByRole('alert')).toBeVisible();
		expect(calls.opens().map((c) => c.body.confirmId)).toEqual([undefined, CONFIRM_ID]);
	});

	it('closes on a no, without asking the server to run the tool', async () => {
		const calls = server({ status: 200, body: card });
		const screen = await render(McpAppPill, { pill, usage, conversationId: 'c1' });
		const button = screen.getByRole('button', { name: 'Map', exact: true });
		await button.click();
		await screen.getByRole('button', { name: /deny|don.t allow/i }).click();
		await expect.element(button).toHaveAttribute('aria-expanded', 'false');
		expect(calls.opens()).toHaveLength(1);
	});
});
