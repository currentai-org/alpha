// What is taken out of the URLs in usage events, in the browser (analytics.ts) and on the server
// (chat/server/errorTracking.ts). No imports, so both can load it.

// PostHog keeps events for years and can't be told to shorten that, while "Forget
// everything" deletes the conversation itself. So no event may carry a conversation id: every
// URL-shaped property ($current_url, $pathname, $referrer, $prev_pageview_*, $initial_* in
// $set_once) has the id segment of the routes below replaced with ":id". The pattern matches
// our own route shapes only, never free text. The walk descends into nested objects and arrays,
// because `$web_vitals_*_event` carries its own `$current_url` and `navigationURL` one level down.
// On the chat surface the same routes live at the root (`/conversation/<id>`), and a site
// event's `$referrer` can name one from alpha. So the shape matches either form on BOTH surfaces: the
// `/chat`-prefixed one anywhere, as before, and the root one only where a URL's path begins — the
// whole string (a `$pathname`) or straight after `//host` — never mid-path or in free text.
const ROUTE_ID =
	/((?:\/chat|^|\/\/[^/?#\s]+)\/(?:conversation|admin\/reports|workspace\/accept)\/)[^/?#\s]+/g;

// A query string can hold what someone typed (`?q=`, `?prompt=`), so a URL is sent without it, except for
// the parameters that say where a visit came from. Only a value that is itself a URL or a path is cut.
const URL_WITH_QUERY = /^((?:https?:\/\/|\/)[^?#\s]*)\?([^#\s]*)/;
const ARRIVAL_PARAM = /^(?:utm_[a-z]+|source|ref)=/;

function withoutQuery(value: string): string {
	return value.replace(URL_WITH_QUERY, (_, page: string, query: string) => {
		const kept = query.split('&').filter((param) => ARRIVAL_PARAM.test(param));
		return kept.length > 0 ? `${page}?${kept.join('&')}` : page;
	});
}

function scrubValue(value: unknown): unknown {
	if (typeof value === 'string') return withoutQuery(value).replace(ROUTE_ID, '$1:id');
	if (Array.isArray(value)) return value.map(scrubValue);
	if (value && Object.getPrototypeOf(value) === Object.prototype) {
		return scrubBag(value as Record<string, unknown>);
	}
	return value;
}

function scrubBag<T extends Record<string, unknown> | undefined>(bag: T): T {
	if (!bag) return bag;
	return Object.fromEntries(
		Object.entries(bag).map(([key, value]) => [key, scrubValue(value)])
	) as T;
}

export function scrubUrls<
	E extends {
		properties?: Record<string, unknown>;
		$set?: Record<string, unknown>;
		$set_once?: Record<string, unknown>;
	}
>(event: E): E {
	return {
		...event,
		properties: scrubBag(event.properties),
		$set: scrubBag(event.$set),
		$set_once: scrubBag(event.$set_once)
	};
}
