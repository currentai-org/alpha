// The headers a scheduled production probe sends so a turn of its that a screen declines writes a
// safety_events row marked as the probe's, which counts of real declines leave out. The server checks
// x-probe-token against its PROBE_MARKER_TOKEN (src/lib/chat/server/probeMarker.ts). Dependency-free,
// as the probes that import it are.

/** `{ x-probe-token, x-probe-name }` when PROBE_MARKER_TOKEN is set and `base` is one of our own https
 *  hosts; otherwise nothing, and the probe's declined turns are logged like a visitor's. The host check
 *  keeps the token from going to a --base pointed anywhere else. */
export function probeMarkerHeaders(name, base, env = process.env) {
	const token = (env.PROBE_MARKER_TOKEN ?? "").trim();
	if (!token) return {};
	let url;
	try {
		url = new URL(base);
	} catch {
		return {};
	}
	const host = url.hostname.toLowerCase();
	const ours = host === "aipotluck.org" || host.endsWith(".aipotluck.org");
	return url.protocol === "https:" && ours ? { "x-probe-token": token, "x-probe-name": name } : {};
}
