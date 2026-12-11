import { describe, expect, it } from 'vitest';
import { draftIn } from './classifier';
import { resolveModel } from './choice';
import { languageModelFor, readBeforeRouting } from './languageModel';
import { detectedTagFor } from './languages';

const SERVED = ['mistral-large-2610', 'yoruba-model'];
const MAP = { yor: 'yoruba-model' };
const YORUBA = 'Báwo ni mo ṣe lè se ọbẹ̀ ẹ̀fọ́ rírò fún ìdílé mi?';

describe('a self-host that names a model for a language (roles.languages)', () => {
	it('Auto sends a message in that language there, over a catalogued model it could rank', () => {
		const r = resolveModel('auto', YORUBA, SERVED, { analysis: draftIn('yor'), languageModels: MAP });
		expect(r.modelId).toBe('yoruba-model');
		expect(r.route).toBeUndefined();
	});

	it('Auto routes any other language as it would without the map', () => {
		const opts = { analysis: draftIn('eng') };
		expect(resolveModel('auto', 'hello', SERVED, { ...opts, languageModels: MAP }).modelId).toBe(
			resolveModel('auto', 'hello', SERVED, opts).modelId
		);
	});

	it('a model the person picked wins over the map', () => {
		const picked = resolveModel('mistral-large-4', YORUBA, SERVED, { analysis: draftIn('yor'), languageModels: MAP });
		expect(picked.modelId).not.toBe('yoruba-model');
	});

	it('a language that is only a guess goes to no model', () => {
		expect(languageModelFor(draftIn('yor', 'M', 0.3), MAP, SERVED)).toBeUndefined();
		expect(languageModelFor(draftIn('und'), MAP, SERVED)).toBeUndefined();
	});

	it('a busy or unserved model is left out, so Auto chooses as usual', () => {
		expect(languageModelFor(draftIn('yor'), MAP, SERVED, { busy: ['yoruba-model'] })).toBeUndefined();
		expect(languageModelFor(draftIn('yor'), MAP, ['mistral-large-2610'])).toBeUndefined();
	});

	it('a dialect follows its language, unless it is named itself', () => {
		expect(languageModelFor(draftIn('por-BR'), { por: 'a' }, ['a', 'b'])).toBe('a');
		expect(languageModelFor(draftIn('por-BR'), { por: 'a', 'por-BR': 'b' }, ['a', 'b'])).toBe('b');
	});

	it('a message sent before the composer read it is read in full, so Yoruba pasted and sent at once is found', async () => {
		const read = await readBeforeRouting(YORUBA, undefined, MAP);
		expect(languageModelFor(read!, MAP, SERVED)).toBe('yoruba-model');
		expect(readBeforeRouting(YORUBA, undefined, {})).toBeUndefined();
	});

	it('accepts the codes a person writes, and refuses one that is not a three-letter code', () => {
		expect(['yo', 'YOR', 'pt-br', 'cat-Valencia', 'ara'].map(detectedTagFor)).toEqual(['yor', 'yor', 'por-BR', 'cat-valencia', 'arb']);
		expect(['ha', 'Yoruba', 'und', ''].filter(detectedTagFor)).toEqual([]);
	});
});
