// An optional extra header for a self-hosted model gateway: a proxy in front of the gateway can require a
// shared secret on every request. PUBLICAI_ORIGIN_SECRET is the value and PUBLICAI_ORIGIN_HOSTS the hosts
// it may be sent to; without both, nothing is sent. The hosts are a setting of their own because a base URL
// can name any provider, and the published image carries no identity file to read a gateway's host from.
// Plain JS, because the build's model list script (scripts/gen-models-snapshot.mjs) sends it too.

export const GATEWAY_SECRET_HEADER = 'x-publicai-origin-secret';

/** @typedef {{ PUBLICAI_ORIGIN_SECRET?: string, PUBLICAI_ORIGIN_HOSTS?: string }} GatewaySecretEnv */

/**
 * The secret to send with a request to `url`, or undefined. A plain http address never gets it, so it is
 * never sent in the clear.
 * @param {string | URL | undefined} url
 * @param {GatewaySecretEnv} env
 * @returns {string | undefined}
 */
export function gatewaySecretFor(url, env) {
	const secret = env.PUBLICAI_ORIGIN_SECRET?.trim();
	if (!secret) return undefined;
	const hosts = (env.PUBLICAI_ORIGIN_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase());
	try {
		const { protocol, hostname } = new URL(url ?? '');
		const host = hostname.replace(/\.$/, '');
		return protocol === 'https:' && host && hosts.includes(host) ? secret : undefined;
	} catch {
		return undefined;
	}
}

/**
 * An undici interceptor that adds the header. It works on the connection, not on fetch's own headers, for
 * two reasons: each hop of a redirect is decided by that hop's address, so the secret never follows a
 * redirect to another host, and no caller holds the value to log or show.
 * @param {() => GatewaySecretEnv} env
 * @returns {import('undici').Dispatcher.DispatcherComposeInterceptor}
 */
export function gatewaySecretInterceptor(env) {
	return (dispatch) => (opts, handler) => {
		const secret = gatewaySecretFor(opts.origin, env());
		if (!secret) return dispatch(opts, handler);
		const given = opts.headers ?? {};
		const headers = Array.isArray(given)
			? [...given, GATEWAY_SECRET_HEADER, secret]
			: { ...(Symbol.iterator in given ? Object.fromEntries(given) : given), [GATEWAY_SECRET_HEADER]: secret };
		return dispatch({ ...opts, headers }, handler);
	};
}
