import LanguageGapPanel from './LanguageGapPanel.svelte';
import { render } from 'vitest-browser-svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '$lib/chat/routing/catalog';
import type { ModelScore } from '$lib/chat/routing/router';
import { setStandIns } from '$lib/chat/routing/standIns';

// A stand-in: the gateway answers an allowlisted id through a listed minor-version sibling.
describe('the language gap panel', () => {
	afterEach(() => setStandIns([]));

	it('charts a model a listed sibling answers for under the version that answers', async () => {
		const bielik = catalog.find((m) => m.id === 'bielik-11b')!;
		setStandIns([{ id: bielik.gatewayId!, answeredBy: bielik.gatewayId!.replace(/v3\.\d+/, 'v3.9') }]);
		const score = { model: bielik, available: true, busy: false, benchmarked: true, language: 0.3 } as unknown as ModelScore;
		const { container } = await render(LanguageGapPanel, {
			gap: { tag: 'yo', name: 'Yoruba', model: bielik.id, support: 0.3, bestAvailable: 0.3, bestAnywhere: 0.5 },
			scores: [score],
			weakSupport: 0.5,
		});
		expect(container.textContent).toContain('Bielik 11B v3.9');
	});
});
