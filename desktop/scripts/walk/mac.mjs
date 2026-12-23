// The parts of the walk that are macOS's own: the .dmg, the login keychain, and the window.
import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = "/Applications/Alpha.app";
const run = (file, args, options) => execFileSync(file, args, { encoding: "utf8", ...options });

export function mac({ id, installer, work }) {
	const helper = join(work, "window-mac");
	// By path, because macOS keeps only the first 16 letters of a process's name.
	const pids = (name) => spawnSync("pgrep", ["-f", `/${name}( |$)`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
	const inWindow = (...args) => run(helper, [pids("alpha-desktop")[0] ?? "0", ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
	return {
		dataDir: join(homedir(), "Library/Application Support", id, "data"),
		log: join(homedir(), "Library/Logs", id, "server.log"),
		exits: ["Quit (Command-Q)", "the window's close button"],
		install() {
			run("swiftc", ["-O", "-o", helper, fileURLToPath(new URL("window-mac.swift", import.meta.url))], { stdio: "inherit" });
			const disk = join(work, "disk");
			// The disk image shows the licence first and waits for a yes.
			run("hdiutil", ["attach", installer, "-nobrowse", "-readonly", "-mountpoint", disk], { input: "Y\n", env: { ...process.env, PAGER: "cat" } });
			run("ditto", [join(disk, "Alpha.app"), APP]);
			run("hdiutil", ["detach", disk, "-force"]);
			run("codesign", ["--verify", "--deep", "--strict", APP], { stdio: "inherit" });
		},
		launch: () => run("open", [APP]),
		leave: (way) => (way === 0 ? inWindow("key", "quit") : inWindow("close")),
		running: (name) => pids(name).length,
		// Without -w, so it asks whether the entry is there and never for what is in it.
		inKeychain: (name) => spawnSync("security", ["find-generic-password", "-s", id, "-a", name]).status === 0,
		screenshot: (file) => run("screencapture", ["-x", file], { timeout: 30_000 }),
		text: () => inWindow("tree"),
		press: (name) => inWindow("press", name),
		focus: (kind, name = "") => inWindow("focus", kind, name),
		type: (text) => inWindow("type", text),
		key: (name) => inWindow("key", name),
	};
}
