// Alpha's server on one person's computer, started by the desktop shell (desktop/src-tauri). It opens the
// database, puts the local runtime where the app looks for it, and serves the ordinary production build on
// 127.0.0.1. web/src/lib/chat/server/localRuntime.ts says why that runtime is an object and not a setting.
//
// The shell talks to it over its own pipes, never over the network:
// - First line in: { dataDir, channel, enterCode, installSecret, modelKey, hardware? }. Secrets come this way
//   because a process's arguments and environment can be read by the person's other programs. The shell never
//   sends `hardware`: it is for trying the model page as another computer would show it.
// - Lines out that start with `channel` are messages to the shell. Everything else is log text, and
//   the random channel word is what keeps log text from being read as a message.
// - When the pipe in closes, the shell is gone, so this process closes the database and exits.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, openDatabase } from "./database.mjs";
import { serverEnvironment } from "./environment.mjs";
import { createGate } from "./gate.mjs";
import { createLocalModels } from "./local/manager.mjs";
import { readSettings, writeSettings } from "./settings.mjs";

const WEB = new URL("../../web/", import.meta.url);
const RUNTIME = Symbol.for("aipotluck.alpha.localRuntime");
const HOST = "127.0.0.1";
/** Time for the page to show "Starting…", or to read that the key could not be kept. */
const RESTART_AFTER_MS = 800;
const RESTART_AFTER_NOTICE_MS = 7_000;

const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const start = JSON.parse((await lines.next()).value ?? "{}");
const say = (message) => process.stdout.write(`${start.channel} ${JSON.stringify(message)}\n`);

const answers = new Map();
let asked = 0;
/** Ask the shell for something and wait for its answer. */
function ask(message) {
	const id = ++asked;
	say({ ...message, id });
	return new Promise((resolve) => answers.set(id, resolve));
}

let database;
let server;
let localModels;
/** Nothing is served until the app is ready. */
let serve = (_req, res) => res.writeHead(503).end();
let stopping = false;
async function stop(code) {
	if (stopping) return;
	stopping = true;
	// The port stays taken until the database is closed: it is how the next server knows this one is done.
	serve = (_req, res) => res.writeHead(503).end();
	server?.closeAllConnections();
	// Closing waits for the write in progress. The timer is for one that never ends: Postgres recovers from
	// its log on the next start, as after a power cut.
	setTimeout(() => process.exit(code), 5_000).unref();
	await Promise.allSettled([database?.close(), localModels?.close()]);
	process.exit(code);
}

async function listenToShell() {
	for await (const line of lines) {
		if (!line.trim()) continue;
		const message = JSON.parse(line);
		answers.get(message.id)?.(message);
		answers.delete(message.id);
	}
	await stop(0);
}

/**
 * Listen on the port used last time, so what the window stored for this address is still there. The last
 * server holds it until its database is closed, five seconds at most; after that it is another program that
 * has it, and this one takes a new port.
 */
async function listen(port) {
	const attempt = (wanted) =>
		new Promise((resolve, reject) => {
			const onError = (err) => (server.off("listening", onListening), reject(err));
			const onListening = () => (server.off("error", onError), resolve(server.address().port));
			server.once("error", onError).once("listening", onListening).listen({ port: wanted, host: HOST, exclusive: true });
		});
	for (let tries = 0; port && tries < 25; tries++) {
		try {
			return await attempt(port);
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	}
	return attempt(0);
}

async function run() {
	const { dataDir, enterCode, installSecret, modelKey = null } = start;
	if (!dataDir || !start.channel || !enterCode || !installSecret) throw new Error("started without the desktop shell");
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const settings = await readSettings(dataDir);

	// The port comes before the database: having it means the last server has gone, and two processes must
	// never open one database.
	server = createServer((req, res) => serve(req, res));
	const port = await listen(settings.port);
	if (port !== settings.port) await writeSettings(dataDir, Object.assign(settings, { port }));
	const host = `${HOST}:${port}`;

	localModels = createLocalModels({ dataDir, hardware: start.hardware, log: (line) => console.error(line) });
	// A model whose files are gone counts as none, so the model page opens and offers it again.
	if (settings.model?.kind === "builtin" && !(await localModels.has(settings.model.model))) delete settings.model;
	let served = { model: settings.model, modelKey };
	if (settings.model?.kind === "builtin") {
		const { baseUrl, key } = await localModels.serve(settings.model.model);
		served = { model: { ...settings.model, baseUrl }, modelKey: key };
	}

	const filesDir = join(dataDir, "files");
	await mkdir(filesDir, { recursive: true, mode: 0o700 });
	const env = serverEnvironment({ system: process.env, origin: `http://${host}`, filesDir, installSecret, ...served });
	for (const name of Object.keys(process.env)) delete process.env[name];
	Object.assign(process.env, env);

	({ db: database } = await openDatabase(join(dataDir, "database"), fileURLToPath(new URL("drizzle", WEB))));

	const restart = (after) => setTimeout(() => say({ type: "restart" }), after);
	globalThis[RUNTIME] = Object.freeze({
		ownerId: settings.ownerId,
		connectDatabase: () => connect(database),
		modelKey: () => modelKey,
		modelConnection() {
			if (!settings.model) return null;
			const { needsKey, ...model } = settings.model;
			return { ...model, hasKey: modelKey !== null, keyMissing: needsKey && modelKey === null };
		},
		async saveModelConnection({ apiKey, ...model }) {
			const key = apiKey === undefined ? modelKey : apiKey;
			const { kept } = await ask({ type: "keep-model-key", key });
			await writeSettings(dataDir, { ...settings, model: { ...model, needsKey: key !== null } });
			restart(kept ? RESTART_AFTER_MS : RESTART_AFTER_NOTICE_MS);
			return { keyKept: kept };
		},
		localModels: Object.freeze({
			status: localModels.status,
			start: localModels.start,
			cancel: localModels.cancel,
			/** Delete a model. When it is the one in use, start again with none chosen. */
			async remove(id) {
				const inUse = settings.model?.kind === "builtin" && settings.model.model === id;
				await localModels.remove(id);
				if (!inUse) return { restarting: false };
				const { model: _model, ...rest } = settings;
				await writeSettings(dataDir, rest);
				restart(RESTART_AFTER_MS);
				return { restarting: true };
			},
		}),
	});

	const { handler } = await import(new URL("build/handler.js", WEB).href);
	const admit = createGate({ host, enterCode });
	serve = (req, res) => {
		if (admit(req, res)) handler(req, res);
	};
	say({ type: "ready", port });
}

listenToShell().catch(() => stop(1));
run().catch((err) => {
	console.error(err);
	say({ type: "failed", message: err instanceof Error ? err.message : String(err) });
	void stop(1);
});
