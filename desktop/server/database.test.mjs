import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { connect, messageFramer, openDatabase } from "./database.mjs";

const startup = Buffer.from([0, 0, 0, 8, 0, 3, 0, 0]);
const query = Buffer.concat([Buffer.from("Q"), Buffer.from([0, 0, 0, 6]), Buffer.from("x\0")]);
const terminate = Buffer.from([0x58, 0, 0, 0, 4]);

test("messages come out whole however the bytes are cut", () => {
	const all = Buffer.concat([startup, query, query]);
	for (let cut = 1; cut < all.length; cut++) {
		const frame = messageFramer();
		assert.deepEqual([...frame(all.subarray(0, cut)), ...frame(all.subarray(cut))], [startup, query, query]);
	}
});

test("one connection closing does not stop the database for the others", () => {
	const frame = messageFramer();
	assert.deepEqual(frame(Buffer.concat([startup, query, terminate])), [startup, query]);
});

test("Alpha's own migrations run, and what is written is there after closing and opening again", async () => {
	const folder = await mkdtemp(join(tmpdir(), "alpha-database-"));
	const migrations = fileURLToPath(new URL("../../web/drizzle", import.meta.url));
	const client = (db) => postgres("postgres://postgres@in-process/postgres", { max: 1, ssl: false, socket: () => connect(db) });
	try {
		const first = await openDatabase(join(folder, "database"), migrations);
		let sql = client(first.db);
		await sql`create table kept (word text)`;
		await sql.begin((tx) => tx`insert into kept values ('here')`);
		await assert.rejects(sql.begin(async (tx) => (await tx`insert into kept values ('undone')`, Promise.reject(new Error("stop")))));
		await sql.end();
		await first.db.close();

		const second = await openDatabase(join(folder, "database"), migrations);
		sql = client(second.db);
		assert.deepEqual([...(await sql`select word from kept`)], [{ word: "here" }]);
		await sql.end();
		await second.db.close();
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});
