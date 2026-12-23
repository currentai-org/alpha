// Makes characters a reader cannot see visible in text an agent wrote, where a person decides on it:
// commands, paths, diffs, links and permission requests. A bidirectional override can show a command in a
// different order from the one it runs in, and a zero-width or tag character hides text outright.
// The protocol's security page asks clients to reveal or remove these.
// eslint-disable-next-line no-control-regex -- finding control characters is the point
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;

export function revealHidden(text: string): string {
	// A Windows line ending is ordinary; a lone carriage return can overwrite what came before it.
	return text.replace(/\r\n/g, "\n").replace(HIDDEN, (c) => `[U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`);
}

/** The host of a link and whether its name uses Punycode, which can pass for a different name. */
export function linkHost(url: string): { host: string; lookalike: boolean } | null {
	if (!URL.canParse(url)) return null;
	const { protocol, host } = new URL(url);
	if (protocol !== "https:" && protocol !== "http:") return null;
	return { host, lookalike: host.split(".").some((label) => label.startsWith("xn--")) };
}
