import { describe, expect, it } from 'vitest';
import { languageCoverage, specialists } from './coverage';
import { languageName } from './languages';
import { LAUNCH_LANGUAGES } from '../languageData';
import { DEFAULT_ROUTING, route } from './router';
import { PICKER } from '../../../../config/picker';
import { draftIn, type DraftAnalysis } from './classifier';

const served = [...PICKER.production];
const coverageOf = (ids = served, opts: Parameters<typeof languageCoverage>[1] = {}) =>
	languageCoverage(ids, opts, languageName, LAUNCH_LANGUAGES);

const medium = (tag: string): DraftAnalysis => draftIn(tag);

describe('languageCoverage: the Languages panel names Auto’s medium-size pick per launch language', () => {
	const { strong, learning } = coverageOf();
	const all = [...strong, ...learning];

	it('names, for every launch language, the model route() would send a medium-size draft in that language to', () => {
		expect(all.map((l) => l.tag).sort()).toEqual([...LAUNCH_LANGUAGES].sort());
		for (const lang of all) {
			expect(lang.model.id, lang.tag).toBe(route(medium(lang.tag), served)?.model.id);
		}
	});

	it('does not name Apertus for English, and names Mistral Medium for Chinese, which no served model is scoped to', () => {
		expect(all.find((l) => l.tag === 'eng')?.model.id).not.toBe('apertus-70b');
		expect(all.find((l) => l.tag === 'cmn')?.model.id).toBe('mistral-medium');
	});

	it('files a language as still-learning exactly when the still-learning notice shows for Auto’s pick', () => {
		for (const lang of all) {
			const choice = route(medium(lang.tag), served)!;
			expect(lang.support).toBe(choice.scores.find((s) => s.model.id === choice.model.id)!.language);
			expect(learning.some((l) => l.tag === lang.tag), lang.tag).toBe(!!choice.gap);
			expect(lang.support >= DEFAULT_ROUTING.weakSupport).toBe(strong.some((l) => l.tag === lang.tag));
		}
	});

	it('names every launch language in words, never a bare code', () => {
		for (const l of all) expect(l.name).not.toMatch(/^[A-Z]{3}$/);
	});

	it('returns nothing (no claim of coverage) when no model is served', () => {
		expect(coverageOf([])).toEqual({ strong: [], learning: [] });
	});

	it('stops naming a busy model Auto would skip: Indonesian names SEA-LION v5, and not SEA-LION once it is busy', () => {
		// Develop's picker offers the 27B; production's offers only the 397B.
		const both = [...PICKER.develop];
		const { strong, learning } = coverageOf(both);
		expect([...strong, ...learning].find((l) => l.tag === 'ind')?.model.id).toBe('sea-lion-qwen-v5-27b');
		const skipped = coverageOf(both, { busy: ['aisingapore/Qwen-SEA-LION-v5-27B'] });
		const ind = [...skipped.strong, ...skipped.learning].find((l) => l.tag === 'ind');
		expect(ind).toBeDefined();
		expect(ind?.model.id).not.toBe('sea-lion-qwen-v5-27b');
	});
});

describe('specialists: the Languages panel shares the well-handled languages out by the model Auto picks for them', () => {
	const { strong } = coverageOf();
	const { byModel, cycle } = specialists(strong);

	it('counts every well-handled language once, against Auto’s pick for it, most first', () => {
		expect(byModel.reduce((n, g) => n + g.count, 0)).toBe(strong.length);
		for (const g of byModel) expect(g.count).toBe(strong.filter((l) => l.model.id === g.model.id).length);
		expect(byModel.map((g) => g.count)).toEqual([...byModel.map((g) => g.count)].sort((a, b) => b - a));
	});

	it('cycles through every well-handled language, taking turns across the models before repeating one', () => {
		expect(cycle.map((l) => l.tag).sort()).toEqual(strong.map((l) => l.tag).sort());
		const firstRound = cycle.slice(0, byModel.length).map((l) => l.model.id);
		expect(new Set(firstRound).size).toBe(byModel.length);
	});

	it('returns nothing to show for no languages', () => {
		expect(specialists([])).toEqual({ byModel: [], cycle: [] });
	});
});
