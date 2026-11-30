/**
 * The second adapter slot for the guard conformance suite (guardContracts.ts): the loop that replaces
 * today's. It has no adapter yet, so every contract registers as todo. To plug a loop in, replace
 * `nextLoopAdapter` with one whose `runTurn` drives that loop's public entry point (loopAdapter.ts has
 * the shape, and requestPath.conformance.spec.ts shows today's), then move this file into the
 * `server-stateful` list in vite.config.ts if the adapter needs the database.
 */
import { defineGuardConformance } from "./guardContracts";
import type { LoopAdapter } from "./loopAdapter";

const nextLoopAdapter: LoopAdapter = {
	name: "next loop",
	implemented: false,
	reason: "no adapter for the next loop is written yet",
};

defineGuardConformance(nextLoopAdapter);
