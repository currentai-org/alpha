// Gathers what the installer carries: the server (src-tauri/bundle/server) and the Node that runs
// it (src-tauri/bundle/alpha-node-<target>). `tauri build` then packs both beside the shell.
//
//   node scripts/bundle.mjs [--keep-web-build]
//
// Runs on the system it builds for: some packages the server uses are compiled per system.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeFileTrace } from "@vercel/nft";

const DESKTOP = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(DESKTOP, "..");
const OUT = join(DESKTOP, "src-tauri", "bundle");
const SERVER = join(OUT, "server");
const windows = process.platform === "win32";

/** The Node the app runs on: the line in .nvmrc. Checksums from https://nodejs.org/dist/v<version>/SHASUMS256.txt */
const NODE = {
	version: "24.23.0",
	archives: {
		"linux-x64": ["tar.gz", "87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a", "x86_64-unknown-linux-gnu"],
		"linux-arm64": ["tar.gz", "bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd", "aarch64-unknown-linux-gnu"],
		"darwin-x64": ["tar.gz", "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666", "x86_64-apple-darwin"],
		"darwin-arm64": ["tar.gz", "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6", "aarch64-apple-darwin"],
		"win32-x64": ["zip", "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772", "x86_64-pc-windows-msvc"],
	},
};

const step = (text) => console.log(`\n» ${text}`);
function pnpm(args, options) {
	// pnpm is a .cmd file on Windows, which only a shell can start. Every argument is a constant from this file.
	execFileSync("pnpm", args, { stdio: "inherit", shell: windows, ...options });
}

async function buildWeb() {
	step("Building the app");
	const { DEPLOY_ENV: _d, VERCEL: _v, VERCEL_ENV: _e, ...env } = process.env;
	pnpm(["exec", "vite", "build"], {
		cwd: join(REPO, "web"),
		env: { NODE_OPTIONS: "--max-old-space-size=6144", ...env, CI: "true", ALPHA_DESKTOP_BUILD: "1", ADAPTER: "node", APP_SURFACE: "chat" },
	});
}

/** The app's production packages as plain folders: pnpm's usual links do not survive an installer. */
async function installPackages(root) {
	step("Installing the server's packages");
	for (const path of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "web/package.json", "web/stub", "packages/alpha-ds/package.json"]) {
		await cp(join(REPO, path), join(root, path), { recursive: true });
	}
	pnpm(
		["install", "--frozen-lockfile", "--prod", "--ignore-scripts", "--filter", "aipotluck-web...", "--config.node-linker=hoisted"],
		{ cwd: root, env: { ...process.env, CI: "true" } }
	);
}

/** The licence files of every package that is kept: handing out a build carries their terms along. */
async function copyLicences(base, files) {
	const packages = new Set([...files].map((path) => /^.*node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/.exec(path)?.[0]).filter(Boolean));
	for (const folder of packages) {
		if (folder.startsWith("desktop")) continue;
		for (const name of await readdir(join(base, folder))) {
			if (!/^(licen[cs]e|notice|copying|third.?party)/i.test(name)) continue;
			await cp(join(base, folder, name), join(SERVER, folder, name), { recursive: true, dereference: true });
		}
	}
}

async function gatherServer(root) {
	step("Keeping the files the server can reach");
	const notAMap = (path) => !path.endsWith(".map");
	await cp(join(REPO, "web/build"), join(root, "web/build"), { recursive: true, filter: notAMap });
	await cp(join(REPO, "web/drizzle"), join(root, "web/drizzle"), { recursive: true });
	await cp(join(DESKTOP, "server"), join(root, "desktop/server"), { recursive: true, filter: (path) => !path.endsWith(".test.mjs") });
	// PGlite reads its .wasm and .data files by name at run time, so its folder goes in whole, less the
	// builds and extensions nothing here loads.
	const pglite = await realpath(join(DESKTOP, "node_modules/@electric-sql/pglite"));
	await cp(pglite, join(root, "desktop/node_modules/@electric-sql/pglite"), {
		recursive: true,
		filter: (path) => notAMap(path) && !/\.(tar\.gz|cjs|cts|d\.ts)$/.test(path),
	});

	const base = await realpath(root);
	const serverFiles = (await readdir(join(base, "web/build"), { recursive: true }))
		.filter((path) => path.endsWith(".js") && !path.startsWith("client"))
		.map((path) => join(base, "web/build", path));
	const { fileList } = await nodeFileTrace([join(base, "desktop/server/main.mjs"), ...serverFiles], {
		base,
		processCwd: join(base, "web"),
		// Between two Windows drives there is no relative path, so a file outside `base` arrives here absolute.
		ignore: (path) => isAbsolute(path),
	});

	await rm(SERVER, { recursive: true, force: true });
	for (const folder of ["web/build", "web/drizzle", "desktop"]) {
		await cp(join(base, folder), join(SERVER, folder), { recursive: true });
	}
	for (const path of fileList) {
		if (/^(web[\\/](build|drizzle)|desktop)[\\/]/.test(path) || (await stat(join(base, path))).isDirectory()) continue;
		await mkdir(dirname(join(SERVER, path)), { recursive: true });
		await cp(join(base, path), join(SERVER, path), { dereference: true });
	}
	await copyLicences(base, fileList);
	await writeFile(join(SERVER, "package.json"), '{ "private": true, "type": "module" }\n');
	await cp(join(REPO, "LICENSE"), join(SERVER, "LICENSE"));
	await cp(join(REPO, "THIRD_PARTY_NOTICES.md"), join(SERVER, "THIRD_PARTY_NOTICES.md"));
	await cp(join(REPO, "web/LICENSE.chat-ui"), join(SERVER, "web/LICENSE.chat-ui"));
}

async function fetchNode(work) {
	const system = `${process.platform}-${process.arch}`;
	const known = NODE.archives[system];
	if (!known) throw new Error(`no desktop build for ${system}`);
	const [kind, sha256, target] = known;
	const name = `node-v${NODE.version}-${system.replace("win32", "win")}`;
	step(`Fetching Node ${NODE.version} for ${system}`);
	const res = await fetch(`https://nodejs.org/dist/v${NODE.version}/${name}.${kind}`);
	if (!res.ok) throw new Error(`nodejs.org answered ${res.status}`);
	const archive = Buffer.from(await res.arrayBuffer());
	const got = createHash("sha256").update(archive).digest("hex");
	if (got !== sha256) throw new Error(`${name}.${kind} has checksum ${got}, expected ${sha256}`);
	const file = join(work, `node.${kind}`);
	await writeFile(file, archive);
	const binary = windows ? "node.exe" : "bin/node";
	// Windows ships a tar that also reads zip; Git's tar, which may come first on the path, does not.
	const tar = windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
	execFileSync(tar, ["-xf", file, "-C", work, `${name}/${binary}`, `${name}/LICENSE`]);
	const into = join(OUT, `alpha-node-${target}${windows ? ".exe" : ""}`);
	await rm(into, { force: true });
	await cp(join(work, name, binary), into);
	await cp(join(work, name, "LICENSE"), join(SERVER, "LICENSE.node"));
}

async function size(folder) {
	const entries = await readdir(folder, { recursive: true, withFileTypes: true });
	const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
	const sizes = await Promise.all(files.map(async (path) => [(await stat(path)).size, path]));
	return { files, bytes: sizes.reduce((sum, [n]) => sum + n, 0) };
}

const keep = process.argv.includes("--keep-web-build");
if (!keep) await buildWeb();
// A hosted build has the mode compiled out and would only show a sign-in page.
const built = await readFile(join(REPO, "web/build/client/_app/version.json"), "utf8").catch(() => null);
if (!built) throw new Error("web/build is missing; run without --keep-web-build");

const work = await mkdtemp(join(tmpdir(), "alpha-desktop-"));
try {
	await mkdir(OUT, { recursive: true });
	await installPackages(work);
	await gatherServer(work);
	await fetchNode(work);
} finally {
	await rm(work, { recursive: true, force: true });
}
const { files, bytes } = await size(SERVER);
console.log(`\n${relative(REPO, SERVER)}: ${files.length} files, ${Math.round(bytes / 1e6)} MB`);
const native = files.filter((path) => /\.(node|dylib|dll)$|\.so(\.|$)/.test(path));
console.log(`Compiled for this system:\n${native.map((path) => `  ${relative(SERVER, path)}`).join("\n")}`);
