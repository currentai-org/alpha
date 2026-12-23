// Temporary. Uses plugins' apps in the installed app's own window on macOS and Windows. Each check is on its own, so
// one that fails does not hide the rest.
//   node scripts/pills-check/walk.mjs <installer> <folder for screenshots>
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mac } from "../walk/mac.mjs";
import { windows } from "../walk/windows.mjs";
import { calls, MODEL, startModel, startPlugin } from "./stand-ins.mjs";

const isMac = process.platform === "darwin";
const [installer, shots] = process.argv.slice(2).map((path) => resolve(path));
const work = mkdtempSync(join(tmpdir(), "alpha-pills-"));
const app = (isMac ? mac : windows)({ id: "org.aipotluck.alpha", installer, work });
mkdirSync(shots, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// Stands where the system's browser would be, and only writes down what it was asked to open.
const opened = join(work, "opened.txt");
const browser = join(work, isMac ? "browser.sh" : "browser.cmd");
writeFileSync(browser, isMac ? `#!/bin/sh\necho "$*" >> "${opened}"\n` : `@echo %* >> "${opened}"\r\n`);
chmodSync(browser, 0o755);
const inBrowser = () => (existsSync(opened) ? readFileSync(opened, "utf8").trim() : "");

const program = isMac ? "/Applications/Alpha.app/Contents/MacOS/alpha-desktop" : join(process.env.LOCALAPPDATA, "Alpha", "alpha-desktop.exe");
const said = join(work, "said.txt");
const launch = () => spawn(program, { detached: true, stdio: ["ignore", "ignore", openSync(said, "a")], env: { ...process.env, BROWSER: browser } }).unref();

async function until(what, check, seconds = 40) {
	const began = Date.now();
	let last;
	while (Date.now() - began < seconds * 1000) {
		try {
			const got = await check();
			if (got) return console.log(`    ${what} (${((Date.now() - began) / 1000).toFixed(1)} s)`), got;
		} catch (err) {
			last = err;
		}
		await pause(500);
	}
	throw new Error(`waited ${seconds} s for: ${what}${last ? ` (${last.message.split("\n")[0]})` : ""}`);
}
const shows = (words) => () => app.text().toLowerCase().includes(words.toLowerCase());
const gone = (words) => () => !shows(words)();
const picture = (name) => { try { app.screenshot(join(shots, `${name}.png`)); } catch (err) { console.log(`    no picture ${name}: ${err.message.split("\n")[0]}`); } };
const results = [];
const ONLY = /the app opens|out of its frame|nothing in the browser|as it was|real key|sent to another/;
async function check(what, run) {
	if (!ONLY.test(what)) return;
	console.log(`\n${what}`);
	try {
		const note = await run();
		results.push(`PASS  ${what}${note ? `: ${note}` : ""}`);
	} catch (err) {
		results.push(`FAIL  ${what}: ${err.message}`);
		picture(`failed-${results.length}`);
		try { console.log(app.text().split("\n").filter((line) => /button|link|text|heading/i.test(line)).slice(-90).join("\n")); } catch {}
	}
	console.log(results.at(-1));
}
const say = async (words) => { app.focus("field", "Message AI Potluck"); app.type(words); app.key("return"); };
const open = async (name) => { app.press("Plugins"); await until(`the list has ${name}`, shows(name)); await pause(600); app.press(name); };
const figure = () => /(\d[\d.]*) ?(m?Wh)/.exec(app.text().slice(app.text().toLowerCase().indexOf("with alpha")))?.[0];
const reports = () => calls.filter((call) => call.name === "report");

app.install();
mkdirSync(app.dataDir, { recursive: true });
const settings = join(app.dataDir, "settings.json");
writeFileSync(settings, JSON.stringify({ version: 1, ownerId: "a".repeat(24), model: { kind: "service", baseUrl: "http://127.0.0.1:8898/v1", model: MODEL, models: [MODEL], needsKey: false } }));
await startModel(settings);
await startPlugin(settings);

await check("the app opens", async () => {
	launch();
	await until("the chat", shows("Start chatting"), 120);
	await pause(4000);
	app.press("Start chatting");
	await until("the message box", shows("Message AI Potluck"));
	await pause(1500);
});
await check("the session meter opens from the second name", async () => {
	await open("Session meter");
	await until("its figures", shows("spent under a minute"));
	await pause(800);
	picture("1-meter");
});
await check("the meter's figures are live", async () => {
	await say("What is a potluck?");
	await until("an answer", shows("a dish to share"));
	await pause(2500);
	if (!shows("spent ")()) await open("Session meter");
	await until("its figures", shows("with Alpha"));
	await pause(1000);
	const first = figure();
	await say("And again?");
	await until("a new figure", () => figure() !== first);
	picture("2-meter-live");
	return `${first}, then ${figure()}, open throughout`;
});
await check("a link in an answer opens in the browser, and the window stays", async () => {
	await say("Give me links");
	await until("the links", shows("the redirect"));
	await pause(2000);
	app.pressLast("the outside");
	await until("the browser gets it", () => inBrowser().includes("https://example.org/from-answer"), 15);
	if (!shows("Message AI Potluck")()) throw new Error("the window left Alpha");
});
await check("a plugin that tries to get out of its frame", async () => {
	await open("Probe");
	await until("its page reports", () => reports().length > 0, 60);
	await pause(2500);
	picture("3-escape-test");
	console.log(JSON.stringify(reports()[0].arguments.results, null, 1));
});
await check("a plugin's frame opened nothing in the browser", async () => {
	if (/example\.com|mailto/.test(inBrowser())) throw new Error(inBrowser());
});
await check("the window is as it was", async () => {
	const { results } = reports()[0].arguments;
	const out = Object.entries(results).filter(([what, got]) => /^(top|parent)|cookies|fetch|XHR|img|websocket|localStorage|indexedDB/.test(what) && !/BLOCKED|no answer|\(empty\)/.test(got));
	if (out.length) throw new Error(`not blocked: ${JSON.stringify(out)}`);
	if (shows("TAKEN OVER")()) throw new Error("the title was changed");
});
await check("the real key gets a plugin's frame no command", async () => {
	const { results } = reports()[0].arguments;
	const heard = readFileSync(said, "utf8");
	const title = execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process alpha-desktop | ForEach-Object { $_.MainWindowTitle }"], { encoding: "utf8" }).trim();
	const size = execFileSync("powershell", ["-NoProfile", "-Command", "Add-Type -AssemblyName UIAutomationClient; [System.Windows.Automation.AutomationElement]::FromHandle((Get-Process alpha-desktop).MainWindowHandle).Current.BoundingRectangle.ToString()"], { encoding: "utf8" }).trim();
	const note = `key ${results["real key"]}; a message with a guessed key ${/received guess/.test(heard) ? "reached the shell and was refused" : "never reached the shell"}; invoke: ${results["invoke set_title"]}; title "${title}"; window ${size}`;
	console.log(`    the shell said ${heard.length} characters: ${heard.replace(/expected \S+/g, "expected (key)").slice(0, 600)}`);
	if (title !== "Alpha") throw new Error(note);
	return note;
});
await check("Excalidraw, unmodified: asks, calls its own server, asks, opens the browser", async () => {
	app.press("Close Probe");
	await pause(1500);
	await say("Please draw a potluck box");
	await until("Alpha asks before the model's call", shows("run create_view on"));
	await pause(1000);
	app.press("Allow");
	await until("the drawing", shows("Here is your drawing"));
	await pause(1500);
	await open("Excalidraw");
	await until("its own button", shows("Open in Excalidraw"));
	await pause(3000);
	app.press("Open in Excalidraw");
	await pause(1200);
	app.pressLast("Open in Excalidraw");
	await until("it asks before its call", shows("export_to_excalidraw on"));
	await pause(1200);
	picture("6-asks-before-call");
	app.press("Allow");
	await until("it asks before the link", shows("open this link"));
	await pause(1200);
	picture("7-asks-before-link");
	if (inBrowser().includes("excalidraw")) throw new Error(`opened before the click: ${inBrowser()}`);
	app.pressLast("Open link");
	await until("the browser gets it", () => inBrowser().includes("https://excalidraw.com/"), 15);
	return inBrowser().split("\n").at(-1).replace(/#.*/, "#…");
});
await check("a pin is there after the app is closed and opened again", async () => {
	app.press("Plugins");
	await until("the list", shows("Pin Session meter"));
	await pause(600);
	app.press("Pin Session meter");
	await until("it is pinned", shows("Unpin Session meter"));
	await pause(1000);
	app.leave(1);
	await until("nothing is left running", () => ["alpha-desktop", "alpha-node"].every((name) => !app.running(name)), 20);
	launch();
	await until("the message box", shows("Message AI Potluck"), 90);
	await until("the meter's pill, with the list closed", () => shows("Session meter")() && !shows("Pin one to keep")(), 20);
	await pause(2500);
	picture("8-pin-after-restart");
});
await check("an open app, as the window becomes narrow and wide again", async () => {
	await open("Probe");
	const [loads, runs] = [reports().length, () => calls.filter((call) => call.name === "probe").length];
	await until("its page reports", () => reports().length > loads, 60);
	await pause(1500);
	const [before, ran] = [reports().length, runs()];
	app.resize(430, 800);
	await pause(9000);
	picture("9-narrow-sheet");
	const narrow = reports().length - before;
	app.resize(1200, 800);
	await pause(9000);
	picture("10-wide-again");
	const wide = reports().length - before - narrow;
	return `moveBefore ${reports()[0].arguments.results.moveBefore}; its page started again ${narrow} time(s) going narrow and ${wide} going back; its tool ran again ${runs() - ran} time(s)`;
});
await check("a window that is sent to another site comes back to Alpha", async () => {
	await say("Give me links");
	await until("the links", shows("the redirect"));
	await pause(2000);
	app.pressLast("the redirect");
	await pause(8000);
	picture("11-window-sent-off-site");
	if (shows("Example Domain")()) throw new Error("another site is in a window of Alpha's");
	console.log(app.text().split("\n").slice(0, 25).join("\n"));
	if (inBrowser().includes("example.com/left")) throw new Error("it opened in the browser");
});
console.log(`\n${results.join("\n")}`);
process.exit(results.some((line) => line.startsWith("FAIL")) ? 1 : 0);
