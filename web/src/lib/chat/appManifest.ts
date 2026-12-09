// The installed-app manifest. Built per request so the name a phone or desktop shows under the app's
// icon is this install's product name (brand.ts), which a prebuilt image cannot know at build time.

import type { Brand } from './brand';

const ICON_SIZES = [36, 48, 72, 96, 128, 144, 192, 256, 512] as const;

/** The manifest for `brand`, opening chat home (`startUrl`), with icons under `assetPath` (e.g. `/chatui`).
 *  Icon paths are root-relative, because the manifest is served from a route, not beside the icons. */
export function appManifest(brand: Brand, startUrl: string, assetPath: string) {
	return {
		name: brand.product,
		short_name: brand.product,
		display: 'standalone',
		start_url: startUrl,
		icons: ICON_SIZES.map((n) => ({
			src: `${assetPath}/icon-${n}x${n}.png`,
			sizes: `${n}x${n}`,
			type: 'image/png'
		}))
	};
}
