import type { LocalModelsState } from '$lib/chat/server/localRuntime';
import { render } from 'vitest-browser-svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LocalModel from './LocalModel.svelte';

const GB = 1e9;
const choice = (id: string, name: string, over = {}) => ({
	id,
	name,
	maker: 'Someone',
	page: 'https://example.org',
	quality: 'small' as const,
	speed: 'steady' as const,
	download: 1.5 * GB,
	disk: 1.8 * GB,
	space: 4 * GB,
	room: true,
	...over
});
const fresh: LocalModelsState = {
	freeDisk: 100 * GB,
	suggested: 'small',
	reason: null,
	choices: [choice('small', 'Small One'), choice('big', 'Big One')],
	installed: [],
	job: null
};

let state: LocalModelsState;
let sent: unknown[];
beforeEach(() => {
	state = structuredClone(fresh);
	sent = [];
	vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
		if (init?.method !== 'POST') return Response.json(state);
		sent.push(JSON.parse(String(init.body)));
		return Response.json({ refused: null });
	});
});
afterEach(() => vi.unstubAllGlobals());

const use = vi.fn();
const shown = (inUse: string | null = null) => {
	use.mockClear();
	return render(LocalModel, { api: '/setup/local', inUse, busy: false, use });
};

describe('the model on this computer', () => {
	it('suggests one with its size, and asks for nothing before the button is pressed', async () => {
		const page = await shown();
		await expect.element(page.getByTestId('local-choice')).toHaveTextContent('Small One');
		await expect.element(page.getByTestId('local-choice')).toHaveTextContent('1.5 GB to download');
		expect(sent).toEqual([]);
		await page.getByRole('button', { name: 'Download Small One' }).click();
		expect(sent).toEqual([{ do: 'download', model: 'small' }]);
	});

	it('is put to use by itself once ready, but only on the visit that asked for it', async () => {
		const page = await shown();
		await page.getByRole('button', { name: 'Download Small One' }).click();
		state.job = { model: 'small', phase: 'ready', done: 1, total: 1 };
		await vi.waitFor(() => expect(use).toHaveBeenCalledWith('small'), 4000);
		page.unmount();

		await shown();
		await new Promise((done) => setTimeout(done, 1500));
		expect(use).not.toHaveBeenCalled();
	});

	it('can carry on or be deleted after a stop', async () => {
		state.job = { model: 'small', phase: 'stopped', done: 0.5 * GB, total: GB };
		const page = await shown();
		await expect.element(page.getByTestId('local-halted')).toHaveTextContent('0.5 of 1 GB (50%)');
		await page.getByRole('button', { name: 'Carry on' }).click();
		await page.getByRole('button', { name: 'Delete the download' }).click();
		expect(sent).toEqual([
			{ do: 'download', model: 'small' },
			{ do: 'delete', model: 'small' }
		]);
	});

	it('cannot be downloaded without room on the disk, and says how much it needs', async () => {
		state.choices = [choice('small', 'Small One', { room: false })];
		const page = await shown();
		await expect.element(page.getByRole('button', { name: 'Download Small One' })).toBeDisabled();
		await expect.element(page.getByRole('alert')).toHaveTextContent('4 GB free');
	});
});
