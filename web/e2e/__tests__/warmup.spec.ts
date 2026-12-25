// The scenario suite's warm-up counts as clean only when the turn brought back an answer
// (e2e/scenarios/helpers/warmup.ts). A failed turn also answers HTTP 200.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { warmUpChatPath } from '../scenarios/helpers/warmup';

function serveTurn(updates: object[]): void {
	vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
		if (url.endsWith('/chat/api/models')) return Response.json([{ id: 'a-model' }]);
		if (url.endsWith('/chat/conversation')) return Response.json({ conversationId: 'c1' });
		if (init?.method === 'DELETE') return new Response(null);
		return new Response(updates.map((u) => JSON.stringify(u) + '\n').join(''));
	});
}
const warmUp = () => warmUpChatPath('https://preview.example.org');
const started = { type: 'status', status: 'started' };

afterEach(() => vi.unstubAllGlobals());

describe('warmUpChatPath', () => {
	it('is clean when the turn brings back an answer', async () => {
		serveTurn([
			started,
			{ type: 'stream', token: 'ok\0\0' },
			{ type: 'finalAnswer', text: 'ok', interrupted: false },
			{ type: 'status', status: 'finished' }
		]);
		expect(await warmUp()).toMatchObject({ ok: true });
	});

	it.each([
		['ends in an error', [started, { type: 'status', status: 'error', message: 'model refused' }]],
		[
			'errors after part of an answer',
			[
				{ type: 'finalAnswer', text: 'o', interrupted: true },
				{ type: 'status', status: 'error', message: 'model refused' }
			]
		]
	])('fails with the error when the turn %s', async (_name, updates) => {
		serveTurn(updates);
		expect(await warmUp()).toMatchObject({
			ok: false,
			error: 'the turn ended in an error: model refused'
		});
	});

	it.each([
		['is empty', [started, { type: 'finalAnswer', text: '', interrupted: false }]],
		['was cut off', [started, { type: 'finalAnswer', text: 'o', interrupted: true }]],
		['never came', [started, { type: 'status', status: 'finished' }]]
	])('fails when the answer %s', async (_name, updates) => {
		serveTurn(updates);
		expect(await warmUp()).toMatchObject({
			ok: false,
			error: 'the turn ended without a complete answer'
		});
	});
});
