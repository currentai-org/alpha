// Runs Magnitude's inference server as this process's own child, and stands in front of it for Alpha.
//
// The child listens on 127.0.0.1 behind a random key, keeps everything in its own folders, and dies with this
// process: it stops itself when the pipe between them closes. Its proxy settings lead nowhere, because Alpha
// does every download itself and the engine has no reason to reach the internet.
//
// Alpha does not talk to it directly. The address it gets is this file's: a second key, the short model names
// from catalogue.mjs instead of the engine's own ids, and questions that wait while the model loads.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CONTEXT_TOKENS, modelFile } from "./catalogue.mjs";

const HOST = "127.0.0.1";
const NOWHERE = "http://127.0.0.1:9";
const READY = "MAGNITUDE_ICN_READY ";
const START_MS = 90_000;
/** Only Alpha's instructions for a chat are longer than this. Its side calls (titles, whether to search) are short. */
const LONG_INSTRUCTIONS = 4_000;
/** A turn with files in it can be long. Alpha's own limit is smaller. */
const LARGEST_REQUEST = 32e6;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class EngineError extends Error {
	/** @param {"engine" | "memory"} problem */
	constructor(problem, detail) {
		super(`engine: ${problem}${detail ? ` (${detail})` : ""}`);
		this.problem = problem;
	}
}

/** What the child is started with. Its own folders, and nothing of the person's environment but the basics. */
export function childOptions({ folders, build, key, system = process.env, platform = process.platform }) {
	const kept = ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG"];
	const env = Object.fromEntries(Object.entries(system).filter(([name]) => kept.includes(name.toUpperCase())));
	Object.assign(env, { HOME: folders.home, USERPROFILE: folders.home, LOCALAPPDATA: folders.home, APPDATA: folders.home });
	Object.assign(env, { HTTP_PROXY: NOWHERE, HTTPS_PROXY: NOWHERE, ALL_PROXY: NOWHERE, NO_PROXY: "127.0.0.1,localhost" });
	return {
		file: join(folders.engine, "bin", platform === "win32" ? "magnitude-inference.exe" : "magnitude-inference"),
		args: [
			"serve", "--bind", `${HOST}:0`, "--instance-id", "alpha", "--exit-on-stdin-eof",
			"--model-store", folders.store, "--cache-root", folders.cache,
			"--local-models-config", join(folders.home, "models.json"),
			"--installation", join(folders.engine, "installation.json"),
		],
		installation: { schemaVersion: 1, nativeBuild: build },
		env: { ...env, MAGNITUDE_ICN_AUTH_TOKEN: key },
	};
}

/**
 * @param {{ folders: { engine: string; models: string; store: string; cache: string; home: string };
 *   build: string; log?: (line: string) => void; launch?: typeof spawn }} options
 */
export function createEngine({ folders, build, log = () => {}, launch = spawn }) {
	const key = randomBytes(24).toString("hex");
	/** @type {{ child: import("node:child_process").ChildProcess; origin: string } | null} */
	let running = null;
	let starting = null;
	let closed = false;
	/** Counts the times it ended, so a load that was waiting then gives up and does not start the child again. */
	let stops = 0;
	/** The engine's id for each model here, and each model's load. */
	const ids = new Map();
	const loads = new Map();

	const configuration = () => ({
		roots: [{ kind: "Folder", path: folders.models, enabled: true }],
		added: [],
		hidden: [],
		drafters: [],
		contexts: [...ids.values()].map((modelId) => ({ modelId, context: { _tag: "Fixed", tokens: CONTEXT_TOKENS } })),
	});

	async function launchChild() {
		const { file, args, installation, env } = childOptions({ folders, build, key });
		for (const folder of [folders.models, folders.store, folders.cache, folders.home]) await mkdir(folder, { recursive: true, mode: 0o700 });
		await writeFile(join(folders.engine, "installation.json"), JSON.stringify(installation));
		await writeFile(join(folders.home, "models.json"), JSON.stringify(configuration()));
		// On macOS and Linux it insists on leading a process group of its own, which it ends with itself.
		const child = launch(file, args, { cwd: folders.home, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
		child.stdin.on("error", () => {});
		createInterface({ input: child.stderr }).on("line", (line) => / ERROR /.test(line) && log(`[engine] ${line}`));
		const origin = await new Promise((ready, failed) => {
			const timer = setTimeout(() => failed(new EngineError("engine", "no answer in time")), START_MS);
			child.once("error", (err) => (clearTimeout(timer), failed(new EngineError("engine", err.message))));
			child.once("exit", (code, signal) => (clearTimeout(timer), failed(new EngineError("engine", `ended with ${code ?? signal}`))));
			createInterface({ input: child.stdout }).on("line", (line) => {
				if (!line.startsWith(READY)) return;
				clearTimeout(timer);
				ready(JSON.parse(line.slice(READY.length)).origin);
			});
		}).catch((err) => (child.kill("SIGKILL"), Promise.reject(err)));
		if (new URL(origin).hostname !== HOST) throw (child.kill("SIGKILL"), new EngineError("engine", `listening on ${origin}`));
		child.once("exit", (code, signal) => {
			if (running?.child !== child) return;
			running = null;
			stops++;
			loads.clear();
			if (!closed) log(`[engine] ended with ${code ?? signal}; the next question starts it again`);
		});
		running = { child, origin };
		log(`[engine] ready at ${origin}`);
		return running;
	}

	/** The child, started if it is not running. */
	function up() {
		if (closed) return Promise.reject(new EngineError("engine", "closed"));
		if (running) return Promise.resolve(running);
		return (starting ??= launchChild().finally(() => (starting = null)));
	}

	async function ask(path, { method = "GET", body, signal } = {}) {
		const { origin } = await up();
		const res = await fetch(origin + path, {
			method,
			signal,
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (!res.ok) throw new EngineError("engine", `${path} answered ${res.status} ${(await res.text()).slice(0, 200)}`);
		return res.status === 204 ? null : res.json();
	}

	/** The engine names a file in its folder by itself, once it has read it. */
	async function idOf(model, goOn) {
		if (ids.has(model.id)) return ids.get(model.id);
		for (const until = Date.now() + START_MS; Date.now() < until; await pause(300)) {
			goOn();
			const { models } = await ask("/api/v1/local-models");
			const mine = models.find((m) => m.state._tag === "Ready" && m.files.some((f) => f.path.replaceAll("\\", "/").endsWith(`/${modelFile(model)}`)));
			if (!mine) continue;
			ids.set(model.id, mine.modelId);
			await ask("/api/v1/local-models/configuration", { method: "PUT", body: configuration() });
			return mine.modelId;
		}
		throw new EngineError("engine", `it did not find ${modelFile(model)}`);
	}

	/** Load a model. The first time on a computer the engine also tunes itself to it, which takes minutes. */
	async function loadNow(model, onProgress) {
		const began = stops;
		const goOn = () => {
			if (stops !== began) throw new EngineError("engine", "stopped");
		};
		const modelId = await idOf(model, goOn);
		goOn();
		let refused;
		// This answers when the load is done. Node gives up on an answer after five minutes and a first load can take
		// longer, so only the engine's own refusal counts here; the loop below sees everything else.
		ask("/api/v1/instances", { method: "POST", body: { modelId } }).catch((err) => err instanceof EngineError && (refused = err));
		for (;; goOn()) {
			const { instances } = await ask("/api/v1/instances");
			const at = instances.findLast((instance) => instance.modelId === modelId)?.lifecycle;
			if (at?._tag === "Ready") return modelId;
			if (at?._tag === "Failed") throw new EngineError(/memory|fit/i.test(JSON.stringify(at)) ? "memory" : "engine", JSON.stringify(at).slice(0, 300));
			if (at?._tag === "Loading") onProgress(at.fraction ?? 0);
			if (refused) throw new EngineError(/memory|does not fit|DoesNotFit/i.test(refused.message) ? "memory" : "engine", refused.message);
			await pause(500);
		}
	}
	function load(model, onProgress = () => {}) {
		if (!loads.has(model.id)) {
			const going = loadNow(model, onProgress);
			loads.set(model.id, going);
			going.catch(() => loads.delete(model.id));
		}
		return loads.get(model.id);
	}

	/** Ask it to finish, then close the pipe, which ends it and everything it started. A later load starts it again. */
	async function stop() {
		stops++;
		const child = running?.child ?? (await starting?.catch(() => null))?.child;
		running = null;
		loads.clear();
		ids.clear();
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		const ended = new Promise((done) => child.once("exit", done));
		child.stdin.write('{"type":"shutdown"}\n');
		await Promise.race([ended, pause(2_000)]);
		child.stdin.end();
		await Promise.race([ended, pause(1_500)]);
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}

	return { load, stop, up, key, close: () => ((closed = true), stop()) };
}

async function read(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > LARGEST_REQUEST) throw new Error("too large");
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The address Alpha answers from: the chosen model under its short name, on this computer only.
 *
 * Every chat opens with the same long instructions, and a computer with no graphics card needs half a minute or
 * more to read them. The engine keeps what it has read, so the last ones are kept in the file `instructions` and
 * read again as soon as the model is loaded, before anyone has asked anything.
 */
export async function serveModel({ engine, model, instructions, log = () => {} }) {
	const key = randomBytes(24).toString("hex");
	let known = await readFile(instructions, "utf8").catch(() => "");
	const complete = async (modelId, body, signal) => {
		const { origin } = await engine.up();
		return fetch(`${origin}/v1/chat/completions`, {
			method: "POST",
			signal,
			headers: { authorization: `Bearer ${engine.key}`, "content-type": "application/json" },
			// These models think at length unless told not to, and on an ordinary computer that is minutes.
			body: JSON.stringify({ ...body, model: modelId, reasoning_effort: "none" }),
		});
	};
	async function readAhead() {
		const began = Date.now();
		const seconds = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
		const modelId = await engine.load(model);
		log(`[engine] loaded ${model.id} in ${seconds()}`);
		if (!known) return;
		const messages = [{ role: "system", content: known }, { role: "user", content: "Hello" }];
		await (await complete(modelId, { messages, max_tokens: 1 })).text();
		log(`[engine] read the instructions after ${seconds()}`);
	}
	function remember({ messages }) {
		const [first] = messages ?? [];
		if (first?.role !== "system" || typeof first.content !== "string" || first.content.length < LONG_INSTRUCTIONS || first.content === known) return;
		known = first.content;
		writeFile(instructions, known, { mode: 0o600 }).catch((err) => log(`[engine] ${err.message}`));
	}
	const reply = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
	const problem = (res, status, message) => reply(res, status, { error: { message, type: "server_error" } });

	const server = createServer(async (req, res) => {
		if (!same(req.headers.authorization ?? "", `Bearer ${key}`)) return problem(res, 401, "No key.");
		if (req.method === "GET" && req.url === "/v1/models") return reply(res, 200, { object: "list", data: [{ id: model.id, object: "model", owned_by: "this-computer" }] });
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") return problem(res, 404, "Not found.");
		const gone = new AbortController();
		res.on("close", () => gone.abort());
		try {
			const body = await read(req);
			const modelId = await engine.load(model);
			if (gone.signal.aborted) return;
			remember(body);
			const answer = await complete(modelId, body, gone.signal);
			res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
			// The engine's own id for the model says nothing to a person, so the answer carries the short name.
			const [theirs, ours] = [`"model":${JSON.stringify(modelId)}`, `"model":${JSON.stringify(model.id)}`];
			let rest = "";
			for await (const text of answer.body.pipeThrough(new TextDecoderStream())) {
				const lines = (rest + text).split("\n");
				rest = lines.pop();
				if (lines.length) res.write(`${lines.join("\n")}\n`.replaceAll(theirs, ours));
			}
			res.end(rest.replaceAll(theirs, ours));
		} catch (err) {
			if (gone.signal.aborted) return;
			log(`[engine] ${err.message}`);
			if (res.headersSent) res.destroy();
			else problem(res, 503, "The model on this computer did not answer.");
		}
	});
	await new Promise((done, failed) => server.once("error", failed).listen({ port: 0, host: HOST, exclusive: true }, done));
	readAhead().catch((err) => log(`[engine] ${err.message}`));
	return { baseUrl: `http://${HOST}:${server.address().port}/v1`, key, close: () => (server.closeAllConnections(), server.close()) };
}
