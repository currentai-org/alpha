// Which models each site's picker offers. Kept apart from inference.ts so client code (the /alpha
// demo) can read the lists without bundling zod; inference.ts re-exports everything here.

import servedAs from "./served-as.json" with { type: "json" };

/**
 * A deployment whose picker differs. Every preview deploy is `develop`; www is `production`; an event
 * instance (INSTANCE on its own Vercel project) is its own site.
 */
export const pickerSites = ["develop", "production", "lugano", "lasagne"] as const;
export type PickerSite = (typeof pickerSites)[number];

// What www offers. Apertus 1.5 70B Thinking is absent because the gateway no longer serves it.
// The SEA-LION v4 models are off on every site because a request that gets no
// first chunk from their upstream leaves a visitor waiting 20-45 s for a backup's answer;
// SEA-LION v5 (Qwen) is not one of them. It replaced v4.8 (SUCCESSORS below), as the 27B or the 397B.
// Mistral Medium 3.5 leads every site's list, and so is the default: through the staging
// router it has the account's highest rate limit, which www, develop and CI all share.
// Mistral Large 4 sits second, so a stage demo can pick it by hand while Medium stays the default.
// Its lane needs `mistral-large-2610` in each prd config's MISTRAL_MODELS.
// Mistral Large 3 (`mistral-large-2512`) is on no site's picker: Large 4 replaces it, and Medium is
// Large 4's only stand-in.
// GLM is on no site's picker: no host the privacy notice names serves it directly.
const PRODUCTION_PICKER = [
	"mistral-medium-2604",
	"mistral-large-2610",
	"swiss-ai/apertus-v1.5-70b",
	// A production key lists the 27B only once its long Lao answer passes the long check.
	"aisingapore/Qwen-SEA-LION-v5-27B",
	// The hosted gateway's production key lists the 397B and not the 27B, and the gateway's listing
	// decides which of the two a site offers. A gateway listing both offers both.
	"aisingapore/Qwen-SEA-LION-v5-397B-A17B",
	"BSC-LT/ALIA-40b-instruct",
	"speakleash/Bielik-11B-v3.2-Instruct",
] as const;

/**
 * A model that left the picker, and the ones that took its place, first choice first. A chat, a saved
 * default or a saved pick that names the old id carries on with the first of them that is served
 * wherever the old one is not, rather than with the default. A host that still serves the old model keeps it.
 */
const SUCCESSORS: Readonly<Record<string, readonly string[]>> = {
	"aisingapore/Nemotron-SEA-LION-v4.8-120B-A12B": [
		"aisingapore/Qwen-SEA-LION-v5-27B",
		"aisingapore/Qwen-SEA-LION-v5-397B-A17B",
	],
};

/** The id in `servedIds` that replaced `id`, or undefined when `id` is served itself or has no served successor. */
export function servedSuccessor(id: string | undefined, servedIds: readonly string[]): string | undefined {
	if (!id) return undefined;
	const find = (wanted: string) => servedIds.find((s) => s.toLowerCase() === wanted.toLowerCase());
	if (find(id)) return undefined;
	const next = Object.entries(SUCCESSORS).find(([old]) => old.toLowerCase() === id.toLowerCase())?.[1] ?? [];
	return next.map(find).find(Boolean);
}

/** A model taken off every site's picker for a while, kept in the lists below so restoring it is one deletion. */
type Withdrawal = { model: string; ticket: string; until: string; why: string; specTag: string };

/**
 * Models off every site's picker. Delete an entry to bring the model back. `until` is the date
 * someone decides again: past it, pickerWithdrawn.spec.ts puts a warning on the unit job, so a withdrawal
 * cannot outlive the reason for it unnoticed. While a model is here, specs tagged with its `specTag` stay out of the
 * scenario run (e2e/playwright.config.ts), and they come back with the model.
 */
export const WITHDRAWN: readonly Withdrawal[] = [
	{
		model: "BSC-LT/ALIA-40b-instruct",
		ticket: "CUR-4228",
		until: "2027-01-31",
		why: "held pending a decision outside engineering; restore only on the owners' word",
		specTag: "needs-alia",
	},
];

const withdrawn = new Set(WITHDRAWN.map((w) => w.model));
const offered = (ids: readonly string[]) => ids.filter((id) => !withdrawn.has(id));

/**
 * Which models each site's picker offers before WITHDRAWN, first entry the default. A change here is a
 * PR, reviewed and gated. On a Vercel
 * deployment PICKER below wins over MODEL_ALLOWLIST; off Vercel (local dev, CI, evals) MODEL_ALLOWLIST
 * still overrides it. Nothing outside this file reads this list directly.
 */
export const PICKER_BEFORE_WITHDRAWALS: Readonly<Record<PickerSite, readonly string[]>> = {
	develop: [
		"mistral-medium-2604",
		"mistral-large-2610",
		"swiss-ai/apertus-v1.5-70b",
		"aisingapore/Qwen-SEA-LION-v5-27B",
		// Production offers the 397B, so develop does too: a check can then ask it what a hosted visitor gets.
		"aisingapore/Qwen-SEA-LION-v5-397B-A17B",
		"BSC-LT/ALIA-40b-instruct",
		"speakleash/Bielik-11B-v3.2-Instruct",
	],
	production: PRODUCTION_PICKER,
	lasagne: PRODUCTION_PICKER,
	lugano: PRODUCTION_PICKER,
};

/** Each site's picker less WITHDRAWN. Everything that serves or offers a model reads this one. */
export const PICKER: Readonly<Record<PickerSite, readonly string[]>> = {
	develop: offered(PICKER_BEFORE_WITHDRAWALS.develop),
	production: offered(PICKER_BEFORE_WITHDRAWALS.production),
	lasagne: offered(PICKER_BEFORE_WITHDRAWALS.lasagne),
	lugano: offered(PICKER_BEFORE_WITHDRAWALS.lugano),
};

/**
 * MODEL_ALLOWLIST as set in `env`, read here and nowhere else: the self-host and off-Vercel override of
 * PICKER (local dev, CI, evals). Undefined when unset; an empty string when set but blank (a scaffolded
 * `.env` key), which a caller may want to tell apart from unset. A deployment ignores it
 * (src/lib/chat/server/primaryModel.ts); eslint-rules/no-model-allowlist-read.js fails a read elsewhere.
 */
export function modelAllowlist(
	env: Record<string, string | undefined> = process.env
): string | undefined {
	return env.MODEL_ALLOWLIST;
}

/** MODEL_ALLOWLIST's first entry, or "" when it is unset or blank: the model a harness was told to call. */
export function overrideModel(env: Record<string, string | undefined> = process.env): string {
	return (modelAllowlist(env) ?? "").split(",")[0].trim();
}

/**
 * The models `site` serves, the default first: MODEL_ALLOWLIST when it names at least one id, otherwise
 * the committed PICKER for that site. Every eval, live spec and stub that needs "the model a turn is
 * served" reads this rather than an env var of its own.
 */
export function servedModels(
	site: PickerSite = "production",
	env: Record<string, string | undefined> = process.env
): readonly string[] {
	const ids = (modelAllowlist(env) ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return ids.length ? ids : PICKER[site];
}

/** The first of servedModels: the model a default turn on `site` is served. */
export function defaultModel(
	site: PickerSite = "production",
	env: Record<string, string | undefined> = process.env
): string {
	return servedModels(site, env)[0] ?? "";
}

/**
 * Other names a router reports for a model id when another host serves the same weights. The staging
 * router answers Mistral Medium 3.5 from Scaleway as well as from Mistral, and Scaleway's copy reports
 * `mistral-medium-3.5-128b`. A served-model check reads a listed name as the model it asked
 * for, and any other name as a different model. The table is JSON so the Python evaluation refresh
 * (refresh_eval_answers.py `served_matches`) reads the same one.
 */
const SERVED_AS: Readonly<Record<string, readonly string[]>> = servedAs;

/**
 * An id as a served-model check compares it: no `:provider` pin (a response never echoes it), no org
 * prefix (a router may send `mistralai/mistral-medium-2604` for our `mistral-medium-2604`), lower case.
 */
const servedKey = (id: string) => id.split(":")[0].trim().toLowerCase().split("/").pop() ?? "";

/** The model id a SERVED_AS name stands for, so a lookup keyed on our ids finds a host's own name. */
export function modelIdServedAs(served: string): string | undefined {
	const got = servedKey(served);
	return Object.entries(SERVED_AS).find(([, aliases]) => aliases.some((a) => servedKey(a) === got))?.[0];
}

/** Whether `served` names the model `requested` asked for, either by its own id or a SERVED_AS name. */
export function sameServedModel(requested: string, served: string): boolean {
	const want = servedKey(requested);
	const got = servedKey(served);
	if (want === got) return true;
	const aliases = Object.entries(SERVED_AS).find(([id]) => servedKey(id) === want)?.[1] ?? [];
	return aliases.some((a) => servedKey(a) === got);
}
