import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { MODELS } from "./catalogue.mjs";
import { download, downloaded } from "./download.mjs";
import { childOptions, createEngine, serveModel } from "./engine.mjs";
import { suggest } from "./hardware.mjs";

const GB = 1e9;
const ROOMY = 500 * GB;
const pc = (memory, extra = {}) => ({ system: "win32-x64", memory: memory * 1073741824 * 0.97, graphics: "none", card: 0, ...extra });
const mac = (memory) => ({ system: "darwin-arm64", memory: memory * 1073741824, graphics: "apple", card: 0 });
const card = (vram, memory) => pc(memory, { graphics: "card", card: vram * 1073741824 });

describe("the suggested model", () => {
	for (const [what, hardware, expected] of [
		["an 8 GB laptop", pc(8), "qwen3.5-2b"],
		["an 8 GB Mac", mac(8), "qwen3.5-2b"],
		["a 16 GB laptop", pc(16), "qwen3.5-4b"],
		["a 16 GB Mac", mac(16), "qwen3.5-4b"],
		["a 32 GB computer with no graphics card", pc(32), "inkling-2-mini"],
		["a 32 GB Mac", mac(32), "muse-glimmer-1.5-30b"],
		["a 64 GB computer with no graphics card", pc(64), "inkling-2-mini"],
		["a gaming computer with a 24 GB card", card(24, 32), "muse-glimmer-1.5-30b"],
	]) {
		it(`suits ${what}`, () => {
			const { suggested, choices } = suggest(hardware, ROOMY);
			assert.equal(suggested, expected);
			assert(choices.some((choice) => choice.id === expected));
		});
	}

	it("is none on a computer with too little memory, and says that is why", () => {
		const small = suggest(pc(4), ROOMY);
		assert.deepEqual([small.suggested, small.reason, small.choices.map((choice) => choice.id)], [null, "memory", ["qwen3.5-2b"]]);
		assert.deepEqual(suggest(pc(2), ROOMY), { suggested: null, reason: "memory", choices: [] });
	});

	it("is a smaller one when the disk has no room for the best", () => {
		assert.equal(suggest(pc(32), 8 * GB).suggested, "qwen3.5-4b");
		const none = suggest(pc(16), 1 * GB);
		assert.deepEqual([none.suggested, none.reason], [null, "disk"]);
	});

	it("never offers a model that would take most of the memory", () => {
		for (const gb of [4, 6, 8, 12, 16, 24, 32, 64]) {
			for (const choice of suggest(pc(gb), ROOMY).choices) {
				assert(MODELS.find((model) => model.id === choice.id).memory <= pc(gb).memory * 0.65, `${choice.name} on ${gb} GB`);
			}
		}
	});

	it("counts the engine once, and nothing for what is already here", () => {
		const first = suggest(pc(8), ROOMY).choices[0];
		const again = suggest(pc(8), ROOMY, { engine: true, models: {} }).choices[0];
		const here = suggest(pc(8), ROOMY, { engine: true, models: { "qwen3.5-2b": MODELS[0].bytes } }).choices[0];
		assert(first.download > again.download && again.download === MODELS[0].bytes);
		assert.equal(here.download, 0);
	});

	it("is none on a system with no engine", () => {
		assert.equal(suggest({ ...pc(16), system: "linux-arm64" }, ROOMY).reason, "system");
	});
});

describe("a download", () => {
	const content = randomBytes(3_000_000);
	const sha256 = createHash("sha256").update(content).digest("hex");
	let folder, server, url;
	/** What the server does with the next requests, and what it was asked. */
	let behave, asked;

	before(async () => {
		folder = await mkdtemp(join(tmpdir(), "alpha-download-"));
		server = createServer((req, res) => {
			asked.push(req.headers.range ?? "all");
			const from = Number(/^bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
			behave(res, from);
		});
		await new Promise((done) => server.listen(0, "127.0.0.1", done));
		url = `http://127.0.0.1:${server.address().port}/model`;
	});
	after(async () => {
		server.closeAllConnections();
		server.close();
		await rm(folder, { recursive: true, force: true });
	});

	const whole = (res, from) => {
		res.writeHead(from ? 206 : 200, from ? { "content-range": `bytes ${from}-${content.length - 1}/${content.length}` } : {});
		res.end(content.subarray(from));
	};
	const get = (name, options = {}) => {
		asked = [];
		const file = join(folder, name);
		return { file, done: download({ url, file, bytes: content.length, sha256, signal: new AbortController().signal, stalledMs: 300, ...options }) };
	};

	it("carries on where it was stopped", async () => {
		behave = (res, from) => {
			res.writeHead(200);
			res.write(content.subarray(from, 1_000_000));
		};
		const stop = new AbortController();
		const first = get("stopped", { signal: stop.signal, stalledMs: 10_000, onProgress: (n) => n >= 1_000_000 && stop.abort(new Error("stopped")) });
		await assert.rejects(first.done, /stopped/);
		assert(!existsSync(first.file), "an unfinished file never has the real name");
		assert.equal(await downloaded(first.file), 1_000_000);

		behave = whole;
		const second = get("stopped");
		await second.done;
		assert.deepEqual(asked, ["bytes=1000000-"]);
		assert.deepEqual(await readFile(second.file), content);
	});

	it("survives a lost connection by itself", async () => {
		let times = 0;
		behave = (res, from) => {
			if (++times > 2) return whole(res, from);
			res.writeHead(from ? 206 : 200, from ? { "content-range": `bytes ${from}-${content.length - 1}/${content.length}` } : {});
			res.write(content.subarray(from, from + 500_000), () => res.destroy());
		};
		const { file, done } = get("dropped");
		await done;
		assert.deepEqual(await readFile(file), content);
		assert.equal(asked.length, 3);
	});

	it("carries on from a server that sends the whole file again", async () => {
		await writeFile(join(folder, "again.part"), content.subarray(0, 700_000));
		behave = (res) => res.writeHead(200).end(content);
		const { file, done } = get("again");
		await done;
		assert.deepEqual(await readFile(file), content);
	});

	it("keeps nothing of a file that is not the pinned one", async () => {
		behave = (res) => res.writeHead(200).end(randomBytes(content.length));
		const { file, done } = get("wrong");
		await assert.rejects(done, { problem: "damaged" });
		assert.equal(await downloaded(file), 0);
	});

	it("stops at the pinned size when a server sends more", async () => {
		behave = (res) => res.writeHead(200).end(Buffer.concat([content, content]));
		const { file, done } = get("longer");
		await assert.rejects(done, { problem: "damaged" });
		assert(!existsSync(file));
	});

	it("says the network is at fault when nobody answers", async () => {
		behave = (res) => res.writeHead(503).end();
		await assert.rejects(get("nobody").done, { problem: "network" });
	});
});

describe("the engine", () => {
	const folders = { engine: "/data/engine", models: "/data/models", store: "/data/store", cache: "/data/cache", home: "/data/home" };
	const system = { PATH: "/usr/bin", HOME: "/home/someone", HF_TOKEN: "hf_theirs", HTTPS_PROXY: "http://their.proxy", OTEL_EXPORTER_OTLP_ENDPOINT: "http://their.collector", MAGNITUDE_OTEL: "1" };
	const { args, env } = childOptions({ folders, build: "b", key: "the-key", system, platform: "linux" });

	it("listens on this computer only and ends with Alpha", () => {
		assert.equal(args[args.indexOf("--bind") + 1], "127.0.0.1:0");
		assert(args.includes("--exit-on-stdin-eof"));
	});
	it("gets its key where other programs cannot read it, and none of the person's settings", () => {
		assert(!args.join(" ").includes("the-key"));
		assert.equal(env.MAGNITUDE_ICN_AUTH_TOKEN, "the-key");
		for (const name of ["HF_TOKEN", "OTEL_EXPORTER_OTLP_ENDPOINT", "MAGNITUDE_OTEL"]) assert(!(name in env), name);
		assert.equal(env.HOME, "/data/home");
	});
	it("has no way out to the internet", () => {
		for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) assert.equal(env[name], "http://127.0.0.1:9");
	});
});

describe("loading a model", () => {
	/** Stands in for the engine: it drops the request that asks for the load, as Node does after five minutes. */
	const STAND_IN = `
		let asked = 0;
		const send = (res, body) => res.end(JSON.stringify(body));
		const server = require("node:http").createServer((req, res) => {
			if (req.url === "/api/v1/local-models") return send(res, { models: [{ modelId: "local:one", state: { _tag: "Ready" }, files: [{ path: "/models/qwen3.5-2b.gguf" }] }] });
			if (req.method === "PUT") return res.writeHead(204).end();
			if (req.method === "POST") return (asked = Date.now()), req.socket.destroy();
			if (process.env.DIES && asked) process.exit(1);
			send(res, { instances: asked ? [{ modelId: "local:one", lifecycle: { _tag: Date.now() - asked > 700 ? "Ready" : "Loading", fraction: 0 } }] : [] });
		});
		server.listen(0, "127.0.0.1", () => console.log("MAGNITUDE_ICN_READY " + JSON.stringify({ origin: "http://127.0.0.1:" + server.address().port })));
		process.stdin.on("end", () => process.exit()).resume();`;
	let folder, starts;
	const engine = (env = {}) => {
		starts = 0;
		const folders = Object.fromEntries(["engine", "models", "store", "cache", "home"].map((name) => [name, join(folder, name)]));
		const launch = (_file, _args, options) => (starts++, spawn(process.execPath, ["-e", STAND_IN], { ...options, env: { ...options.env, ...env } }));
		return createEngine({ folders, build: "b", launch });
	};
	before(async () => {
		folder = await mkdtemp(join(tmpdir(), "alpha-load-"));
		await mkdir(join(folder, "engine"));
	});
	after(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

	it("goes on when it takes longer than one request may", async () => {
		const one = engine();
		assert.equal(await one.load(MODELS[0]), "local:one");
		await one.close();
	});

	it("fails when the engine dies, and does not start it over and over", async () => {
		const one = engine({ DIES: "1" });
		await assert.rejects(one.load(MODELS[0]));
		await new Promise((done) => setTimeout(done, 700));
		assert.equal(starts, 1);
		await one.close();
	});
});

describe("the address Alpha answers from", () => {
	const model = MODELS[0];
	const INSTRUCTIONS = "Answer plainly. ".repeat(400);
	let child, seen, front, loaded, folder;
	const open = async () => {
		const loading = new Promise((done) => (loaded = () => done("local:qwen:0a1b")));
		const engine = { key: "engine-key", load: () => loading, up: async () => ({ origin: `http://127.0.0.1:${child.address().port}` }) };
		seen = [];
		front = await serveModel({ engine, model, instructions: join(folder, "instructions.txt") });
	};
	before(async () => {
		folder = await mkdtemp(join(tmpdir(), "alpha-front-"));
		child = createServer(async (req, res) => {
			let text = "";
			for await (const chunk of req) text += chunk;
			seen.push({ authorization: req.headers.authorization, body: JSON.parse(text) });
			const line = `data: ${JSON.stringify({ model: "local:qwen:0a1b", choices: [{ delta: { content: "Hello" } }] })}\n\n`;
			// Cut in the middle of the id, as a network can.
			res.writeHead(200, { "content-type": "text/event-stream" }).write(line.slice(0, 20));
			setTimeout(() => res.end(`${line.slice(20)}data: [DONE]\n\n`), 20);
		});
		await new Promise((done) => child.listen(0, "127.0.0.1", done));
		await open();
	});
	after(async () => {
		front.close();
		child.close();
		await rm(folder, { recursive: true, force: true });
	});
	const ask = (key, messages = []) =>
		fetch(`${front.baseUrl}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ model: model.id, stream: true, messages }) });

	it("refuses a program without its key, the engine's own included", async () => {
		for (const key of ["", "wrong", "engine-key"]) assert.equal((await ask(key)).status, 401);
		assert.equal((await fetch(`${front.baseUrl}/models`)).status, 401);
	});

	it("holds a question while the model loads, then answers under the model's short name", async () => {
		let answered = false;
		const answer = ask(front.key, [{ role: "system", content: INSTRUCTIONS }, { role: "user", content: "a private question" }]).then((res) => ((answered = true), res));
		await new Promise((done) => setTimeout(done, 80));
		assert(!answered);
		loaded();
		const text = await (await answer).text();
		assert.match(text, /"model":"qwen3.5-2b"/);
		assert(!text.includes("local:"));
		assert.equal(seen.length, 1, "with nothing known yet, only the question reaches the engine");
		assert.deepEqual([seen[0].authorization, seen[0].body.model, seen[0].body.reasoning_effort], ["Bearer engine-key", "local:qwen:0a1b", "none"]);
	});

	it("has the engine read Alpha's instructions ahead on the next start, and keeps no question for that", async () => {
		await (await ask(front.key, [{ role: "system", content: "Write a title." }, { role: "user", content: "a private question" }])).text();
		front.close();
		await open();
		loaded();
		while (!seen.length) await new Promise((done) => setTimeout(done, 10));
		assert.deepEqual([seen[0].body.messages[0].content, seen[0].body.max_tokens], [INSTRUCTIONS, 1]);
		assert(!JSON.stringify(seen[0].body).includes("private"));
	});
});
