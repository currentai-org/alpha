import { describe, it, expect } from "vitest";
import { resolveTriggerStrategy } from "./triggerStrategy";
import expectations from "../../../../config/prod-config-expectations.json";

// config/prod-config-expectations.json is what scripts/verify-prod-config.mjs asserts production
// against. It is read by a dependency-free .mjs that cannot import a type, so nothing else stops a
// typo in it — and a typo is silent in the worst way: resolveTriggerStrategy maps any unrecognised
// value to "heuristic", so `"margain"` would make the check demand a strategy that can never be
// served, and `"heuristc"` in the other direction would make it demand the current one forever. The
// file would look right in review either way.
//
// The assertion is round-trip rather than membership on purpose: resolveTriggerStrategy is the exact
// function production uses to interpret PUBLIC_SEARCH_TRIGGER, so a value survives here if and only
// if it survives there. A hand-maintained list of valid strings could drift from the union; this
// cannot.
// An env block is the one that names a strategy, not "every object that isn't a $comment": a non-env
// block added later would otherwise be handed to the per-env assertions below and fail a well-formed
// file.
const envs = Object.entries(expectations).filter(
	([k, v]) => !k.startsWith("$") && v && typeof v === "object" && "searchTriggerStrategy" in v
) as [string, { searchTriggerStrategy: string; isAdmin: boolean; baseUrl?: string }][];

describe("prod-config expectations", () => {
	it("names at least production, so the file cannot quietly become empty", () => {
		expect(envs.map(([k]) => k)).toContain("production");
	});

	it.each(envs)(
		"%s declares a strategy production would actually resolve to (a typo resolves to heuristic)",
		(_env, block) => {
			expect(resolveTriggerStrategy(block.searchTriggerStrategy)).toBe(block.searchTriggerStrategy);
		}
	);

	it.each(envs)("%s expects an anonymous request to be non-admin", (_env, block) => {
		expect(block.isAdmin).toBe(false);
	});

	it("production carries a baseUrl so the scheduled check needs no argument", () => {
		const production = envs.find(([k]) => k === "production")?.[1];
		expect(production?.baseUrl).toMatch(/^https:\/\//);
	});

});
