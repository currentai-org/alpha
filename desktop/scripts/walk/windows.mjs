// The parts of the walk that are Windows' own: the installer, the Credential Manager, and the window.
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KEYS = { down: "{DOWN}", end: "{END}", return: "{ENTER}" };
const run = (file, args, options) => execFileSync(file, args, { encoding: "utf8", timeout: 120_000, ...options });
const powershell = (args, env) => run("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
const helper = fileURLToPath(new URL("window-windows.ps1", import.meta.url));

export function windows({ id, installer }) {
	const local = process.env.LOCALAPPDATA;
	const pids = (name) =>
		run("tasklist", ["/NH", "/FO", "CSV", "/FI", `IMAGENAME eq ${name}.exe`])
			.split("\n")
			.filter((line) => line.startsWith(`"${name}`))
			.map((line) => line.split('","')[1]);
	const inWindow = (...args) => powershell(["-File", helper, pids("alpha-desktop")[0] ?? "0", ...args]);
	return {
		dataDir: join(local, id, "data"),
		log: join(local, id, "logs", "server.log"),
		exits: ["the window's close button", "the window's close button, again"],
		install: () => run(installer, ["/S"], { timeout: 300_000 }),
		launch: () => spawn(join(local, "Alpha", "alpha-desktop.exe"), { detached: true, stdio: "ignore" }).unref(),
		// What clicking the X sends. It answers False when the program has no window on the screen.
		leave() {
			const sent = powershell(["-Command", "(Get-Process alpha-desktop).CloseMainWindow()"]).trim();
			if (sent !== "True") throw new Error(`the window could not be closed: ${sent}`);
		},
		running: (name) => pids(name).length,
		inKeychain: (name) => run("cmdkey", ["/list"]).includes(`${name}.${id}`),
		screenshot(file) {
			const script = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
				$area = [System.Windows.Forms.SystemInformation]::VirtualScreen
				$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
				[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
				$image.Save($env:SHOT)`;
			powershell(["-Command", script], { SHOT: file });
		},
		text: () => inWindow("tree"),
		press: (name) => inWindow("press", name),
		focus: (kind, name = "") => inWindow("focus", kind, name),
		// SendKeys gives these characters a meaning of their own unless they are in braces.
		type: (text) => inWindow("keys", text.replace(/[+^%~(){}[\]]/g, "{$&}")),
		key: (name) => inWindow("keys", KEYS[name]),
	};
}
