// The parts of the walk that are Windows' own: the installer, the Credential Manager, and the window.
import { execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { devtools } from "./devtools.mjs";

const PORT = 9333;
const run = (file, args, options) => execFileSync(file, args, { encoding: "utf8", timeout: 120_000, ...options });
const powershell = (script, env) => run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, ...env } });

export function windows({ id, installer }) {
	const local = process.env.LOCALAPPDATA;
	const page = devtools(PORT);
	return {
		...page,
		dataDir: join(local, id, "data"),
		log: join(local, id, "logs", "server.log"),
		exits: ["the window's close button", "the window's close button, again"],
		install: () => run(installer, ["/S"], { timeout: 300_000 }),
		launch() {
			const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` };
			spawn(join(local, "Alpha", "alpha-desktop.exe"), { env, detached: true, stdio: "ignore" }).unref();
		},
		// What clicking the X sends. It answers False when the program has no window on the screen.
		leave() {
			const sent = powershell("(Get-Process alpha-desktop).CloseMainWindow()").trim();
			if (sent !== "True") throw new Error(`the window could not be closed: ${sent}`);
		},
		running: (name) => run("tasklist", ["/NH", "/FI", `IMAGENAME eq ${name}.exe`]).split("\n").filter((line) => line.startsWith(name)).length,
		inKeychain: (name) => run("cmdkey", ["/list"]).includes(`${name}.${id}`),
		async screenshot(file) {
			await writeFile(file.replace(/\.png$/, "-page.png"), await page.picture());
			const script = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
				$area = [System.Windows.Forms.SystemInformation]::VirtualScreen
				$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
				[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
				$image.Save($env:SHOT)`;
			powershell(script, { SHOT: file });
		},
	};
}
