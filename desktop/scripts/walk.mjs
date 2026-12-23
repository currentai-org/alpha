// Installs the built app and uses its real window: the model page comes first, a key goes into the system's
// keychain and is read back after quitting, a chat is answered, and nothing stays running. CI runs it on macOS
// and Windows; scripts/smoke.mjs checks the server itself, on every system and without a window.
//
//   node scripts/walk.mjs <installer> <folder for screenshots>
//
// It uses the computer's real applications folder, keychain and data folder, so it runs only in CI.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startStubModel, STUB_ANSWER, STUB_KEY, STUB_MODEL } from "./stub-model.mjs";
import { mac } from "./walk/mac.mjs";
import { windows } from "./walk/windows.mjs";

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export async function walk(app, shots) {
	const missed = [];
	async function until(what, check, seconds = 45) {
		const began = Date.now();
		let last;
		while (Date.now() - began < seconds * 1000) {
			try {
				if (await check()) return console.log(`  ${what} (${((Date.now() - began) / 1000).toFixed(1)} s)`);
			} catch (err) {
				last = err;
			}
			await pause(500);
		}
		throw new Error(`waited ${seconds} s for: ${what}`, { cause: last });
	}
	// Some labels are drawn in capitals, and a webview may report them as drawn.
	const shows = (words) => async () => (await app.text()).toLowerCase().includes(words.toLowerCase());
	async function picture(name) {
		await pause(700);
		try {
			await app.screenshot(join(shots, `${name}.png`));
		} catch (err) {
			missed.push(`screenshot ${name}: ${err.message}`);
		}
	}
	async function leave(way) {
		assert(app.running("alpha-node") > 0, "the server runs while the window is open");
		await app.leave(way);
		await until(`${app.exits[way]} ends the app and its server`, () => !app.running("alpha-desktop") && !app.running("alpha-node"), 20);
	}

	const stub = await startStubModel();
	try {
		console.log("Installing");
		assert(!existsSync(app.dataDir), `${app.dataDir} is already there`);
		await app.install();
		for (const name of ["install-secret", "model-key"]) assert(!app.inKeychain(name), `${name} is already in the keychain`);

		console.log("First launch");
		await app.launch();
		await until("the window shows the model page", shows("Choose what answers you"), 180);
		await picture("1-model-page");
		assert(app.inKeychain("install-secret"), "this install's secret is in the keychain");
		assert(!existsSync(join(app.dataDir, "install-secret")), "and not in a file, which is for computers with no keychain");

		console.log("A key");
		await app.focus("button", "Service");
		for (const key of ["down", "end", "return"]) {
			await app.key(key);
			await pause(500);
		}
		await until("another service can be chosen", shows("OpenAI-compatible address"), 10);
		await app.focus("field");
		await app.type(stub.baseUrl);
		await app.focus("secret");
		await app.type(STUB_KEY);
		await app.press("Show its models");
		await until("the service lists its models", shows(STUB_MODEL), 30);
		await picture("2-key-entered");
		await app.press("Use this model");
		let notKept = false;
		await until("the chat opens", async () => {
			const text = await app.text();
			notKept ||= text.includes("no keychain Alpha can use");
			return text.includes("Start chatting");
		});
		await until("the welcome closes", async () => {
			const text = await app.text();
			if (text.includes("Start chatting")) await app.press("Start chatting");
			else return text.includes("AXTextArea");
		}, 30);
		assert(!notKept, "the app does not say the key was lost");
		assert(app.inKeychain("model-key"), "the key is in the keychain");
		const settings = await readFile(join(app.dataDir, "settings.json"), "utf8");
		assert(!settings.includes(STUB_KEY), "and not in the settings file");
		await leave(0);

		console.log("Opened again");
		await app.launch();
		await until("the chat opens without asking for the key", shows("AXTextArea"));
		// The page is drawn before its script runs, and until then Enter only adds a line.
		await pause(5000);
		// The stand-in refuses any other key, so an answer means the right one came back from the keychain.
		await app.focus("area");
		await app.type("What is a potluck?");
		await app.key("return");
		await until("the model answers", shows(STUB_ANSWER.split(" ").slice(-3).join(" ")));
		await picture("3-chat-after-reopening");
		await leave(1);
		console.log("\nAll good.");
	} catch (err) {
		await picture("failed");
		console.error(await Promise.resolve().then(app.text).catch((e) => `The window could not be read: ${e.message}`));
		console.error(await readFile(app.log, "utf8").then((log) => log.split("\n").slice(-60).join("\n"), () => "There is no server log."));
		throw err;
	} finally {
		stub.close();
		for (const what of missed) console.log(`Not captured: ${what}`);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	assert(process.env.CI, "This uses the real keychain and data folder of whoever runs it. It is for CI.");
	const [installer, shots] = process.argv.slice(2).map((path) => resolve(path));
	const system = { darwin: mac, win32: windows }[process.platform];
	assert(installer && shots && system, "usage, on macOS or Windows: node scripts/walk.mjs <installer> <folder for screenshots>");
	await mkdir(shots, { recursive: true });
	await walk(system({ id: "org.aipotluck.alpha", installer, work: await mkdtemp(join(tmpdir(), "alpha-walk-")) }), shots);
}
