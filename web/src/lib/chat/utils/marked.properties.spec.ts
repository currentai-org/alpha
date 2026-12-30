import * as fc from 'fast-check';
import { parseDocument } from 'htmlparser2';
import { describe, expect, test } from 'vitest';
import { processBlocksSync } from './marked';
import { sanitizeHref } from './safeHref';

// The examples in marked.spec.ts each hold one link shape to the allowlist. These generate the answer,
// its citations and the point the stream was cut at, so a renderer path nobody wrote an example for
// still has to pass. The seed is fixed so a pull request never fails on input it did not change; to
// explore, run with FC_SEED set to another number and FC_RUNS to a larger one.
const parameters = (numRuns: number) => ({
	seed: Number(process.env.FC_SEED) || 20261223,
	numRuns: Number(process.env.FC_RUNS) || numRuns
});

const PAGE = 'https://chat.example/c/1';
const LINK_SCHEMES = ['http:', 'https:', 'mailto:'];

/** The scheme a browser would follow, read by the URL parser and not by the code under test. */
function followed(url: string): string | null {
	try {
		return new URL(url, PAGE).protocol;
	} catch {
		return null; // a browser follows nothing here either
	}
}

type Node = ReturnType<typeof parseDocument>['children'][number];

function elements(nodes: Node[]): { name: string; attribs: Record<string, string> }[] {
	return nodes.flatMap((node) =>
		'attribs' in node ? [node, ...elements(node.children)] : 'children' in node ? elements(node.children) : []
	);
}

type Source = { title: string; link: string };

function render(markdown: string, sources: Source[], streaming: boolean): string {
	return processBlocksSync(markdown, sources, streaming)
		.flatMap((block) => block.tokens)
		.map((token) => (token.type === 'text' ? String(token.html) : ''))
		.join('');
}

function refusedLinks(html: string): string[] {
	return elements(parseDocument(html).children).flatMap(({ name, attribs }) =>
		['href', 'xlink:href', 'action', 'formaction'].flatMap((attribute) => {
			const scheme = attribute in attribs ? followed(attribs[attribute]) : null;
			return scheme === null || LINK_SCHEMES.includes(scheme)
				? []
				: [`<${name} ${attribute}="${attribs[attribute]}">`];
		})
	);
}

/** Players still open at the end, or open when a player around them closes. A close with no open is ignored, as browsers do. */
function unclosedPlayers(html: string): string[] {
	const open: string[] = [];
	const unclosed: string[] = [];
	for (const [, slash, tag] of html.matchAll(/<(\/?)(video|audio)\b[^>]*>/gi)) {
		const name = tag.toLowerCase();
		if (!slash) open.push(name);
		else if (open.includes(name)) unclosed.push(...open.splice(open.lastIndexOf(name)).slice(1));
	}
	return [...unclosed, ...open];
}

const scheme = fc.constantFrom(
	'https:',
	'http:',
	'mailto:',
	'javascript:',
	'JaVaScRiPt:',
	'java\tscript:',
	'java\nscript:',
	'\u0001javascript:',
	' javascript:',
	'javascript&#58;',
	'javascript&colon;',
	'&#106;avascript:',
	'java&Tab;script:',
	'javascript%3A',
	'vbscript:',
	'data:text/html,',
	'data:image/svg+xml,',
	'data:image/png;base64,',
	'blob:',
	'file:',
	'tel:',
	'unverified:',
	'x-app+1.0-:',
	''
);
const rest = fc.constantFrom(
	'//example.com/a',
	'//example.com/a.mp4',
	'//example.com/a.mp3',
	'//example.com/a_(b)?c=1&d=2',
	'alert(1)',
	'<script>alert(1)</script>',
	'"onmouseover="alert(1)',
	'a@example.com',
	'#top',
	''
);
const url = fc.tuple(scheme, rest).map((parts) => parts.join(''));
const words = fc.constantFrom('text', 'two words', '**bold**', '`code`', 'a [b] c', '<b>x</b>', '');

const piece = fc.oneof(
	fc.tuple(words, url).map(([text, href]) => `[${text}](${href})`),
	fc.tuple(words, url).map(([text, href]) => `[${text}](<${href}> "a title")`),
	fc.tuple(words, url).map(([text, href]) => `[${text}][ref]\n\n[ref]: ${href}\n`),
	fc.tuple(words, url).map(([text, href]) => `![${text}](${href})`),
	fc.tuple(url, url).map(([src, href]) => `[![image](${src})](${href})`),
	url.map((href) => `<${href}>`),
	url,
	fc.tuple(words, url).map(([text, href]) => `<a href="${href}">${text}</a>`),
	fc
		.tuple(fc.constantFrom('video', 'audio'), url, words, fc.boolean())
		.map(([tag, src, text, closed]) => `<${tag} src="${src}" controls>${text}${closed ? `</${tag}>` : ''}`),
	fc
		.tuple(fc.constantFrom('video', 'audio'), url, fc.boolean())
		.map(([tag, src, closed]) => `<${tag}><source src="${src}">${closed ? `</${tag}>` : ''}`),
	fc.constantFrom('[1]', '[2]', '[1][2]', '[1, 2]', '[^1]', '^[1]', '[9]'),
	fc.constantFrom('</video>', '</audio>', '```js\nlet a;\n```\n', '$x^2$', '| a | b |\n|---|---|\n| 1 | [1] |\n'),
	words,
	fc.string({ unit: fc.constantFrom(...'[]()<>!*_`$\\"\'&:/# \n-|^~1a'), maxLength: 12 })
);
const joint = fc.constantFrom('', ' ', '\n', '\n\n', '\n- ', '\n> ', '\n# ');
const answer = (maxLength: number) =>
	fc
		.array(fc.tuple(joint, piece), { minLength: 1, maxLength })
		.map((parts) => parts.flat().join(''));
const sources = fc.array(
	url.map((link) => ({ title: 'A source', link })),
	{ maxLength: 2 }
);

describe('every link in a rendered answer', () => {
	test('opens http, https or mailto, whatever the answer and its citations hold', async () => {
		await fc.assert(
			fc.property(answer(6), sources, (markdown, cited) => {
				const html = render(markdown, cited, false);
				expect(refusedLinks(html)).toEqual([]);
				expect(unclosedPlayers(html)).toEqual([]);
			}),
			parameters(1500)
		);
	});

	test('keeps to that at every point a streamed answer can be cut', async () => {
		await fc.assert(
			fc.property(answer(3), sources, (markdown, cited) => {
				for (let end = 1; end <= markdown.length; end++) {
					const html = render(markdown.slice(0, end), cited, true);
					expect(refusedLinks(html), `cut after ${end}`).toEqual([]);
					expect(unclosedPlayers(html), `cut after ${end}`).toEqual([]);
				}
			}),
			parameters(150)
		);
	});

	test('a citation is a link only when its source has an allowed scheme', async () => {
		let linked = 0;
		await fc.assert(
			fc.property(url, (link) => {
				const html = render('A claim [1].', [{ title: 'A source', link }], false);
				expect(refusedLinks(html)).toEqual([]);
				expect(html).toMatch(/\[(1|A source)\]/);
				if (html.includes('<a ')) linked++;
			}),
			parameters(300)
		);
		expect(linked, 'no citation was ever a link, so this tested nothing').toBeGreaterThan(0);
	});

	test('a URL the allowlist returns is one the browser reads the same way', async () => {
		await fc.assert(
			fc.property(fc.oneof(url, fc.string({ unit: 'binary', maxLength: 20 })), (value) => {
				const href = sanitizeHref(value);
				const opened = href === undefined ? null : followed(href);
				expect([null, ...LINK_SCHEMES]).toContain(opened);
			}),
			parameters(2000)
		);
	});
});
