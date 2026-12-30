// What a login looks like in text: the well-known keys and tokens that carry a fixed prefix.
//
// Two readers share the list. modelLogins.ts looks for these in what a model host sends back and
// raises an alert, and loggerOptions.ts masks them in every log line, so the line written about such an
// error cannot carry the login itself. pino's hook is synchronous, which is why this is a short list
// here and not secretlint, the scanner skills/importCheck.ts awaits.

const PEM_HEADER = "-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----";
/** A line break as it stands in text, or escaped once or more inside JSON. */
const BREAK = "(?:\\s|\\\\+[nrt])";

/** Each shape's name, as the alert and the log give it, and its pattern. Where the pattern has a
 *  group, the group is the login and the rest is the label that gives it away. */
const SHAPES: readonly (readonly [name: string, pattern: RegExp])[] = [
	["AWS access key", /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g],
	["AWS secret key", /secret_?access_?key\W{1,6}([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi],
	// The header alone is how people write about keys; the first line of the body makes it one.
	["private key", new RegExp(`${PEM_HEADER}${BREAK}*([A-Za-z0-9+/]{40,})`, "g")],
	["GitHub token", /\b(?:gh[oprsu]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g],
	["Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{24,}/g],
	["Google API key", /\bAIza[A-Za-z0-9_-]{35}/g],
	["Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/g],
	// OpenAI, Anthropic and LiteLLM keys. A digit and a capital, because `sk-` also starts CSS class names.
	["model API key", /\bsk-(?=[A-Za-z_-]*\d)(?=[a-z0-9_-]*[A-Z])[A-Za-z0-9_-]{20,}/g],
];

/** A stand-in in documentation or sample code, by the words and runs people put in one. A run of the
 *  letter A is left out: a real OpenSSH key starts with several. */
const PLACEHOLDER = /example|x{4}|1234|abcd|your|fake|dummy|([^a])\1{5}/i;

export type LoginMatch = { shape: string; value: string };

/** The logins in `text`, each value once, without the stand-ins documentation uses. */
export function findLogins(text: string): LoginMatch[] {
	const found = new Map<string, string>();
	for (const [shape, pattern] of SHAPES) {
		for (const match of text.matchAll(pattern)) {
			const value = match[1] ?? match[0];
			if (!PLACEHOLDER.test(value)) found.set(value, shape);
		}
	}
	return [...found].map(([value, shape]) => ({ shape, value }));
}

/** The whole key, not its first line. It stops at a quote, so a masked JSON line is still JSON. */
const PEM_BLOCK = new RegExp(`${PEM_HEADER}(?:${BREAK}|[A-Za-z0-9+/=])*`, "g");

/** `text` with every login-shaped part replaced by its shape's name, stand-ins included. */
export function maskLogins(text: string): string {
	let out = text.replace(PEM_BLOCK, "<login:private key>");
	for (const [shape, pattern] of SHAPES) {
		out = out.replace(pattern, (whole: string, value: unknown) =>
			typeof value === "string" ? whole.replace(value, `<login:${shape}>`) : `<login:${shape}>`
		);
	}
	return out;
}
