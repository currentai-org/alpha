// Gets the engine and the smallest model the way the app does, stops half way, carries on, and asks it a
// question. It is the check that the pinned engine works on a system, so CI runs it on each one, and so does
// whoever moves the pin in server/local/catalogue.mjs. It downloads about 1.5 GB.
//
//   node scripts/engine-check.mjs [<folder to use and keep>]
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENGINE, MODELS } from "../server/local/catalogue.mjs";
import { createLocalModels } from "../server/local/manager.mjs";

const kept = process.argv[2] && resolve(process.argv[2]);
const dataDir = kept ?? (await mkdtemp(join(tmpdir(), "alpha-engine-")));
const [model] = MODELS;
const models = createLocalModels({ dataDir, log: (line) => console.error(line) });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let began = Date.now();
const took = (what) => (console.log(`  ${what} (${((Date.now() - began) / 1000).toFixed(1)} s)`), (began = Date.now()));

async function until(check) {
	for (let phase; ; await pause(250)) {
		const { job } = await models.status();
		if (job.phase !== phase) took((phase = job.phase));
		if (job.phase === "failed") throw new Error(`failed: ${job.problem}`);
		if (check(job)) return job;
	}
}

try {
	const { memory, graphics, suggested, choices, reason } = await models.status();
	console.log(`${process.platform}-${process.arch}, ${(memory / 1e9).toFixed(1)} GB of memory, graphics: ${graphics}`);
	console.log(`Suggests ${suggested ?? `nothing (${reason})`} of ${choices.map((one) => `${one.id} (${one.speed})`).join(", ")}`);
	console.log(`${ENGINE.name} ${ENGINE.version} and ${model.name}`);

	assert.equal(await models.start(model.id), null);
	if (!kept) {
		await until((job) => job.phase === "model" && job.done > 50e6);
		await models.cancel();
		const { done } = (await models.status()).job;
		assert.equal(await models.start(model.id), null);
		const again = await until((job) => job.phase === "model" && job.done > 0);
		assert(again.done >= done, "a stopped download carries on");
		took("stopped and carried on");
	}
	await until((job) => job.phase === "ready");

	const { baseUrl, key } = await models.serve(model.id);
	const res = await fetch(`${baseUrl}/chat/completions`, {
		method: "POST",
		headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
		body: JSON.stringify({ model: model.id, max_tokens: 60, messages: [{ role: "user", content: "What is the capital of France? Answer in one short sentence." }] }),
	});
	const answer = await res.json();
	assert.equal(res.status, 200, JSON.stringify(answer));
	const { content } = answer.choices[0].message;
	assert.match(content, /Paris/);
	took(`answered: ${content.trim()}`);

	if (!kept) {
		await models.remove(model.id);
		assert(!existsSync(join(dataDir, "local")), "deleting the only model leaves nothing behind");
		took("deleted");
	}
	console.log("\nAll good.");
} finally {
	await models.close();
	if (!kept) await rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
process.exit();
