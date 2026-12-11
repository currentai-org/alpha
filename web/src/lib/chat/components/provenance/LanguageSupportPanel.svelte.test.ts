import LanguageSupportPanel from './LanguageSupportPanel.svelte';
import { render } from 'vitest-browser-svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '$lib/chat/routing/catalog';
import { setStandIns } from '$lib/chat/routing/standIns';

// A stand-in: the gateway answers an allowlisted id through a listed minor-version sibling.
describe('the language support panel', () => {
	afterEach(() => setStandIns([]));

	it("names Auto's pick for the draft at the version that answers, when a listed sibling answers for it", async () => {
		const bielik = catalog.find((m) => m.id === 'bielik-11b')!;
		setStandIns([{ id: bielik.gatewayId!, answeredBy: bielik.gatewayId!.replace(/v3\.\d+/, 'v3.9') }]);
		const { container } = await render(LanguageSupportPanel, {
			coverage: { strong: [], learning: [] },
			live: { tag: 'pol', model: bielik },
		});
		expect(container.textContent).toContain('Bielik 11B v3.9');
	});
});
