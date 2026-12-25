import { describe, expect, it } from 'vitest';
import { CUSTOM_PROPERTIES_ONLY } from './no-inline-styles.js';

describe('no-inline-styles lets through a style attribute that sets only custom properties', () => {
	it.each([
		['style="--a: 1"', true],
		['style="--a:1;"', true],
		['style="--a:1; --b-c: 2;"', true],
		['style=" --a:1 ; --b:2 "', true],
		['style="color:red"', false],
		['style="--a:1;color:red"', false],
		['style="--a:1;;"', false],
		['style=""', false],
		['style="--a:"', false]
	])('%s → %s', (text, allowed) => {
		expect(CUSTOM_PROPERTIES_ONLY.test(text)).toBe(allowed);
	});

	it('checks a long attribute with no separators in linear time', () => {
		// Fifteen declarations run together and a trailing non-custom one: a pattern that can split the
		// run many ways takes seconds on this; the unambiguous one takes well under a millisecond.
		const text = `style="${'--a:b '.repeat(15)};x"`;
		const start = performance.now();
		expect(CUSTOM_PROPERTIES_ONLY.test(text)).toBe(false);
		expect(performance.now() - start).toBeLessThan(250);
	});
});
