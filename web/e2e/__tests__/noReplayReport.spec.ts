import { describe, expect, it } from 'vitest';
import { markdown, summarize } from '../noReplayReport.mjs';

const spec = (file: string, title: string, status: string) => ({
	file,
	title,
	tests: [{ status }]
});
const report = (...specs: ReturnType<typeof spec>[]) => ({
	suites: [{ file: 'scenarios', suites: specs.map((s) => ({ file: s.file, specs: [s] })) }]
});
const failure = (file: string, title: string, gateway: string | null) => ({
	file: `e2e/scenarios/${file}`,
	title: `chromium › ${file} › ${title}`,
	gateway
});

describe('the no-replay run report', () => {
	it("is green when every failure was the model host's, and lists them apart", () => {
		const s = summarize(
			report(
				spec('memory-notes.spec.ts', 'keeps a note', 'expected'),
				spec('past-chat-search.spec.ts', 'finds a past chat', 'unexpected')
			),
			{ failures: [failure('past-chat-search.spec.ts', 'finds a past chat', 'gateway-429')] }
		);
		expect(s.red).toBe(false);
		expect(s.rows.find((r) => r.spec === 'past-chat-search.spec.ts')?.gateway).toEqual([
			'finds a past chat (gateway-429)'
		]);
		expect(markdown(s)).toMatch(/^GREEN with 1 failure/);
	});

	it('is red on a failure of ours', () => {
		const s = summarize(
			report(
				spec('memory-notes.spec.ts', 'keeps a note', 'expected'),
				spec('report-a-problem.spec.ts', 'sends a report', 'unexpected')
			),
			{ failures: [failure('report-a-problem.spec.ts', 'sends a report', null)] }
		);
		expect(s.red).toBe(true);
		expect(s.product).toBe(1);
	});

	it('counts a failure the outcomes file does not name as ours', () => {
		const s = summarize(
			report(
				spec('memory-notes.spec.ts', 'keeps a note', 'expected'),
				spec('one-chat-sandbox.spec.ts', 'runs code', 'unexpected')
			),
			null
		);
		expect(s.red).toBe(true);
	});

	it('is red when nothing passed, even if the host caused every failure', () => {
		const s = summarize(
			report(spec('past-chat-search.spec.ts', 'finds a past chat', 'unexpected')),
			{
				failures: [failure('past-chat-search.spec.ts', 'finds a past chat', 'gateway-504')]
			}
		);
		expect(s.red).toBe(true);
		expect(markdown(s)).toMatch(/^RED: no test passed/);
	});

	it('leaves the sign-in setup out of the rows', () => {
		const s = summarize(
			report(
				spec('auth.setup.ts', 'sign in', 'expected'),
				spec('memory-notes.spec.ts', 'keeps a note', 'expected')
			),
			{ failures: [] }
		);
		expect(s.rows.map((r) => r.spec)).toEqual(['memory-notes.spec.ts']);
	});
});
