// The plugin catalog plugins.spec.ts installs from, served on PLUGIN_CATALOG_PORT: a small version 2
// catalog written from its contract, an index beside one file per plugin. It holds the committed starter
// catalog's two plugins and made-up ones that each vary one thing: a long name, no icon, an icon that is
// missing, each way to sign in, many skills, and part of a plugin that doesn't work here. Two connect to servers
// the app answers in-process under a fault (src/lib/chat/server/mcp/oauthE2eStub.ts and e2eStub.ts), so a
// spec can sign in to one and be asked before the other changes something. `undeclared` breaks a rule, so
// the page has one to leave out, and `swapped` has a file its index doesn't vouch for.
//
// PLUGIN_CATALOG_SIZE=2500 adds made-up plugins up to that many, to see how the pages hold up.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const starter = JSON.parse(
	readFileSync(new URL('../../config/plugin-catalog.json', import.meta.url), 'utf8')
);
const [grant, notion] = starter.plugins;

const categories = [
	{ id: 'writing', title: 'Writing' },
	{ id: 'research', title: 'Research' },
	{ id: 'productivity', title: 'Productivity' },
	{ id: 'data', title: 'Data and analysis' },
	{ id: 'design', title: 'Design' },
	{ id: 'development', title: 'Development' },
	{ id: 'community', title: 'Community' }
];

/** A plain mark on a tile, so no real service's logo is drawn. */
const mark = (fill, shape) =>
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="${fill}"/><g fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">${shape}</g></svg>`;
const SHAPES = [
	'<path d="M28 30h40M28 48h40M28 66h24"/>',
	'<circle cx="43" cy="43" r="17"/><path d="m56 56 14 14"/>',
	'<path d="M26 68V50M42 68V30M58 68V42M74 68V24"/>',
	'<path d="M48 22 74 48 48 74 22 48z"/>',
	'<path d="m34 34-14 14 14 14M62 34l14 14-14 14"/>',
	'<path d="M26 34h44v32H26zM26 46h44"/>',
	'<circle cx="48" cy="48" r="24"/><path d="M48 34v14l10 8"/>',
	'<path d="M24 60c8-28 16-28 24-12s16 16 24-12"/>'
];
const FILLS = [
	'#1f6f5c',
	'#3b4cca',
	'#b4532a',
	'#7a3e9d',
	'#0f6a8b',
	'#8a6d1b',
	'#a3324e',
	'#2f2f38'
];

const skill = (name, description, instructions) => ({
	name,
	description,
	instructions:
		instructions ??
		`${description}\n\n1. Ask for anything you need and don't have.\n2. Do the work in plain words.\n3. Mark what you could not check with [NEEDS INPUT].`
});
const server = (name, displayName, url, auth) => ({
	name,
	displayName,
	transport: 'streamable-http',
	url,
	auth
});

let drawn = 0;
/** A plugin's whole description, with what its index row adds under `row`. */
function plugin(id, displayName, description, { skills = [], servers = [], row = {}, ...over }) {
	const n = drawn++;
	return {
		row: { icon: mark(FILLS[n % FILLS.length], SHAPES[n % SHAPES.length]), from: 'claude', ...row },
		plugin: {
			id,
			version: '1.2.0',
			displayName,
			description,
			publisher: { name: `${displayName.split(' ')[0]} Works`, url: `https://${id}.example` },
			license: 'MIT',
			categories: ['productivity'],
			permissions: [
				...(skills.length
					? [{ id: 'instructions', reason: 'Its skills tell the model how to do the work.' }]
					: []),
				...(servers.length
					? [
							{
								id: 'network',
								hosts: [...new Set(servers.map((s) => new URL(s.url).host))],
								reason: `Looks things up in ${servers.map((s) => s.displayName).join(' and ')}.`
							}
						]
					: []),
				...(servers.some((s) => s.auth !== 'none')
					? [{ id: 'account', reason: 'Uses what your own account can see.' }]
					: [])
			],
			skills,
			mcpServers: servers,
			...over
		}
	};
}

const entries = [
	{
		row: { icon: mark('#2f2f38', SHAPES[5]), from: 'claude' },
		plugin: { ...notion, categories: ['productivity', 'writing'] }
	},
	{
		row: { icon: mark('#b4532a', SHAPES[0]), from: 'current-ai' },
		plugin: { ...grant, categories: ['writing', 'community'] }
	},
	plugin(
		'research-kitchen',
		'Research Kitchen',
		'Turn a loose question into a plan, sources you can check and a brief people will read.',
		{
			categories: ['research', 'writing'],
			longDescription:
				'Start with a question and leave with something you can hand over.\n\nPlan the work, compare what sources say, keep track of what is still uncertain and write it up for the people who need it. Use one skill on its own, or go from the first to the last.',
			publisher: { name: 'Research Kitchen', url: 'https://research-kitchen.example' },
			attribution: {
				text: 'Skill text by Research Kitchen, from its public handbook, used under a sample licence.',
				sourceUrl: 'https://code.example/research-kitchen',
				licenseFiles: ['licenses/sample.txt']
			},
			skills: [
				skill('plan-research', 'Break a question into parts and say what would answer each one.'),
				skill('compare-sources', 'Set sources side by side and show where they disagree.'),
				skill('check-claims', 'List the claims in a text and what supports each one.'),
				skill('interview-guide', 'Write open questions for a conversation with an expert.'),
				skill('evidence-table', 'Put findings in a table with their source and strength.'),
				skill('write-brief', 'Write a one-page brief that leads with the answer.'),
				skill('plain-summary', 'Explain a study to someone outside the field.'),
				skill('next-questions', 'Say what is still unknown and what to look at next.')
			]
		}
	),
	plugin('team-notes', 'Team Notes', 'Find and read the notes your team already wrote.', {
		row: { from: 'cursor', signIn: 'ready' },
		servers: [server('team-notes', 'Team Notes', 'https://mcp-oauth.e2e.invalid/mcp', 'oauth')]
	}),
	plugin('test-settings', 'Test Settings', 'Read and change settings on a test server.', {
		row: { from: 'mcp-registry' },
		categories: ['development'],
		license: null,
		servers: [server('test-settings', 'Test Settings', 'https://mcp-stub.e2e.invalid/mcp', 'none')]
	}),
	plugin('ledger-desk', 'Ledger Desk', 'Ask about invoices, budgets and what is still unpaid.', {
		row: { from: 'mcp-registry', signIn: 'unverified' },
		categories: ['data'],
		servers: [server('ledger-desk', 'Ledger Desk', 'https://mcp.ledger-desk.example/mcp', 'bearer')]
	}),
	plugin(
		'signal-watch',
		'Signal Watch',
		'See which services are slow or down before you ask why.',
		{
			row: { from: 'mcp-registry' },
			categories: ['development', 'data'],
			license: null,
			servers: [
				server('signal-watch', 'Signal Watch', 'https://mcp.signal-watch.example/mcp', 'unknown')
			]
		}
	),
	plugin(
		'open-city-data',
		'Open City Data',
		'Look up budgets, permits and transit from public city records.',
		{
			row: { from: 'current-ai' },
			categories: ['data', 'research', 'community'],
			license: 'CC-BY-4.0',
			skills: [skill('city-brief', 'Answer a question about a city from its own open records.')],
			servers: [
				server('open-city-data', 'Open City Data', 'https://mcp.open-city-data.example/mcp', 'none')
			]
		}
	),
	plugin('case-files', 'Case Files', 'Find a case, its history and who is waiting on what.', {
		row: {
			from: 'claude',
			signIn: 'likely-blocked',
			signInNote: 'Case Files only accepts sign-ins from apps it has approved.'
		},
		categories: ['productivity'],
		servers: [server('case-files', 'Case Files', 'https://mcp.case-files.example/mcp', 'oauth')]
	}),
	plugin(
		'release-captain',
		'Release Captain',
		'Write release notes and a rollout plan from a list of changes.',
		{
			row: {
				from: 'cursor',
				compatibility: 'partial',
				compatibilityNotes: [
					'Its commands run scripts on your computer, which this app doesn’t do. The two skills work.'
				]
			},
			categories: ['development', 'writing'],
			license: 'Apache-2.0',
			skills: [
				skill('release-notes', 'Turn a list of changes into notes people can use.'),
				skill('rollout-plan', 'Plan a release in steps, each with a way back.')
			]
		}
	),
	plugin(
		'international-humanitarian-field-reporting-and-translation-toolkit',
		'International Humanitarian Field Reporting and Translation Toolkit',
		'Situation reports, interview notes and plain-language translations for teams who work in several languages, often with little time and a poor connection, and who need the same facts to survive every handover.',
		{
			row: { from: 'claude' },
			categories: ['community', 'writing', 'research'],
			publisher: {
				name: 'The Cooperative Network for Field Documentation and Community Language Access',
				url: 'https://field-reporting.example'
			},
			skills: [
				skill('situation-report', 'Write a situation report from rough notes.'),
				skill('translate-for-the-field', 'Translate and keep names, places and numbers exact.')
			]
		}
	),
	plugin('meeting-minutes', 'Meeting Minutes', 'Notes in, decisions and who does what out.', {
		row: { icon: null, from: 'cursor' },
		skills: [skill('minutes', 'Turn rough notes into decisions, owners and dates.')]
	}),
	plugin(
		'color-check',
		'Color Check',
		'Check a palette for contrast and suggest fixes that keep its feel.',
		{
			row: { icon: 'missing' },
			categories: ['design'],
			skills: [skill('contrast', 'Check pairs of colours against the contrast rules.')]
		}
	),
	plugin(
		'layout-critic',
		'Layout Critic',
		'A second pair of eyes on a screen: hierarchy, spacing and words.',
		{
			categories: ['design'],
			skills: [
				skill('critique', 'Say what works on a screen, what gets in the way and what to try.'),
				skill('microcopy', 'Rewrite buttons, errors and empty states in plain words.')
			]
		}
	),
	plugin(
		'lesson-studio',
		'Lesson Studio',
		'Plan a lesson, its activities and a fair way to check what stuck.',
		{
			row: { from: 'current-ai' },
			categories: ['community', 'writing'],
			license: 'CC-BY-SA-4.0',
			skills: [
				skill('lesson-plan', 'Plan a lesson around one thing learners should be able to do.'),
				skill('rubric', 'Write a rubric learners can understand.')
			]
		}
	),
	plugin(
		'survey-reader',
		'Survey Reader',
		'Find the themes in open answers without losing the odd one out.',
		{
			categories: ['data', 'research'],
			skills: [skill('themes', 'Group open answers into themes, with quotes and counts.')]
		}
	),
	plugin('swapped', 'Swapped', 'A test plugin whose file is not the one its catalog lists.', {
		row: { from: 'mcp-registry', swapped: true },
		categories: ['development'],
		skills: [skill('swapped', 'Never installed.')]
	})
];

const size = Number(process.env.PLUGIN_CATALOG_SIZE || 0);
const WORDS = [
	'Atlas',
	'Beacon',
	'Cedar',
	'Delta',
	'Ember',
	'Fjord',
	'Grove',
	'Harbor',
	'Iris',
	'Juniper'
];
const JOBS = [
	'Tasks',
	'Notes',
	'Reports',
	'Search',
	'Charts',
	'Forms',
	'Maps',
	'Contracts',
	'Inbox',
	'Tests'
];
for (let i = entries.length; i < size; i++) {
	const name = `${WORDS[i % 10]} ${JOBS[Math.floor(i / 10) % 10]} ${Math.floor(i / 100) + 1}`;
	const service = i % 3 === 0;
	entries.push(
		plugin(
			`made-up-${i}`,
			name,
			`A made-up plugin for ${JOBS[Math.floor(i / 10) % 10].toLowerCase()}.`,
			{
				row: {
					from: ['claude', 'cursor', 'mcp-registry'][i % 3],
					...(i % 7 ? {} : { icon: null })
				},
				categories: [categories[i % categories.length].id],
				...(service
					? { servers: [server(`made-up-${i}`, name, `https://mcp-${i}.example/mcp`, 'oauth')] }
					: { skills: [skill(`made-up-${i}`, `Does a made-up job, number ${i}.`)] })
			}
		)
	);
}

/** Every file, by its path beside the index. */
const files = new Map([
	[
		'licenses/sample.txt',
		{ type: 'text/plain', body: 'Sample licence\n\nUse this made-up text for tests.\n' }
	]
]);
const plugins = entries.map(({ row: { icon, from, swapped, ...row }, plugin: p }) => {
	const detail = `plugins/${p.id}.json`;
	const text = JSON.stringify({ schemaVersion: 2, plugin: p });
	files.set(detail, { type: 'application/json', body: text });
	if (icon && icon !== 'missing')
		files.set(`icons/${p.id}.svg`, { type: 'image/svg+xml', body: icon });
	const listed = swapped ? `${text} ` : text;
	return {
		id: p.id,
		version: p.version,
		displayName: p.displayName,
		description: p.description,
		publisher: p.publisher,
		license: p.license ?? null,
		categories: p.categories,
		icon: icon ? `icons/${p.id}.svg` : null,
		accentColor: null,
		provides: [
			...(p.skills.length ? ['skills'] : []),
			...(p.mcpServers.length ? ['connectors'] : [])
		],
		source: {
			marketplace: from,
			url: `https://marketplace.example/${from}/${p.id}`,
			repo: from === 'mcp-registry' ? null : `https://code.example/${p.id}`,
			commit: from === 'mcp-registry' ? null : createHash('sha1').update(p.id).digest('hex')
		},
		compatibility: 'full',
		compatibilityNotes: [],
		detail,
		detailSha256: createHash('sha256').update(listed).digest('hex'),
		...row
	};
});
plugins.push({ ...plugins[0], id: 'undeclared', detail: '../elsewhere.json' });

const index = {
	schemaVersion: 2,
	name: 'alpha-test-catalog',
	displayName: 'the sample catalog',
	description: 'Sample plugins for tests.',
	generatedAt: '2026-12-23T00:00:00Z',
	categories,
	sections: [
		{
			id: 'editors-choice',
			title: 'Editor’s Choice',
			style: 'hero',
			pluginIds: ['research-kitchen', 'notion', 'open-city-data']
		},
		{
			id: 'get-writing',
			title: 'Get it written',
			subtitle: 'From a blank page to something you can send',
			style: 'shelf',
			pluginIds: [
				'grant-writer',
				'meeting-minutes',
				'release-captain',
				'lesson-studio',
				'research-kitchen',
				'international-humanitarian-field-reporting-and-translation-toolkit',
				'layout-critic'
			]
		},
		{
			id: 'connect-your-work',
			title: 'Bring your work in',
			subtitle: 'Services chat can look things up in',
			style: 'shelf',
			pluginIds: [
				'team-notes',
				'notion',
				'ledger-desk',
				'signal-watch',
				'test-settings',
				'open-city-data'
			]
		},
		{
			id: 'make-sense',
			title: 'Make sense of it',
			subtitle: 'Data, evidence and a critical eye',
			style: 'shelf',
			pluginIds: [
				'survey-reader',
				'open-city-data',
				'color-check',
				'layout-critic',
				'research-kitchen'
			]
		}
	],
	plugins
};
files.set('catalog.json', { type: 'application/json', body: JSON.stringify(index) });

createServer((req, res) => {
	const file = files.get(decodeURIComponent(new URL(req.url, 'http://catalog').pathname.slice(1)));
	res.statusCode = file ? 200 : 404;
	res.setHeader('content-type', file?.type ?? 'text/plain');
	res.end(file?.body ?? 'not found');
}).listen(Number(process.env.PLUGIN_CATALOG_PORT || 4020), '127.0.0.1');
