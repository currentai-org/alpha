// Runs the bundled server on the bundled Node the way the shell does, with an empty data folder and a
// stand-in model, and walks a first launch: strangers are refused, the model page comes first, a chat is
// answered, and the chat is still there after a restart. No window, so it runs on every system in CI.
//
//   node scripts/smoke.mjs [<folder holding server/ and alpha-node-*>]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startStubModel, STUB_ANSWER, STUB_KEY, STUB_MODEL } from "./stub-model.mjs";

const bundle = resolve(process.argv[2] ?? fileURLToPath(new URL("../src-tauri/bundle", import.meta.url)));
const node = (await readdir(bundle)).find((name) => name.startsWith("alpha-node"));
assert(node, `no alpha-node in ${bundle}`);
const dataDir = await mkdtemp(join(tmpdir(), "alpha-smoke-"));
const installSecret = randomBytes(32).toString("hex");
/** What the server printed, shown only when something fails. */
const log = [];

/** What the shell does: start the server, keep the key, start again when asked, and close the pipe to stop. */
function shell() {
	let modelKey = null;
	let child;
	let restarted;
	async function start() {
		const channel = randomBytes(16).toString("hex");
		const enterCode = randomBytes(32).toString("hex");
		const began = Date.now();
		child = spawn(join(bundle, node), [join(bundle, "server/desktop/server/main.mjs")], {
			stdio: ["pipe", "pipe", "pipe"],
			// What a person's own terminal might hold. None of it may reach the app.
			env: { ...process.env, DATABASE_URL: "postgres://nobody@127.0.0.1:9/none", OPENAI_API_KEY: "sk-not-alphas", ALPHA_FLAGS: "accounts" },
		});
		const process_ = child;
		process_.stdin.write(`${JSON.stringify({ dataDir, channel, enterCode, installSecret, modelKey })}\n`);
		createInterface({ input: process_.stderr }).on("line", (line) => log.push(line));
		const port = await new Promise((ready, failed) => {
			process_.once("exit", (code) => failed(new Error(`the server exited with ${code}`)));
			createInterface({ input: process_.stdout }).on("line", (line) => {
				if (!line.startsWith(`${channel} `)) return log.push(line);
				const message = JSON.parse(line.slice(channel.length + 1));
				if (message.type === "ready") ready(message.port);
				if (message.type === "failed") failed(new Error(message.message));
				if (message.type === "keep-model-key") {
					modelKey = message.key;
					process_.stdin.write(`${JSON.stringify({ id: message.id, kept: true })}\n`);
				}
				if (message.type === "restart") restarted?.();
			});
		});
		console.log(`  ready in ${((Date.now() - began) / 1000).toFixed(1)} s`);
		return { origin: `http://127.0.0.1:${port}`, enterCode };
	}
	async function stop() {
		const closed = new Promise((done) => child.once("exit", done));
		child.stdin.end();
		assert.equal(await closed, 0, "the server closes cleanly");
	}
	return { start, stop, onRestart: () => new Promise((done) => (restarted = done)), kill: () => child?.kill("SIGKILL") };
}

async function enter({ origin, enterCode }) {
	const res = await fetch(`${origin}/__desktop/enter?code=${enterCode}`);
	assert.equal(res.status, 200, "the window's code lets it in");
	const cookie = res.headers.getSetCookie()[0].split(";")[0];
	const again = await fetch(`${origin}/__desktop/enter?code=${enterCode}`);
	assert.equal(again.status, 403, "the code works once");
	return (path, init = {}) => {
		const body = init.json === undefined ? init.body : JSON.stringify(init.json);
		return fetch(`${origin}${path}`, {
			redirect: "manual",
			...init,
			body,
			headers: { cookie, ...(init.method === "POST" ? { origin } : {}), ...(init.json ? { "content-type": "application/json" } : {}), ...init.headers },
		});
	};
}

/** The status a request gets under another host name, which fetch does not let a caller set. */
const statusAs = (host, origin) =>
	new Promise((done, failed) => get(`${origin}/setup`, { headers: { host } }, (res) => done(res.resume().statusCode)).on("error", failed));

const page = { headers: { accept: "text/html" } };
const app = shell();
const stub = await startStubModel();
try {
	console.log("First launch");
	let at = await app.start();
	for (const path of ["/", "/setup", "/api/models", "/settings"]) {
		assert.equal((await fetch(at.origin + path)).status, 403, `${path} refuses a program without the window's cookie`);
	}
	let window = await enter(at);
	assert.equal(await statusAs("alpha.example", at.origin), 421, "another host name is refused");
	assert.equal((await window("/setup/save", { method: "POST", json: {}, headers: { origin: "https://alpha.example" } })).status, 403, "another site's request is refused");
	const home = await window("/", page);
	assert.deepEqual([home.status, home.headers.get("location")], [303, "/setup"], "the model page comes first");
	assert.equal((await window("/setup", page)).status, 200);
	for (const path of ["/login", "/admin", "/workspace/new"]) {
		assert.equal((await window(path, page)).status, 404, `${path} does not exist here`);
	}

	console.log("Choosing a model");
	const choice = { kind: "service", address: stub.baseUrl, model: STUB_MODEL, offerAll: false };
	const wrongKey = await window("/setup/save", { method: "POST", json: { ...choice, key: "wrong" } });
	assert.deepEqual(await wrongKey.json(), { ok: false, problem: "key" }, "a wrong key is named as such");
	const restart = app.onRestart();
	const saved = await window("/setup/save", { method: "POST", json: { ...choice, key: STUB_KEY } });
	assert.deepEqual(await saved.json(), { ok: true, keyKept: true });
	await restart;
	await app.stop();
	const firstOrigin = at.origin;
	at = await app.start();
	assert.equal(at.origin, firstOrigin, "the address stays the same, so the window keeps what it stored");
	window = await enter(at);

	console.log("A chat");
	assert.equal((await window("/", page)).status, 200, "the chat opens with no sign-in");
	const created = await window("/conversation", { method: "POST", json: { model: STUB_MODEL } });
	assert.equal(created.status, 200, await created.clone().text());
	const { conversationId } = await created.json();
	const form = new FormData();
	form.set("data", JSON.stringify({ inputs: "What is a potluck?", id: crypto.randomUUID(), is_retry: false }));
	const turn = await window(`/conversation/${conversationId}`, { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
	assert.equal(turn.status, 200, await turn.clone().text());
	assert.match(await turn.text(), new RegExp(STUB_ANSWER), "the model's answer arrives");

	console.log("After quitting and opening again");
	await app.stop();
	at = await app.start();
	window = await enter(at);
	const kept = await (await window(`/api/v2/conversations/${conversationId}`)).text();
	assert.match(kept, new RegExp(STUB_ANSWER), "the chat is still there");
	const settings = await readFile(join(dataDir, "settings.json"), "utf8");
	assert(!settings.includes(STUB_KEY) && !settings.includes(installSecret), "settings.json holds no secret");
	assert(existsSync(join(dataDir, "database")), "the database is in the data folder");
	await app.stop();
	console.log("\nAll good.");
} catch (err) {
	console.error(`${log.slice(-60).join("\n")}\n`);
	throw err;
} finally {
	app.kill();
	stub.close();
	await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
