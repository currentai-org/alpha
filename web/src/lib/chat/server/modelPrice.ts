/**
 * A model's price per million tokens, and what a long task may spend in money.
 *
 * MODEL_PRICES_USD_PER_M (a JSON object, `{"<model id>": {"input": 0.4, "output": 2}}`) prices any model
 * and wins over the committed table (config/modelPrices.ts), so a deployment can carry a price agreed with
 * its host without it reaching the repo. LONG_TASK_USD_PER_TASK is the ceiling one long task's turn may
 * spend; unset, a long task has no dollar ceiling. A task on a model priced nowhere has no known spend, so
 * only the token budget bounds it.
 */
import { logger } from "$lib/chat/server/logger.js";
import { MODEL_PRICES } from "../../../../config/modelPrices";

export type ModelPrice = { inputUsdPerM: number; outputUsdPerM: number };
type Env = Record<string, string | undefined>;

const isPrice = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

let warned: string | undefined;

/** The env override, read fresh each call; an entry that is not two non-negative numbers is skipped. */
function envPrices(env: Env): Record<string, ModelPrice> {
	const raw = env.MODEL_PRICES_USD_PER_M?.trim();
	if (!raw) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		parsed = undefined;
	}
	const out: Record<string, ModelPrice> = {};
	const bad: string[] = [];
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
			const { input, output } = (v ?? {}) as { input?: unknown; output?: unknown };
			if (isPrice(input) && isPrice(output)) out[id] = { inputUsdPerM: input, outputUsdPerM: output };
			else bad.push(id);
		}
	} else bad.push("(not a JSON object)");
	if (bad.length && warned !== raw) {
		warned = raw;
		logger.warn({ skipped: bad }, "[model-price] MODEL_PRICES_USD_PER_M entries skipped: each needs numeric input and output");
	}
	return out;
}

/** The price of `modelId`: the env override's, else the committed table's, else undefined. An id with a
 *  `:provider` pin is priced as the bare id when it has no entry of its own. */
export function modelPrice(modelId: string | undefined, env: Env = process.env): ModelPrice | undefined {
	if (!modelId) return undefined;
	const ids = modelId.includes(":") ? [modelId, modelId.slice(0, modelId.indexOf(":"))] : [modelId];
	const fromEnv = envPrices(env);
	for (const id of ids) {
		if (fromEnv[id]) return fromEnv[id];
		const entry = MODEL_PRICES[id];
		if (entry && "inputUsdPerM" in entry) return { inputUsdPerM: entry.inputUsdPerM, outputUsdPerM: entry.outputUsdPerM };
	}
	return undefined;
}

/** What a round cost at `price`. */
export function roundUsd(price: ModelPrice, promptTokens: number, completionTokens: number): number {
	return (Math.max(0, promptTokens) * price.inputUsdPerM + Math.max(0, completionTokens) * price.outputUsdPerM) / 1_000_000;
}

/** LONG_TASK_USD_PER_TASK as a positive number of dollars, or undefined (no dollar ceiling). */
export function longTaskUsdCeiling(env: Env = process.env): number | undefined {
	const raw = env.LONG_TASK_USD_PER_TASK?.trim();
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}
