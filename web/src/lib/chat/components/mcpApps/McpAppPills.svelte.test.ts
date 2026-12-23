import { cleanup, render } from 'vitest-browser-svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpAppPillInfo } from '$lib/chat/mcpApps/payload';
import type { useSessionFootprintStore } from '$lib/chat/stores/sessionFootprint.svelte';
import { METER_FN_NAME } from '$lib/chat/mcpApps/pillRules';
import { footprintShort } from '$lib/chat/utils/footprintShort';

vi.mock('$app/state', () => ({
	page: { route: { id: '/chat/conversation/[id]' }, params: { id: 'a'.repeat(24) }, data: {}, url: new URL('http://localhost/chat') },
	navigating: { to: null },
	updated: { current: false }
}));
const { default: Harness } = await import('./McpAppPills.harness.svelte');

const plugin: McpAppPillInfo = {
	fnName: 'maps__show_map',
	server: 'maps',
	tool: 'show_map',
	title: 'Map',
	needsInput: false,
	asks: false,
	policy: 'allow',
	builtIn: false
};

let asked: string[];
let listed: McpAppPillInfo[];
beforeEach(() => {
	asked = [];
	listed = [plugin];
	sessionStorage.clear();
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init?: RequestInit) => {
			asked.push(`${init?.method ?? 'GET'} ${String(url).replace(/^.*\/mcp-apps\//, '')}`);
			return new Response(JSON.stringify({ pills: listed }), { status: 200 });
		})
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

async function header() {
	let store!: ReturnType<typeof useSessionFootprintStore>;
	const screen = await render(Harness, { onstore: (s) => (store = s) });
	const pill = (fnName: string) => screen.container.querySelector<HTMLElement>(`[data-mcp-app-pill="${fnName}"]`);
	await vi.waitFor(() => expect(pill(METER_FN_NAME)).not.toBeNull());
	return { store, pill };
}

describe("the header's app pills", () => {
	it('call no plugin tool by being there: they only ask which pills to show', async () => {
		const { pill } = await header();
		await vi.waitFor(() => expect(pill(plugin.fnName)).not.toBeNull());
		expect(asked).toEqual(['GET pills']);
	});

	it("show the session's energy and time on Alpha's own meter, and keep them current", async () => {
		const { store, pill } = await header();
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

	it("give a plugin's pill its title and nothing live, even one that claims to be built in", async () => {
		listed = [plugin, { ...plugin, fnName: METER_FN_NAME, title: 'Not the meter', builtIn: true }];
		const { store, pill } = await header();
		await vi.waitFor(() => expect(pill(plugin.fnName)).not.toBeNull());
		store.recordResponse('word '.repeat(4000));
		await vi.waitFor(() => expect(pill(METER_FN_NAME)?.textContent).toContain(footprintShort(store).energy));
		expect(pill(plugin.fnName)?.textContent?.trim()).toBe('Map');
		expect(document.querySelectorAll(`[data-mcp-app-pill="${METER_FN_NAME}"]`)).toHaveLength(1);
	});
});
