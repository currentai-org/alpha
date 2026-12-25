import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Folkways gateway token has a built-in value only in development: anywhere else the adapter sends
// Folkways nothing until FOLKWAYS_TOKEN_GATEWAY is set.
const mockEnv = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => mockEnv);
vi.mock('$env/static/public', () => ({ PUBLIC_COMMIT_SHA: 'test' }));

const { cfg, postToFolkways } = await import('./observe');

const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));

beforeEach(() => {
	mockEnv.env = {};
	fetchMock.mockClear();
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

function sentBearer(): string | undefined {
	const init = (fetchMock.mock.calls[0] as unknown[] | undefined)?.[1] as
		{ headers: Record<string, string> } | undefined;
	return init?.headers.authorization;
}

describe('the Folkways gateway token outside development', () => {
	it('sends nothing to Folkways from a production build with no token set', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		await expect(postToFolkways(cfg(), '/v1/traces', {})).rejects.toThrow(/FOLKWAYS_TOKEN_GATEWAY/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('sends nothing for a non-development FOLKWAYS_ENVIRONMENT with no token set', async () => {
		mockEnv.env = { FOLKWAYS_ENVIRONMENT: 'production' };
		await expect(postToFolkways(cfg(), '/v1/traces', {})).rejects.toThrow(/FOLKWAYS_TOKEN_GATEWAY/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('sends the configured token wherever it is set', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		mockEnv.env = {
			FOLKWAYS_TOKEN_GATEWAY: 'configured-token',
			FOLKWAYS_ENVIRONMENT: 'production'
		};
		await postToFolkways(cfg(), '/v1/traces', {});
		expect(sentBearer()).toBe('Bearer configured-token');
	});

	it('keeps the development token for a development process', async () => {
		await postToFolkways(cfg(), '/v1/traces', {});
		expect(sentBearer()).toBe('Bearer dev-gateway-token');
	});

	it('keeps the development token when .env.example leaves both variables empty', async () => {
		mockEnv.env = { FOLKWAYS_ENVIRONMENT: '', FOLKWAYS_TOKEN_GATEWAY: '' };
		await postToFolkways(cfg(), '/v1/traces', {});
		expect(sentBearer()).toBe('Bearer dev-gateway-token');
		expect(cfg().context.environment).toBe('development');
	});
});
