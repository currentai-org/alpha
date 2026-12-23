import NoModelsAvailable from './NoModelsAvailable.svelte';
import { render } from 'vitest-browser-svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appState = vi.hoisted(() => ({ page: { data: {} as Record<string, unknown> } }));
const retry = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/state', () => appState);
vi.mock('$lib/chat/utils/safeInvalidate', () => ({ safeInvalidate: retry }));

beforeEach(() => {
	retry.mockClear();
	vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

async function shown(data: Record<string, unknown>) {
	appState.page.data = data;
	return (await render(NoModelsAvailable)).baseElement;
}

describe('while the model provider cannot be reached', () => {
	it('keeps trying, so the chat comes back whenever the provider does', async () => {
		await shown({ modelsUnavailable: true });
		for (let tries = 1; tries <= 5; tries++) {
			await vi.advanceTimersByTimeAsync(15_000);
			expect(retry).toHaveBeenCalledTimes(tries);
		}
	});

	it('tells a person on the desktop app to open Ollama and lets them change the model', async () => {
		const page = await shown({ modelsUnavailable: true, personalSpace: true, localModelStopped: true });
		expect(page.textContent).toContain('Open Ollama');
		expect(page.querySelector('a[href$="/setup"]')).not.toBeNull();
	});

	it('names neither to a visitor of a hosted app', async () => {
		const page = await shown({ modelsUnavailable: true });
		expect(page.textContent).not.toContain('Ollama');
		expect(page.querySelector('a[href$="/setup"]')).toBeNull();
	});
});

describe('while a server starts', () => {
	it('stops trying after three attempts', async () => {
		await shown({ modelsUnavailable: false });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(retry).toHaveBeenCalledTimes(3);
	});
});
