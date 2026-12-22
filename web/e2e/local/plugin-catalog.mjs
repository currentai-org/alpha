// The plugin catalog plugins.spec.ts installs from, served on PLUGIN_CATALOG_PORT: the committed starter
// catalog, unchanged, with three entries added. Two connect to servers the app answers in-process under a
// fault (src/lib/chat/server/mcp/oauthE2eStub.ts and e2eStub.ts), so a spec can sign in to one and be
// asked before the other changes something. The third breaks a rule, so the page has one to leave out.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const starter = JSON.parse(
	readFileSync(new URL('../../config/plugin-catalog.json', import.meta.url), 'utf8')
);

function connector(id, displayName, url, auth, hosts = [new URL(url).host]) {
	return {
		id,
		version: '0.1.0',
		displayName,
		description: `A test connector: ${displayName}.`,
		publisher: { name: 'Alpha tests' },
		categories: ['Test'],
		permissions: [{ id: 'network', hosts, reason: `Connects to ${displayName}.` }],
		skills: [],
		mcpServers: [{ name: id, displayName, transport: 'streamable-http', url, auth }]
	};
}

const catalog = {
	...starter,
	plugins: [
		...starter.plugins,
		connector('team-notes', 'Team Notes', 'https://mcp-oauth.e2e.invalid/mcp', 'oauth'),
		connector('test-settings', 'Test Settings', 'https://mcp-stub.e2e.invalid/mcp', 'none'),
		connector('undeclared', 'Undeclared', 'https://elsewhere.example/mcp', 'none', [
			'declared.example'
		])
	]
};

createServer((_req, res) => {
	res.setHeader('content-type', 'application/json');
	res.end(JSON.stringify(catalog));
}).listen(Number(process.env.PLUGIN_CATALOG_PORT || 4020), '127.0.0.1');
