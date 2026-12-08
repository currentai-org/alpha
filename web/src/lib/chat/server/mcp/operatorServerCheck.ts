// What /admin → MCP servers accepts as a new server for everyone: the same name and URL rules an MCP_SERVERS
// entry is held to (servers.ts), checked before saving so the admin sees why, rather than a saved entry the
// parser then drops with only a log line.
import { isValidUrl } from "$lib/chat/server/urlSafety";
import { NAME_RE } from "./servers";

/** Names a turn reserves as a tool prefix whatever the list holds: the code sandbox and Google. The env's
 *  Datasette, when DATASETTE_MCP_URL is set, arrives in `taken` with the rest of the configured servers. */
const RESERVED_SERVER_NAMES = ["sandbox", "google"] as const;

type OperatorServerInput = { name: string; url: string; guests: boolean };

export function checkOperatorServer(
	form: { name: unknown; url: unknown; guests: unknown },
	taken: string[]
): { ok: true; entry: OperatorServerInput } | { ok: false; error: string } {
	const name = String(form.name ?? "").trim();
	const url = String(form.url ?? "").trim();
	if (!NAME_RE.test(name))
		return { ok: false, error: "The name must start with a lower-case letter and use only a-z, 0-9 and -, up to 24 characters." };
	if (taken.includes(name) || (RESERVED_SERVER_NAMES as readonly string[]).includes(name))
		return { ok: false, error: `The name ${name} is already used. Pick another.` };
	if (!isValidUrl(url)) return { ok: false, error: "The URL must be https, and not an address on this machine." };
	return { ok: true, entry: { name, url, guests: form.guests === "on" || form.guests === "true" } };
}
