import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSettings, writeSettings } from "./settings.mjs";

async function inFolder(run) {
	const folder = await mkdtemp(join(tmpdir(), "alpha-settings-"));
	try {
		await run(folder);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

test("the first start makes an owner and later starts keep them", () =>
	inFolder(async (folder) => {
		const first = await readSettings(folder);
		assert.match(first.ownerId, /^[0-9a-f]{24}$/);
		await writeSettings(folder, { ...first, port: 4100 });
		assert.deepEqual(await readSettings(folder), { ...first, port: 4100 });
	}));

test("two installs never share an owner", () =>
	inFolder((a) => inFolder(async (b) => assert.notEqual((await readSettings(a)).ownerId, (await readSettings(b)).ownerId))));

test("a damaged file stops the start and is left as it was, so no second owner replaces the first", () =>
	inFolder(async (folder) => {
		const file = join(folder, "settings.json");
		for (const text of ["", "{", '{"version":1}', '{"version":2,"ownerId":"0123456789abcdef01234567"}']) {
			await writeFile(file, text);
			await assert.rejects(readSettings(folder));
			assert.equal(await readFile(file, "utf8"), text);
		}
	}));

test("only the person can read the file", { skip: process.platform === "win32" }, () =>
	inFolder(async (folder) => {
		await readSettings(folder);
		assert.equal((await stat(join(folder, "settings.json"))).mode & 0o777, 0o600);
	}));
