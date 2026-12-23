import { describe, expect, it } from 'vitest';
import { hostLook } from './hostStyles';

describe('the look every app is given', () => {
	it("names the system's fonts, never Alpha's own", () => {
		document.documentElement.style.setProperty('--ds-font-sans', '"Plus Jakarta Sans", sans-serif');
		document.documentElement.style.setProperty('--ds-font-mono', '"DM Mono", monospace');
		const { variables } = hostLook(document.body);
		expect(variables['--font-sans']).toBe('system-ui, sans-serif');
		expect(JSON.stringify(variables)).not.toMatch(/Jakarta|DM Mono/);
	});
});
