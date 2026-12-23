// `import source from './view.ts?mcp-app'`: the module and everything it imports as one classic script, with
// its CSS beside it, as strings. An MCP App's page has to carry all its code inline, since it runs under a
// policy that loads nothing, and this keeps the page's source ordinary modules that share Alpha's own.
import { resolve } from 'node:path';
import Icons from 'unplugin-icons/vite';
import { build, type Plugin, type Rollup } from 'vite';

const QUERY = '?mcp-app';

export function mcpAppViews(): Plugin {
	return {
		name: 'mcp-app-views',
		enforce: 'pre',
		async resolveId(source, importer) {
			if (!source.endsWith(QUERY)) return null;
			const file = await this.resolve(source.slice(0, -QUERY.length), importer, { skipSelf: true });
			return file ? `\0${file.id}${QUERY}.js` : null;
		},
		async load(id) {
			if (!id.startsWith('\0') || !id.endsWith(`${QUERY}.js`)) return null;
			const entry = id.slice(1, -`${QUERY}.js`.length);
			const built = (await build({
				configFile: false,
				envFile: false,
				publicDir: false,
				logLevel: 'error',
				// Its own mode, not the outer build's: the view never reads the environment.
				define: { 'process.env.NODE_ENV': '"production"' },
				// Icons as SVG text; fonts and anything else a view's CSS names become data: URIs in lib mode.
				plugins: [Icons({ compiler: 'raw' })],
				resolve: { alias: { $lib: resolve('src/lib') } },
				build: {
					write: false,
					minify: true,
					target: 'es2022',
					lib: { entry, formats: ['iife'], name: 'McpApp' }
				}
			})) as Rollup.RollupOutput[];
			const output = built.flatMap((b) => b.output);
			const script = output.find((o) => o.type === 'chunk');
			const css = output.find((o) => o.type === 'asset' && o.fileName.endsWith('.css'));
			if (!script || script.type !== 'chunk')
				throw new Error(`mcp-app-views: no script for ${entry}`);
			for (const file of script.moduleIds) if (!file.startsWith('\0')) this.addWatchFile(file);
			return [
				`export const script = ${JSON.stringify(script.code)};`,
				`export const css = ${JSON.stringify(css?.type === 'asset' ? String(css.source) : '')};`
			].join('\n');
		}
	};
}
