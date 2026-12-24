import './test.css';
import { cleanup, render } from 'vitest-browser-svelte';
import { page as browserPage, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { on } from 'svelte/events';
import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
import type { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
import { footprintShort } from '$lib/chat/utils/footprintShort';

vi.mock('$app/state', () => ({
	page: { route: { id: '/chat/conversation/[id]' }, params: { id: 'a'.repeat(24) }, data: {}, url: new URL('http://localhost/chat') },
	navigating: { to: null },
	updated: { current: false }
}));
/** The spec's host half, without an app behind it: a test plays the app by calling what the page answers with. */
const bridges = vi.hoisted(() => [] as FakeBridge[]);
interface FakeBridge {
	capabilities: Record<string, unknown>;
	heard: Record<string, (params: unknown) => void>;
	sent: string[];
	oncalltool: (call: { name: string; arguments?: object }) => Promise<unknown>;
	onopenlink: (link: { url: string }) => Promise<unknown>;
	fallbackNotificationHandler: (notification: { method: string }) => Promise<void>;
}
vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
	AppBridge: class {
		heard: FakeBridge['heard'] = {};
		sent: string[] = [];
		constructor(_client: unknown, _info: unknown, public capabilities: Record<string, unknown>) {
			bridges.push(this as unknown as FakeBridge);
		}
		addEventListener(what: string, hear: (params: unknown) => void) {
			this.heard[what] = hear;
		}
		connect = async () => {};
		close = async () => {};
		teardownResource = async () => {};
		setHostContext() {}
		sendToolInput = async () => void this.sent.push('input');
		sendToolResult = async () => void this.sent.push('result');
	}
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
	// Most of what is tested here is a pill, so these are pinned unless a test says otherwise.
	pinned: true,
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
/** Answers to what an open app asks its server, in turn. */
let replies: { status?: number; body: unknown }[];
/** Whether a pin can be saved. */
let saves = true;
beforeEach(async () => {
	await browserPage.viewport(1280, 900);
	saves = true;
	replies = [];
	bridges.length = 0;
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
			if (what === 'POST pills') return new Response(null, { status: saves ? 200 : 500 });
			if (what === 'POST request') {
				const { status = 200, body } = replies.shift() ?? { body: { status: 'done', result: { content: [] } } };
				return Response.json(body, { status });
			}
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
	// A phone's is in the sheet, outside the chat's own box.
	const surface = () => document.querySelector<HTMLElement>('[data-mcp-app-surface]');
	const click = async (fnName: string) => {
		await vi.waitFor(() => expect(pill(fnName)).not.toBeNull());
		await userEvent.click(pill(fnName) as HTMLElement);
	};
	const box = () => (screen.getByRole('textbox').element() as HTMLElement).getBoundingClientRect();
	return { screen, store, pill, pills, surface, click, box };
}

describe('the row above the message box', () => {
	it('call no plugin tool by being there: they only ask which pills to show', async () => {
		const { pill } = await chat();
		await vi.waitFor(() => expect(pill(maps.fnName)).not.toBeNull());
		expect(sent.map((s) => s.what)).toEqual(['GET pills']);
	});

	it('is not there at all when the person has no plugin app', async () => {
		listed = [];
		const { screen, pills } = await chat({ known: [] });
		await new Promise((done) => setTimeout(done, 100));
		expect(pills()).toEqual([]);
		expect(screen.container.querySelector('[data-mcp-apps]')).toBeNull();
		const composer = screen.getByTestId('composer').element();
		expect(composer.getBoundingClientRect().height).toBe(composer.querySelector('textarea')?.offsetHeight);
	});

	it('keep a pinned app in place while it cannot open here, saying why, and send a click on it to the list', async () => {
		listed = [plugin('maps', { needsInput: true })];
		const { screen, pills, pill, surface } = await chat({ known: [] });
		await vi.waitFor(() => expect(pills()).toEqual(['maps__show']));
		expect(pill('maps__show')?.getAttribute('title')).toMatch(/no result/i);
		await userEvent.click(pill('maps__show') as HTMLElement);
		await vi.waitFor(() => expect(list()?.textContent).toMatch(/no result/i));
		expect(surface()).toBeNull();
		expect(opened()).toEqual([]);
		await userEvent.keyboard('{Escape}');
		const app = { arguments: { q: 'x' }, result: { content: [] } };
		await screen.rerender({ messages: [{ mcpCalls: [{ server: 'maps', tool: 'show', outcome: 'ok', app }] }] as never });
		await vi.waitFor(() => expect(pill('maps__show')?.hasAttribute('title')).toBe(false));
		expect(pills()).toEqual(['maps__show']);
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

	it('closes an app whose result went away, and never reopens it when the result is back', async () => {
		listed = [plugin('maps', { needsInput: true })];
		const app = { arguments: {}, result: { content: [] } };
		const messages = [{ mcpCalls: [{ server: 'maps', tool: 'show', outcome: 'ok', app }] }] as never;
		const { screen, pill, surface, click } = await chat({ messages });
		await click(maps.fnName);
		await vi.waitFor(() => expect(opened()).toHaveLength(1));
		await screen.rerender({ messages: [] });
		const waits = () => pill(maps.fnName)?.hasAttribute('title');
		await vi.waitFor(() => expect([waits(), surface()]).toEqual([true, null]));
		await expect.element(screen.getByTestId('panel')).toHaveTextContent('none');
		await screen.rerender({ messages });
		await vi.waitFor(() => expect(waits()).toBe(false));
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

/** The list, wherever it is drawn. */
const list = () => document.querySelector<HTMLElement>('[data-mcp-app-list]');
const item = (fnName: string) => document.querySelector<HTMLElement>(`[data-mcp-app-item="${fnName}"]`);
const pinOf = (fnName: string) => item(fnName)?.querySelector<HTMLElement>('[data-mcp-app-pin]') as HTMLElement;
const loose = (server: string, over: Partial<McpAppPillInfo> = {}) => plugin(server, { pinned: false, ...over });
const choices = () => sent.filter((s) => s.what === 'POST pills').map((s) => s.body);

async function withList(props: Parameters<typeof chat>[0] = {}) {
	const it = await chat(props);
	const plugins = () => it.screen.container.querySelector<HTMLElement>('[data-mcp-apps-list-pill]') as HTMLElement;
	const openList = async () => {
		await vi.waitFor(() => expect(plugins()).not.toBeNull());
		await userEvent.click(plugins());
		await vi.waitFor(() => expect(list()).not.toBeNull());
	};
	return { ...it, plugins, openList };
}

describe('the Plugins pill and its list', () => {
	it('come first in the row, stay put as the pinned pills scroll, and give no app a pill it was not given', async () => {
		listed = [loose('session-meter', { house: { live: 'session-usage' } }), ...EIGHT];
		const { plugins, pills, pill } = await withList({ known: [], width: 320 });
		await vi.waitFor(() => expect(pills()).toEqual(EIGHT.map((a) => a.fnName)));
		const row = pill('maps__show')?.closest('[data-mcp-app-pills]') as HTMLElement;
		const before = plugins().getBoundingClientRect();
		expect(before.right).toBeLessThanOrEqual(row.getBoundingClientRect().left + 4);
		row.scrollLeft = row.scrollWidth;
		await new Promise((done) => setTimeout(done, 50));
		expect(plugins().getBoundingClientRect().left).toBe(before.left);
	});

	it('list every app, name the ones that cannot open here and why, and open none of those', async () => {
		listed = [loose('maps'), loose('notes', { needsInput: true }), loose('tasks', { asks: true, policy: 'ask' })];
		const { openList, surface } = await withList({ known: [] });
		await openList();
		const opener = item('notes__show')?.querySelector('button') as HTMLElement;
		expect(opener.getAttribute('aria-disabled')).toBe('true');
		expect(document.getElementById(opener.getAttribute('aria-describedby') as string)?.textContent).toMatch(/no result/i);
		expect(item('maps__show')?.querySelector('button')?.getAttribute('aria-disabled')).toBe('false');
		expect(item('tasks__show')?.querySelector('button')?.getAttribute('aria-disabled')).toBe('false');
		opener.click();
		await new Promise((done) => setTimeout(done, 100));
		expect(surface()).toBeNull();
		expect(opened()).toEqual([]);
	});

	it('open the one that is chosen, with a pill of its own only for as long as it is open', async () => {
		listed = [loose('maps'), plugin('notes')];
		const { openList, plugins, pills, pill, surface } = await withList({ known: [] });
		await openList();
		expect(opened()).toEqual([]);
		await userEvent.click(item('maps__show')?.querySelector('button') as HTMLElement);
		await vi.waitFor(() => expect(surface()?.getAttribute('aria-label')).toBe('Maps: Show'));
		await vi.waitFor(() => expect(list()).toBeNull());
		expect(pills()).toEqual(['notes__show', 'maps__show']);
		expect(pill('maps__show')?.getAttribute('aria-expanded')).toBe('true');
		pill('maps__show')?.focus();
		await userEvent.keyboard('{Enter}');
		await vi.waitFor(() => expect(pills()).toEqual(['notes__show']));
		expect(surface()).toBeNull();
		expect(document.activeElement).toBe(plugins());
		expect(opened()).toEqual(['maps__show']);
	});

	it('pin and unpin by keyboard, without opening anything', async () => {
		listed = [loose('tides')];
		const { openList, pills } = await withList({ known: [] });
		await openList();
		expect(pinOf('tides__show').getAttribute('aria-label')).toBe('Pin Tides: Show');
		pinOf('tides__show').focus();
		await userEvent.keyboard('{Enter}');
		await vi.waitFor(() => expect(pills()).toEqual(['tides__show']));
		expect(pinOf('tides__show').getAttribute('aria-label')).toBe('Unpin Tides: Show');
		expect(document.activeElement).toBe(pinOf('tides__show'));
		await userEvent.keyboard('{Enter}');
		await vi.waitFor(() => expect(pills()).toEqual([]));
		await vi.waitFor(() => expect(choices()).toEqual([{ fnName: 'tides__show', choice: 'pinned' }, { fnName: 'tides__show', choice: 'listed' }]));
		expect(list()).not.toBeNull();
		expect(opened()).toEqual([]);
	});

	it('take a pin back, and say so, when it could not be saved', async () => {
		saves = false;
		listed = [loose('rivers')];
		const { screen, openList, pills } = await withList({ known: [] });
		await openList();
		await userEvent.click(pinOf('rivers__show'));
		await expect.element(screen.getByText('That couldn’t be saved. Try again.')).toBeVisible();
		expect(pills()).toEqual([]);
	});

	it('offer a search only once the list is long', async () => {
		listed = EIGHT.map((a) => ({ ...a, pinned: false }));
		const short = await withList({ known: [] });
		await short.openList();
		expect(document.querySelector('[data-mcp-app-list] input')).toBeNull();
		cleanup();
		sent = [];
		listed = [...listed, loose('zoo')];
		const long = await withList({ known: [] });
		await long.openList();
		await userEvent.fill(document.querySelector('[data-mcp-app-list] input') as HTMLElement, 'ZOO');
		await vi.waitFor(() => expect([...document.querySelectorAll('[data-mcp-app-item]')]).toHaveLength(1));
		expect(item('zoo__show')).not.toBeNull();
	});
});

const sheet = () => document.querySelector<HTMLElement>('[data-sheet]');
const APP = { status: 'open', html: '<p>app</p>', csp: {}, sandboxUrl: `${location.origin}/nothing-here`, toolName: 'show', call: { arguments: {}, result: { content: [] } }, fields: [] };
/** The app says it has started, as a real one does. */
async function start(n = 1): Promise<FakeBridge> {
	await vi.waitFor(() => expect(bridges).toHaveLength(n));
	bridges[n - 1].heard.initialized({});
	bridges[n - 1].heard.sizechange({ height: 300 });
	return bridges[n - 1];
}

/** Whether this browser can move a frame without reloading it. Where it can, a test may take that away. */
const moveBefore = Object.getOwnPropertyDescriptor(Element.prototype, 'moveBefore');
const MOVED = moveBefore ? (['stay', 'reload'] as const) : (['reload'] as const);
function movedFrames(moved: (typeof MOVED)[number]) {
	if (moved === 'reload') Reflect.deleteProperty(Element.prototype, 'moveBefore');
}
afterEach(() => {
	if (moveBefore) Object.defineProperty(Element.prototype, 'moveBefore', moveBefore);
});

describe('an open app that asks for something', () => {
	beforeEach(() => {
		listed = [maps];
		opens = [{ status: 200, body: APP }];
	});

	it('that never starts because its code was blocked says so, while one that starts regardless is left alone', async () => {
		const { screen, surface, click } = await chat();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			await click(maps.fnName);
			await vi.waitFor(() => expect(bridges).toHaveLength(1));
			await bridges[0].fallbackNotificationHandler({ method: 'ui/notifications/sandbox-app-blocked' });
			vi.advanceTimersByTime(15_000);
			await expect.element(screen.getByText(/run code in a way Alpha blocks/)).toBeVisible();
			await click(maps.fnName);
			await vi.waitFor(() => expect(surface()).toBeNull());
			opens = [{ status: 200, body: APP }];
			await click(maps.fnName);
			const app = await start(2);
			await app.fallbackNotificationHandler({ method: 'ui/notifications/sandbox-app-blocked' });
			vi.advanceTimersByTime(15_000);
			await vi.waitFor(() => expect(surface()?.querySelector('[data-mcp-app-state]')?.getAttribute('data-mcp-app-state')).toBe('running'));
		} finally {
			vi.useRealTimers();
		}
	});

	it('is told of what works here and nothing else', async () => {
		const { click } = await chat();
		await click(maps.fnName);
		expect(Object.keys((await start()).capabilities).sort()).toEqual(['openLinks', 'sandbox', 'serverResources', 'serverTools']);
	});

	it('has its call shown above it, arguments and all, and run only on a yes', async () => {
		replies = [{ body: { ...card, summary: 'It will be sent: {"path":"a.txt"}' } }, { body: { status: 'done', result: { content: [], ran: true } } }];
		const { screen, surface, click } = await chat();
		await click(maps.fnName);
		const app = await start();
		const call = app.oncalltool({ name: 'write', arguments: { path: 'a.txt' } });
		await expect.element(screen.getByText('It will be sent: {"path":"a.txt"}')).toBeVisible();
		const question = surface()?.querySelector('[data-mcp-app-question]') as HTMLElement;
		expect(question.getBoundingClientRect().bottom).toBeLessThanOrEqual((surface()?.querySelector('iframe') as HTMLElement).getBoundingClientRect().top + 1);
		await screen.getByRole('button', { name: 'Allow', exact: true }).click();
		expect(await call).toEqual({ content: [], ran: true });
		await vi.waitFor(() => expect(surface()?.querySelector('[data-mcp-app-question]')).toBeNull());
	});

	it('cannot have a click that was already on its way taken as the answer', async () => {
		replies = [{ body: card }];
		const { surface, click } = await chat();
		await click(maps.fnName);
		void (await start()).oncalltool({ name: 'write' }).catch(() => {});
		await vi.waitFor(() => expect(surface()?.querySelector('[data-mcp-app-question]')).not.toBeNull());
		expect((surface()?.querySelector('[data-mcp-app-question]') as HTMLElement).inert).toBe(true);
	});

	it('leaves no question standing when it is closed: the app is refused and the server told', async () => {
		replies = [{ body: card }];
		const { surface, click } = await chat();
		await click(maps.fnName);
		const call = (await start()).oncalltool({ name: 'write' });
		const refused = expect(call).rejects.toThrow(/did not allow/);
		await vi.waitFor(() => expect(surface()?.querySelector('[data-mcp-app-question]')).not.toBeNull());
		await click(maps.fnName);
		await refused;
		expect(sent.at(-1)?.body).toEqual({ elicitationId: CONFIRM_ID, action: 'cancel' });
	});

	it('opens a link only from the person’s own click on its full address, with nothing passed along', async () => {
		const { screen, surface, click } = await chat();
		await click(maps.fnName);
		const app = await start();
		expect(await app.onopenlink({ url: 'http://example.org' })).toEqual({ isError: true });
		const asked = app.onopenlink({ url: 'https://example.org/a?b=c' });
		await expect.element(screen.getByText('https://example.org/a?b=c')).toBeVisible();
		const link = surface()?.querySelector('[data-mcp-app-question] a') as HTMLAnchorElement;
		expect([link.href, link.target, link.rel, link.referrerPolicy]).toEqual(['https://example.org/a?b=c', '_blank', 'noopener noreferrer', 'no-referrer']);
		await screen.getByRole('button', { name: 'Don’t open' }).click();
		expect(await asked).toEqual({ isError: true });
	});
});

describe('on a phone', () => {
	beforeEach(async () => {
		await browserPage.viewport(390, 844);
		listed = [loose('maps'), loose('notes')];
		opens = [{ status: 200, body: APP }];
	});
	const pick = async (fnName: string) => {
		await userEvent.click(item(fnName)?.querySelector('button') as HTMLElement);
		await vi.waitFor(() => expect(document.querySelector('[data-mcp-app-surface]')).not.toBeNull());
	};

	it('the list is a sheet, and gives way to the app’s in the same one', async () => {
		const { openList, plugins } = await withList({ known: [] });
		await openList();
		expect(sheet()?.contains(list())).toBe(true);
		expect(sheet()?.querySelector('h2')?.textContent ?? sheet()?.textContent).toContain('Plugins');
		await pick('maps__show');
		await start();
		await vi.waitFor(() => expect(document.querySelectorAll('[data-sheet]')).toHaveLength(1));
		expect(list()).toBeNull();
		expect(sheet()?.contains(document.querySelector('[data-mcp-app-surface]'))).toBe(true);
		expect(sheet()?.textContent).toContain('Maps: Show');
		expect(sheet()?.contains(document.activeElement)).toBe(true);
		await userEvent.click(sheet()?.querySelector('[data-sheet-close]') as HTMLElement);
		await vi.waitFor(() => expect(sheet()).toBeNull());
		await vi.waitFor(() => expect(document.activeElement).toBe(plugins()));
		expect(opened()).toEqual(['maps__show']);
	});

	it('keeps what was being written through opening and closing one, and closes on Escape', async () => {
		listed = [maps];
		const { screen, click } = await chat();
		await userEvent.fill(screen.getByRole('textbox').element() as HTMLElement, 'half a thought');
		await click(maps.fnName);
		await start();
		await vi.waitFor(() => expect(sheet()).not.toBeNull());
		await userEvent.keyboard('{Escape}');
		await vi.waitFor(() => expect(sheet()).toBeNull());
		await expect.element(screen.getByRole('textbox')).toHaveValue('half a thought');
	});

	it('shows an approval its app raises inside the sheet, where it can be answered', async () => {
		replies = [{ body: card }, { body: { status: 'done', result: { content: [], ran: true } } }];
		const { screen, openList } = await withList({ known: [] });
		await openList();
		await pick('maps__show');
		const app = await start();
		await vi.waitFor(() => expect(sheet()?.querySelector('iframe')?.offsetHeight).toBe(300));
		const call = app.oncalltool({ name: 'write' });
		const allow = screen.getByRole('button', { name: 'Allow', exact: true });
		await expect.element(allow).toBeVisible();
		expect(sheet()?.contains(allow.element())).toBe(true);
		// A real click, which anything over the card would stop.
		await allow.click();
		expect(await call).toMatchObject({ ran: true });
	});

	it('fits the app in the sheet, above the bottom of the screen', async () => {
		const { openList } = await withList({ known: [] });
		await openList();
		await pick('maps__show');
		(await start()).heard.sizechange({ height: 5000 });
		await vi.waitFor(() => {
			const all = sheet()?.getBoundingClientRect() as DOMRect;
			const app = document.querySelector('[data-mcp-app-surface]')?.getBoundingClientRect() as DOMRect;
			expect(app.height).toBeGreaterThan(500);
			expect(Math.round(all.bottom)).toBe(844);
			expect(app.bottom).toBeLessThanOrEqual(all.bottom + 1);
			expect(all.height).toBeLessThanOrEqual(844 * 0.9 + 1);
		});
	});

	it('held on its side, wide but short, keeps the app in its sheet', async () => {
		listed = [maps];
		const { surface, click } = await chat();
		await click(maps.fnName);
		await start();
		await browserPage.viewport(844, 390);
		await new Promise((done) => setTimeout(done, 200));
		expect(sheet()?.contains(surface())).toBe(true);
		expect(surface()?.getBoundingClientRect().bottom).toBeLessThanOrEqual(391);
		expect(bridges).toHaveLength(1);
	});

	it.runIf(moveBefore)('turning it across the breakpoint and back keeps the open app running, with its page as it was', async () => {
		listed = [maps];
		const { surface, click } = await chat();
		await click(maps.fnName);
		await start();
		await vi.waitFor(() => expect(sheet()?.contains(surface())).toBe(true));
		const frame = surface()?.querySelector('iframe') as HTMLIFrameElement;
		// Marked once its own page is in, not the blank one a frame starts with.
		await vi.waitFor(() => {
			expect(frame.contentWindow?.location.href).toContain('/nothing-here');
			expect(frame.contentDocument?.readyState).toBe('complete');
		});
		(frame.contentWindow as unknown as { mark: string }).mark = 'the same page';
		const mark = () => (surface()?.querySelector('iframe')?.contentWindow as unknown as { mark?: string } | null)?.mark;
		await browserPage.viewport(900, 844);
		await vi.waitFor(() => expect(sheet()).toBeNull());
		expect(document.querySelector('[data-mcp-app-slot]')?.contains(surface())).toBe(true);
		expect(mark()).toBe('the same page');
		await browserPage.viewport(390, 844);
		await vi.waitFor(() => expect(sheet()?.contains(surface())).toBe(true));
		expect(mark()).toBe('the same page');
		expect(bridges).toHaveLength(1);
		expect(opened()).toHaveLength(1);
	});

	it('starts the app again on the data it has, calling nothing, in a browser that reloads a moved frame', async () => {
		listed = [maps];
		const { surface, click } = await chat();
		await click(maps.fnName);
		await start();
		await vi.waitFor(() => expect(sheet()?.contains(surface())).toBe(true));
		movedFrames('reload');
		await browserPage.viewport(900, 844);
		const again = await start(2);
		expect(again.sent).toEqual(['input', 'result']);
		expect(document.querySelector('[data-mcp-app-slot]')?.contains(surface())).toBe(true);
		expect(opened()).toHaveLength(1);
	});

	describe.each(MOVED)('in a browser where a moved frame would %s', (moved) => {
		const question = () => document.querySelector<HTMLElement>('[data-mcp-app-question]');
		const requested = () => sent.filter((s) => s.what === 'POST request').map((s) => s.body?.request as Record<string, unknown>);
		const answered = () => sent.filter((s) => s.body?.elicitationId).map((s) => [s.body?.elicitationId, s.body?.action]);
		const widen = async () => {
			await browserPage.viewport(900, 844);
			await vi.waitFor(() => expect(sheet()).toBeNull());
		};
		const narrow = async () => {
			await browserPage.viewport(390, 844);
			await vi.waitFor(() => expect(sheet()?.contains(document.querySelector('[data-mcp-app-surface]'))).toBe(true));
		};
		const onPhone = async () => {
			listed = [maps];
			movedFrames(moved);
			const all = await chat();
			await all.click(maps.fnName);
			const app = await start();
			await vi.waitFor(() => expect(sheet()?.contains(all.surface())).toBe(true));
			return { ...all, app };
		};

		it.each(['wide', 'wide, narrow and wide again'])('an app closed once the screen has gone %s leaves nothing behind, and opens again', async (path) => {
			const { surface, click } = await onPhone();
			await widen();
			if (path !== 'wide') {
				await narrow();
				await widen();
			}
			await userEvent.click(surface()?.querySelector('button[aria-label^="Close"]') as HTMLElement);
			await vi.waitFor(() => expect(document.querySelectorAll('[data-mcp-app-surface], iframe')).toHaveLength(0));
			opens = [{ status: 200, body: APP }];
			const before = bridges.length;
			await click(maps.fnName);
			await start(before + 1);
			expect(document.querySelectorAll('[data-mcp-app-surface]')).toHaveLength(1);
		});

		it('a question open as the screen changes is never answered by it, and one yes still runs one call', async () => {
			const SECOND = 'b'.repeat(24);
			replies = [{ body: card }];
			const { screen, app } = await onPhone();
			const first = app.oncalltool({ name: 'write' });
			first.catch(() => {});
			await vi.waitFor(() => expect(question()).not.toBeNull());
			await widen();
			const ran = { body: { status: 'done', result: { content: [], ran: true } } };
			let call = first;
			let id = CONFIRM_ID;
			if (moved === 'reload') {
				// Its app is gone, so it is taken back, and the app started in its place may ask again.
				await expect(first).rejects.toThrow(/taken back/);
				expect(question()).toBeNull();
				expect(answered()).toEqual([[CONFIRM_ID, 'cancel']]);
				id = SECOND;
				replies = [{ body: { ...card, confirmId: SECOND } }, ran];
				call = (await start(2)).oncalltool({ name: 'write' });
				await vi.waitFor(() => expect(question()).not.toBeNull());
			} else {
				replies = [ran];
				expect(answered()).toEqual([]);
			}
			// Nothing has run, and no call was held back for having been refused.
			expect(requested().filter((r) => r.confirmId || r.quiet)).toEqual([]);
			await screen.getByRole('button', { name: 'Allow', exact: true }).click();
			expect(await call).toMatchObject({ ran: true });
			expect(requested().filter((r) => r.confirmId).map((r) => r.confirmId)).toEqual([id]);
		});

		it('a link being asked about as the screen changes can still be opened after it', async () => {
			const { screen, app } = await onPhone();
			const url = 'https://example.org/a';
			let asked = app.onopenlink({ url });
			await vi.waitFor(() => expect(question()).not.toBeNull());
			await widen();
			if (moved === 'reload') {
				expect(await asked).toEqual({ isError: true });
				asked = (await start(2)).onopenlink({ url });
			}
			await expect.element(screen.getByText(url)).toBeVisible();
			on(document, 'click', (e) => e.preventDefault(), { once: true });
			await userEvent.click(question()?.querySelector('a') as HTMLElement);
			expect(await asked).toEqual({});
		});
	});

	it('a yes still on its way as the app is started again answers nothing asked after it', async () => {
		listed = [maps];
		movedFrames('reload');
		replies = [{ body: card }];
		const { screen, click } = await chat();
		await click(maps.fnName);
		const first = (await start()).oncalltool({ name: 'write' });
		const gone = expect(first).rejects.toThrow(/taken back/);
		await vi.waitFor(() => expect(sheet()).not.toBeNull());
		let arrive = () => {};
		const slow = new Promise<void>((done) => (arrive = done));
		const usual = vi.mocked(fetch).getMockImplementation() as typeof fetch;
		vi.mocked(fetch).mockImplementation(async (url, init) => {
			if (String(init?.body).includes('"accept"')) await slow;
			return usual(url, init);
		});
		await screen.getByRole('button', { name: 'Allow', exact: true }).click();
		await browserPage.viewport(900, 844);
		await gone;
		replies = [{ body: { ...card, confirmId: 'b'.repeat(24) } }];
		void (await start(2)).oncalltool({ name: 'write' }).catch(() => {});
		await vi.waitFor(() => expect(document.querySelector('[data-mcp-app-question]')).not.toBeNull());
		arrive();
		await new Promise((done) => setTimeout(done, 200));
		expect(document.querySelector('[data-mcp-app-question]')).not.toBeNull();
		expect(sent.filter((s) => (s.body?.request as { confirmId?: string } | undefined)?.confirmId)).toEqual([]);
	});
});
