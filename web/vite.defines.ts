// The constants every build of web/ inlines (`define`): the app's own (vite.config.ts) and the operator
// CLIs' and worker's (vite.operator-cli.config.ts). One source, so code the worker shares with the app
// never meets a constant its build left undefined, which throws a ReferenceError at the first read.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deployEnvName, productionUrl } from './src/lib/server/runtimeEnv.js';
import { readDeploymentFile } from './config/deployment.mjs';
import { NEUTRAL_DEPLOYMENT } from './src/lib/deployment';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Copy edit mode (src/lib/i18n/copyEdit): on every build except a production one (DEPLOY_ENV, else
 *  VERCEL_ENV), imports of `$lib/paraglide/messages.js` get messagesProxy.ts, the same `m` routed through
 *  the editor. Production keeps Paraglide's module, so none of the mode's code ships there. */
export function copyEditEnabled(): boolean {
	return deployEnvName() !== 'production' && !desktopBuild();
}

/** Whether this is the desktop app's build (desktop/scripts/build-web.mjs), the only one that can run with no
 *  account (src/lib/chat/server/localRuntime.ts). Refused beside anything that marks a deployment, so
 *  the setting left in a hosted build's env fails that build instead of shipping the mode. */
export function desktopBuild(env: Record<string, string | undefined> = process.env): boolean {
	const raw = env.ALPHA_DESKTOP_BUILD?.trim() ?? '';
	if (raw === '') return false;
	if (raw !== '1') throw new Error(`ALPHA_DESKTOP_BUILD="${raw}" is not "1"`);
	const declared = deployEnvName(env)?.trim();
	if (declared || env.VERCEL?.trim())
		throw new Error(
			'ALPHA_DESKTOP_BUILD=1 builds the desktop app; it cannot be set on a deployment'
		);
	if (env.APP_SURFACE?.trim() !== 'chat' || env.ADAPTER?.trim() !== 'node')
		throw new Error('ALPHA_DESKTOP_BUILD=1 needs APP_SURFACE=chat and ADAPTER=node');
	return true;
}

/** Read when called, so a config that loads .env files first sees them. */
export function appDefines(): Record<string, string> {
	const { version } = JSON.parse(readFileSync(here('./package.json'), 'utf-8'));

	// Canonical site origin, baked in at build for absolute URLs (e.g. og:image) on prerendered pages.
	// PRODUCTION_URL, else VERCEL_PROJECT_PRODUCTION_URL, which Vercel sets on every deploy
	// (src/lib/server/runtimeEnv.js).
	const productionHost = productionUrl();
	const siteOrigin = productionHost ? `https://${productionHost}` : '';

	// Which app this build serves (src/lib/surface.ts). Deployment identity like INSTANCE, read at build
	// time so the server and client bundles agree on `base` and `reroute`. Unset is `site`; an unknown
	// value fails the build rather than guessing which app to ship.
	const raw = process.env.APP_SURFACE?.trim() ?? '';
	if (raw !== '' && raw !== 'site' && raw !== 'chat' && raw !== 'site-only') {
		throw new Error(
			`APP_SURFACE="${raw}" is not "site", "chat" or "site-only"; refusing to guess which app to build`
		);
	}
	const appSurface = raw === '' ? 'site' : raw;

	// The installation's hosts and identity (src/lib/deployment.ts), from its deployment file. A key the
	// file misspells fails the build rather than silently taking the neutral default. Unit tests read
	// config/deployment.test.json, a split site/chat installation on reserved example.test hosts, so they
	// exercise the same paths wherever they run.
	const deployment = readDeploymentFile(
		process.env.VITEST
			? { DEPLOYMENT_CONFIG: process.env.DEPLOYMENT_CONFIG || 'config/deployment.test.json' }
			: process.env
	);
	const unknown = Object.keys(deployment).filter((key) => !(key in NEUTRAL_DEPLOYMENT));
	if (unknown.length) throw new Error(`deployment file has unknown keys: ${unknown.join(', ')}`);

	return {
		__APP_VERSION__: JSON.stringify(version),
		__SITE_ORIGIN__: JSON.stringify(siteOrigin),
		__APP_SURFACE__: JSON.stringify(appSurface),
		__DEPLOYMENT__: JSON.stringify(deployment),
		__DESKTOP_BUILD__: JSON.stringify(desktopBuild()),
		__COPY_EDIT__: JSON.stringify(copyEditEnabled())
	};
}
