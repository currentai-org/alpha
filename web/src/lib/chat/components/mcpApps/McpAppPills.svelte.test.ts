import './test.css';
import { cleanup, render } from 'vitest-browser-svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
import type { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
import { footprintShort } from '$lib/chat/utils/footprintShort';

vi.mock('$app/state', () => ({
	page: { route: { id: '/chat/conversation/[id]' }, params: { id: 'a'.repeat(24) }, data: {}, url: new URL('http://localhost/chat') },
	navigating: { to: null },
	updated: { current: false }
}));
const { default: Harness } = await import('./McpAppPills.harness.svelte');

const ICON = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
const plugin = (server: string, over: Partial<McpAppPillInfo> = {}): McpAppPillInfo => ({
	fnName: `${server}__show`,
	server,
	tool: 'show',
	title: 'Show',
	plugin: server[0].toUpperCase() + server.slice(1),
	needsInput: false,
	asks: false,
	policy: 'allow',
	takesInput: over.needsInput ?? false,
	...over
});
/** Alpha's own meter, as the server lists it: a pill like any other, with one extra. */
const meter = plugin('session-meter', { plugin: 'Session meter', title: 'Session meter', house: { live: 'session-usage' } });
const METER_FN_NAME = meter.fnName;
const maps = plugin('maps', { icon: ICON });
const EIGHT = ['maps', 'weather', 'notes', 'tasks', 'photos', 'music', 'transit', 'recipes'].map((s) => plugin(s));

const CONFIRM_ID = 'a'.repeat(24);
const card = { status: 'confirm', confirmId: CONFIRM_ID, title: 'run show on maps', summary: '{}', deadlineAt: Date.now() + 60_000 };

let sent: { what: string; body?: Record<string, unknown> }[];
let listed: McpAppPillInfo[];
/** Answers to each open, in turn. With none left the server says the app failed. */
let opens: { status: number; body: unknown }[];
beforeEach(() => {
	sent = [];
	opens = [];
	listed = [meter, maps];
	sessionStorage.clear();
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init?: RequestInit) => {
			const what = `${init?.method ?? 'GET'} ${String(url).replace(/^.*\/mcp-apps\//, '')}`;
			sent.push({ what, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
			if (what === 'GET pills') return Response.json({ pills: listed });
			if (what !== 'POST open') return Response.json({ ok: true });
			const next = opens.shift() ?? { status: 502, body: {} };
			return Response.json(next.body, { status: next.status });
		})
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const opened = () => sent.filter((s) => s.what === 'POST open').map((s) => s.body?.fnName);

async function chat(props: Omit<Parameters<typeof render<typeof Harness>>[1], 'onstore'> = {}) {
	let store!: ReturnType<typeof useSessionFootprintStore>;
	const screen = await render(Harness, { known: [meter], ...props, onstore: (s: typeof store) => (store = s) });
	await vi.waitFor(() => expect(sent.map((s) => s.what)).toContain('GET pills'));
	const pill = (fnName: string) => screen.container.querySelector<HTMLElement>(`[data-mcp-app-pill="${fnName}"]`);
	const pills = () => [...screen.container.querySelectorAll<HTMLElement>('[data-mcp-app-pill]')].map((p) => p.dataset.mcpAppPill);
	const surface = () => screen.container.querySelector<HTMLElement>('[data-mcp-app-surface]');
	const click = async (fnName: string) => {
		await vi.waitFor(() => expect(pill(fnName)).not.toBeNull());
		await userEvent.click(pill(fnName) as HTMLElement);
	};
	const box = () => (screen.getByRole('textbox').element() as HTMLElement).getBoundingClientRect();
	return { screen, store, pill, pills, surface, click, box };
}

describe('the app pills above the message box', () => {
	it('call no plugin tool by being there: they only ask which pills to show', async () => {
		const { pill } = await chat();
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		expect(sent.map((s) => s.what)).toEqual(['GET pills']);
	});

	it('take no space when there is none to show', async () => {
		listed = [plugin('maps', { needsInput: true })];
		const { screen, pills } = await chat({ known: [] });
		await new Promise((done) => setTimeout(done, 100));
		expect(pills()).toEqual([]);
		const composer = screen.getByTestId('composer').element();
		expect(composer.getBoundingClientRect().height).toBe(composer.querySelector('textarea')?.offsetHeight);
	});

	it('give an app that needs inputs its pill once this chat holds a result to show', async () => {
		listed = [plugin('maps', { needsInput: true })];
		const { screen, pills } = await chat({ known: [] });
		const app = { arguments: { q: 'x' }, result: { content: [] } };
		await screen.rerender({ messages: [{ mcpCalls: [{ server: 'maps', tool: 'show', outcome: 'ok', app }] }] as never });
		await vi.waitFor(() => expect(pills()).toEqual(['maps__show']));
	});

	it("keep the text of a pill with a live extra current, in its words as well as its figures", async () => {
		const { store, pill } = await chat();
		const shown = () => pill(METER_FN_NAME)?.textContent ?? '';
		const before = footprintShort(store);
		expect(shown()).toContain(before.energy);
		expect(shown()).toContain(before.time);
		store.recordResponse('word '.repeat(4000));
		const after = footprintShort(store).energy;
		expect(after).not.toBe(before.energy);
		await vi.waitFor(() => expect(shown()).toContain(after));
		expect(pill(METER_FN_NAME)?.getAttribute('aria-label')).toMatch(/^Session meter\. /);
		expect(pill(METER_FN_NAME)?.getAttribute('aria-label')).toContain(after);
	});

	it("give a plugin with no extras a full pill, with its own icon and name", async () => {
		const { store, pill } = await chat();
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		store.recordResponse('word '.repeat(4000));
		await vi.waitFor(() => expect(pill(METER_FN_NAME)?.textContent).toContain(footprintShort(store).energy));
		expect(pill(maps.fnName)?.textContent?.trim()).toBe('Maps');
		expect(pill(maps.fnName)?.getAttribute('aria-label')).toBe('Maps: Show');
		expect(pill(maps.fnName)?.querySelector('img')?.getAttribute('src')).toBe(ICON);
	});

	it('are there from the first paint when known with the page, and stay when the rest cannot be listed', async () => {
		vi.mocked(fetch).mockImplementation(async (url) => {
			sent.push({ what: `GET ${String(url).replace(/^.*\/mcp-apps\//, '')}` });
			return new Response(null, { status: 503 });
		});
		const { pills } = await chat({ known: [meter, plugin('notes')] });
		expect(pills()).toEqual([METER_FN_NAME, 'notes__show']);
	});

	it("tell apart two plugins that call themselves the same thing by the names they were connected under", async () => {
		listed = [plugin('maps', { plugin: 'Session meter' }), meter];
		const { pill } = await chat();
		await vi.waitFor(() => expect(pill('maps__show')?.textContent?.trim()).toBe('maps'));
	});

	it('tell two apps of one plugin apart by their titles', async () => {
		listed = [plugin('maps', { title: 'Nearby' }), plugin('maps', { fnName: 'maps__route', tool: 'route', title: 'Route' })];
		const { pill } = await chat();
		await vi.waitFor(() => expect(pill('maps__route')?.textContent?.trim()).toBe('Maps: Route'));
		expect(pill('maps__show')?.textContent?.trim()).toBe('Maps: Nearby');
	});

	it('load no picture from an address, whatever a listing says', async () => {
		listed = [plugin('maps', { icon: 'https://tracker.example/i.png' })];
		const { pill } = await chat();
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		expect(pill(maps.fnName)?.querySelector('img')).toBeNull();
	});
});

describe('opening an app from its pill', () => {
	it('opens and closes from the keyboard, says which it is, and gives the pill its focus back', async () => {
		const { screen, pill, surface } = await chat();
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		const button = pill(maps.fnName) as HTMLElement;
		expect(button.getAttribute('aria-expanded')).toBe('false');
		button.focus();
		await userEvent.keyboard('{Enter}');
		await expect.element(screen.getByRole('alert')).toBeVisible();
		expect(button.getAttribute('aria-expanded')).toBe('true');
		expect(button.getAttribute('aria-controls')).toBe(surface()?.id);
		(surface()?.querySelector('button') as HTMLElement).focus();
		await userEvent.keyboard('{Escape}');
		await vi.waitFor(() => expect(surface()).toBeNull());
		expect(document.activeElement).toBe(button);
		expect(button.getAttribute('aria-expanded')).toBe('false');
		expect(opened()).toEqual([maps.fnName]);
	});

	it('shows one app at a time, and closes it when another of the composer’s panels opens', async () => {
		listed = [maps, plugin('notes')];
		const { screen, pill, surface, click } = await chat();
		await click('maps__show');
		await click('notes__show');
		await vi.waitFor(() => expect(surface()?.getAttribute('aria-label')).toBe('Notes: Show'));
		expect(pill('maps__show')?.getAttribute('aria-expanded')).toBe('false');
		await expect.element(screen.getByTestId('panel')).toHaveTextContent('app:notes__show');
		await screen.getByRole('button', { name: 'Another panel' }).click();
		await vi.waitFor(() => expect(surface()).toBeNull());
		await expect.element(screen.getByTestId('panel')).toHaveTextContent('xray');
	});

	it('never opens an app because the page drew again with one marked open', async () => {
		const { pill, surface } = await chat({ panel: 'app:maps__show' });
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		expect(surface()).toBeNull();
		expect(opened()).toEqual([]);
	});

	it('never reopens an app whose pill went away and came back', async () => {
		listed = [plugin('maps', { needsInput: true })];
		const app = { arguments: {}, result: { content: [] } };
		const messages = [{ mcpCalls: [{ server: 'maps', tool: 'show', outcome: 'ok', app }] }] as never;
		const { screen, pill, surface, click } = await chat({ messages });
		await click(maps.fnName);
		await vi.waitFor(() => expect(opened()).toHaveLength(1));
		await screen.rerender({ messages: [] });
		await vi.waitFor(() => expect(pill(maps.fnName)).toBeNull());
		await expect.element(screen.getByTestId('panel')).toHaveTextContent('none');
		await screen.rerender({ messages });
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		await new Promise((done) => setTimeout(done, 300));
		expect(surface()).toBeNull();
		expect(opened()).toHaveLength(1);
	});

	it('opens a tool with optional inputs on what this chat last did with it, and calls it when it has done nothing', async () => {
		listed = [plugin('maps', { takesInput: true, asks: true, policy: 'ask' })];
		const app = { arguments: { place: 'Oslo' }, result: { content: [] } };
		const { screen, surface, click } = await chat();
		const held = () => sent.filter((s) => s.what === 'POST open').map((s) => s.body?.held);
		await click(maps.fnName);
		await vi.waitFor(() => expect(held()).toEqual([undefined]));
		await click(maps.fnName);
		await vi.waitFor(() => expect(surface()).toBeNull());
		await screen.rerender({ messages: [{ mcpCalls: [{ server: 'maps', tool: 'show', outcome: 'ok', app }] }] as never });
		await click(maps.fnName);
		await vi.waitFor(() => expect(held()).toEqual([undefined, true]));
	});

	it('asks before a tool that may change something, and runs it only with the yes it was given', async () => {
		listed = [plugin('maps', { asks: true, policy: 'ask' })];
		opens = [{ status: 200, body: card }];
		const { screen, click } = await chat();
		await click(maps.fnName);
		const allow = screen.getByRole('button', { name: 'Allow', exact: true });
		await expect.element(allow).toBeVisible();
		const confirmIds = () => sent.filter((s) => s.what === 'POST open').map((s) => s.body?.confirmId);
		expect(confirmIds()).toEqual([undefined]);
		await allow.click();
		await expect.element(screen.getByRole('alert')).toBeVisible();
		expect(confirmIds()).toEqual([undefined, CONFIRM_ID]);
	});

	it('closes on a no, without asking the server to run the tool', async () => {
		listed = [plugin('maps', { asks: true, policy: 'ask' })];
		opens = [{ status: 200, body: card }];
		const { screen, surface, click } = await chat();
		await click(maps.fnName);
		await screen.getByRole('button', { name: /deny|don.t allow/i }).click();
		await vi.waitFor(() => expect(surface()).toBeNull());
		expect(opened()).toHaveLength(1);
	});
});

describe('where an open app sits', () => {
	for (const floating of [false, true]) {
		it(`leaves the message box exactly where it was, ${floating ? 'on the new-chat page' : 'in a chat'}`, async () => {
			const { surface, click, box, screen } = await chat({ floating });
			await vi.waitFor(() => expect(box().top).toBeGreaterThan(0));
			const before = box();
			await click(maps.fnName);
			await expect.element(screen.getByRole('alert')).toBeVisible();
			await new Promise((done) => setTimeout(done, 300));
			expect(box().top).toBe(before.top);
			const app = (surface() as HTMLElement).getBoundingClientRect();
			expect(app.width).toBe(box().width);
			expect(app.bottom).toBeLessThan(box().top);
			expect(app.top).toBeGreaterThanOrEqual(screen.getByTestId('column').element().getBoundingClientRect().top);
		});
	}

	it('keeps the end of the answer being read above it, and lets go of the thread as the reader scrolls', async () => {
		const { screen, surface, click } = await chat({ answer: 500 });
		const thread = screen.getByTestId('thread').element() as HTMLElement;
		const answer = thread.querySelector('[data-message-id]') as HTMLElement;
		thread.scrollTop = thread.scrollHeight;
		expect(answer.getBoundingClientRect().bottom).toBeLessThanOrEqual(thread.getBoundingClientRect().bottom + 1);
		await click(maps.fnName);
		await expect.element(screen.getByRole('alert')).toBeVisible();
		await new Promise((done) => setTimeout(done, 300));
		expect(answer.getBoundingClientRect().bottom).toBeLessThanOrEqual((surface() as HTMLElement).getBoundingClientRect().top);
		thread.dispatchEvent(new WheelEvent('wheel'));
		thread.scrollTop = 0;
		await screen.rerender({ box: 100 });
		await new Promise((done) => setTimeout(done, 100));
		expect(thread.scrollTop).toBe(0);
	});

	it('still keeps it there when the app grows long after its click, until the reader scrolls', async () => {
		listed = [plugin('maps', { asks: true, policy: 'ask' })];
		let answerOpen = () => {};
		const waiting = new Promise<void>((done) => (answerOpen = done));
		const { screen, surface, click } = await chat({ answer: 500 });
		const listing = vi.mocked(fetch).getMockImplementation() as typeof fetch;
		vi.mocked(fetch).mockImplementation(async (url, init) => {
			if (init?.method === 'POST') await waiting;
			return listing(url, init);
		});
		opens = [{ status: 200, body: card }];
		const thread = screen.getByTestId('thread').element() as HTMLElement;
		const answer = thread.querySelector('[data-message-id]') as HTMLElement;
		thread.scrollTop = thread.scrollHeight;
		await click(maps.fnName);
		await new Promise((done) => setTimeout(done, 1300));
		const small = surface()?.offsetHeight ?? 0;
		answerOpen();
		await expect.element(screen.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
		await new Promise((done) => setTimeout(done, 300));
		expect(surface()?.offsetHeight).toBeGreaterThan(small);
		const readable = () => expect(answer.getBoundingClientRect().bottom).toBeLessThanOrEqual((surface() as HTMLElement).getBoundingClientRect().top);
		readable();
		// A smaller panel lets the browser pull the thread back, which is not the reader scrolling.
		await screen.getByRole('button', { name: 'Allow', exact: true }).click();
		await expect.element(screen.getByRole('alert')).toBeVisible();
		await new Promise((done) => setTimeout(done, 100));
		await screen.rerender({ box: 200 });
		await new Promise((done) => setTimeout(done, 100));
		readable();
		thread.dispatchEvent(new WheelEvent('wheel'));
		thread.scrollTop = 0;
		await screen.rerender({ box: 100 });
		await new Promise((done) => setTimeout(done, 100));
		expect(thread.scrollTop).toBe(0);
	});

	it('gives height back as the message box grows', async () => {
		const { screen, surface, click } = await chat();
		await click(maps.fnName);
		const most = () => parseFloat(getComputedStyle(surface() as HTMLElement).maxHeight);
		await vi.waitFor(() => expect(most()).toBeGreaterThan(300));
		const before = most();
		await screen.rerender({ box: 120 });
		await vi.waitFor(() => expect(most()).toBe(before - 40));
	});

	it('keeps every pill on one line, and brings the one just opened into view', async () => {
		listed = [meter, ...EIGHT];
		const { pill, pills } = await chat({ width: 320 });
		await vi.waitFor(() => expect(pills()).toHaveLength(9));
		const line = pills().map((fn) => pill(fn as string)?.getBoundingClientRect());
		expect(new Set(line.map((r) => Math.round(((r?.top ?? 0) + (r?.bottom ?? 0)) / 2))).size).toBe(1);
		const last = pill('recipes__show') as HTMLElement;
		const row = last.closest('[data-mcp-app-pills]') as HTMLElement;
		expect(last.getBoundingClientRect().left).toBeGreaterThan(row.getBoundingClientRect().right);
		last.click();
		await vi.waitFor(() => expect(last.getBoundingClientRect().right).toBeLessThanOrEqual(row.getBoundingClientRect().right));
	});
});
