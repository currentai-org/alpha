// What each served model costs per million tokens, so a long task can say what it has spent in money and
// stop at a dollar ceiling (LONG_TASK_USD_PER_TASK). Read by `src/lib/chat/server/modelPrice.ts`.
//
// Only a public list price belongs here, with the page it came from and the date it was read. A price agreed
// with a host is a contract term: it goes in the deployment's MODEL_PRICES_USD_PER_M env var, which wins over
// this table, and never in the repo. A model with no public per-token price is listed as unpriced with the
// reason, and a long task on it is bounded by the token budget alone (LONG_TASK_TOKENS_PER_DAY in config/usageLimits.ts).
//
// modelPrices.spec.ts fails when a model any site's picker can serve has no entry here, priced or unpriced.

export type ModelPriceEntry =
	| {
			/** USD per million prompt tokens. */
			inputUsdPerM: number;
			/** USD per million completion tokens. */
			outputUsdPerM: number;
			/** The public page the price was read from. */
			source: string;
			/** When it was read, YYYY-MM-DD. */
			checked: string;
	  }
	| { unpriced: string };

// mistral.ai/pricing lists no per-model API price for these ids; its one figure is an example that names no
// model id, so it is not read as a price here.
const NO_PUBLIC_MISTRAL_PRICE = "no public per-model price found on mistral.ai/pricing, 2026-12-07";
const NO_PUBLIC_PRICE = "no public per-token price on record, 2026-12-07";

export const MODEL_PRICES: Readonly<Record<string, ModelPriceEntry>> = {
	"mistral-medium-2604": { unpriced: NO_PUBLIC_MISTRAL_PRICE },
	"mistral-large-2610": { unpriced: NO_PUBLIC_MISTRAL_PRICE },
	"swiss-ai/apertus-v1.5-70b": { unpriced: NO_PUBLIC_PRICE },
	"aisingapore/Qwen-SEA-LION-v5-27B": { unpriced: NO_PUBLIC_PRICE },
	"aisingapore/Qwen-SEA-LION-v5-397B-A17B": { unpriced: NO_PUBLIC_PRICE },
	"BSC-LT/ALIA-40b-instruct": { unpriced: NO_PUBLIC_PRICE },
	"speakleash/Bielik-11B-v3.2-Instruct": { unpriced: NO_PUBLIC_PRICE },
};
