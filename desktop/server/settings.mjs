// What the launcher keeps beside the database: `settings.json` in the data folder. No secret goes in it.
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const file = (dataDir) => join(dataDir, "settings.json");

/** @typedef {{ version: 1; ownerId: string; port?: number; model?: object }} Settings */

export async function writeSettings(dataDir, settings) {
	const temporary = `${file(dataDir)}.new`;
	await writeFile(temporary, `${JSON.stringify(settings, null, "\t")}\n`, { mode: 0o600 });
	await rename(temporary, file(dataDir));
}

/** The saved settings, or new ones on a first start. An unreadable file stops the start: carrying on would
 *  make a second owner, who could not see the first one's chats. */
export async function readSettings(dataDir) {
	let text;
	try {
		text = await readFile(file(dataDir), "utf8");
	} catch (err) {
		if (err.code !== "ENOENT") throw err;
		const settings = { version: 1, ownerId: randomBytes(12).toString("hex") };
		await writeSettings(dataDir, settings);
		return settings;
	}
	const settings = JSON.parse(text);
	if (settings.version !== 1 || !/^[0-9a-f]{24}$/.test(settings.ownerId ?? "")) {
		throw new Error("settings.json is damaged or was written by a newer version of Alpha");
	}
	return settings;
}
