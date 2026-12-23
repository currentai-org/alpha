import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { MODELS } from "./catalogue.mjs";
import { createLocalModels } from "./manager.mjs";

const hardware = { system: "linux-x64", memory: 16e9, graphics: "none", card: 0 };
const sum = (bytes) => createHash("sha256").update(bytes).digest("hex");
const settled = async (models, ...phases) => {
	for (;;) {
		const { job } = await models.status();
		if (phases.includes(job?.phase)) return job;
		await new Promise((done) => setTimeout(done, 10));
	}
};

describe("a model on this computer", () => {
	let work, dataDir, server, files, asked, catalogue, held, models, engine;
	before(async () => {
		work = await mkdtemp(join(tmpdir(), "alpha-models-"));
		await mkdir(join(work, "engine/bin"), { recursive: true });
		await writeFile(join(work, "engine/bin/magnitude-inference"), "the engine");
		execFileSync("tar", ["-czf", "engine.tar.gz", "-C", "engine", "bin"], { cwd: work });
		const archive = await readFile(join(work, "engine.tar.gz"));
		const model = randomBytes(400_000);
		files = { "/engine.tar.gz": archive, "/model": model };
		server = createServer((req, res) => {
			asked.push(`${req.url} ${req.headers.range ?? "all"}`);
			const all = files[req.url];
			const from = Number(/^bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
			res.writeHead(from ? 206 : 200, from ? { "content-range": `bytes ${from}-${all.length - 1}/${all.length}` } : {});
			if (req.url === "/model" && held) res.write(all.subarray(from, 100_000));
			else res.end(all.subarray(from));
		});
		await new Promise((done) => server.listen(0, "127.0.0.1", done));
		const origin = `http://127.0.0.1:${server.address().port}`;
		const pinned = { file: "engine.tar.gz", bytes: archive.length, unpacked: 10_000, sha256: sum(archive), build: "b" };
		catalogue = {
			engine: { version: "1", from: `${origin}/`, archives: { "linux-x64": pinned } },
			models: [{ ...MODELS[0], url: `${origin}/model`, bytes: model.length, sha256: sum(model) }],
		};
	});
	after(async () => {
		server.closeAllConnections();
		server.close();
		await rm(work, { recursive: true, force: true });
	});
	beforeEach(async () => {
		dataDir = await mkdtemp(join(work, "data-"));
		asked = [];
		held = false;
		engine = { load: async () => "id", stop: async () => {}, close: async () => {} };
		models = open();
	});
	const open = () => createLocalModels({ dataDir, hardware, catalogue, makeEngine: () => engine });
	const id = MODELS[0].id;

	it("downloads nothing, the engine included, until it is asked for", async () => {
		const { choices, job, installed } = await models.status();
		assert.deepEqual([choices.length, job, installed, asked], [1, null, [], []]);
	});

	it("gets the engine and the model, then is ready to use", async () => {
		assert.equal(await models.start(id), null);
		await settled(models, "ready");
		assert.deepEqual(asked, ["/engine.tar.gz all", "/model all"]);
		assert(await models.has(id));
		const { installed, choices } = await models.status();
		assert.deepEqual([installed[0].id, choices[0].download], [id, 0]);
		assert(!existsSync(join(dataDir, "local/engine.tar.gz")), "the archive is not kept");
	});

	it("stops when told and carries on from there, even after Alpha was closed", async () => {
		held = true;
		await models.start(id);
		while ((await models.status()).job.done < 100_000) await new Promise((done) => setTimeout(done, 10));
		await models.cancel();
		assert.equal((await models.status()).job.phase, "stopped");

		const reopened = open();
		const { job } = await reopened.status();
		assert.deepEqual([job.model, job.phase, job.done], [id, "stopped", 100_000]);
		held = false;
		asked = [];
		await reopened.start(id);
		await settled(reopened, "ready");
		assert.deepEqual(asked, ["/model bytes=100000-"]);
	});

	it("says so when the engine cannot run the model, and can try again", async () => {
		const works = engine.load;
		engine.load = async () => {
			throw new Error("no");
		};
		await models.start(id);
		assert.equal((await settled(models, "failed")).problem, "engine");
		engine.load = works;
		await models.start(id);
		await settled(models, "ready");
	});

	it("does not start without room on the disk", async () => {
		catalogue.models[0].bytes += 1e15;
		try {
			assert.equal(await models.start(id), "disk");
			assert.deepEqual(asked, []);
		} finally {
			catalogue.models[0].bytes -= 1e15;
		}
	});

	it("leaves nothing behind once the last one is deleted", async () => {
		await models.start(id);
		await settled(models, "ready");
		await models.remove(id);
		await assert.rejects(stat(join(dataDir, "local")), { code: "ENOENT" });
		assert(!(await models.has(id)));
	});
});
