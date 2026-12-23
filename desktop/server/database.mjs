// The database: Postgres compiled to WebAssembly (PGlite), running inside the server's own process and
// keeping its files in the data folder. The app reaches it through postgres.js as it reaches any Postgres,
// over a stream that never leaves the process, so no port is open and nothing else can connect.
import { Duplex } from "node:stream";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const TERMINATE = "X".charCodeAt(0);

/**
 * Splits what a Postgres client writes into whole protocol messages. The first message has no type byte.
 * Returns the complete ones and keeps the rest for the next chunk. A Terminate ends this connection only,
 * so it is dropped: passed on, it would stop the one backend every connection shares.
 */
export function messageFramer() {
	let pending = Buffer.alloc(0);
	let started = false;
	return (chunk) => {
		pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
		const whole = [];
		let at = 0;
		for (;;) {
			const lengthAt = started ? at + 1 : at;
			if (pending.length < lengthAt + 4) break;
			const end = lengthAt + pending.readInt32BE(lengthAt);
			if (pending.length < end) break;
			if (!started || pending[at] !== TERMINATE) whole.push(pending.subarray(at, end));
			started = true;
			at = end;
		}
		pending = pending.subarray(at);
		return whole;
	};
}

/** A connection to `db`, shaped like the socket postgres.js expects. */
export function connect(db) {
	const frame = messageFramer();
	const stream = new Duplex({
		read() {},
		write(chunk, _encoding, done) {
			const messages = frame(chunk);
			if (!messages.length) return done();
			db.runExclusive(() =>
				db.execProtocolRawStream(Buffer.concat(messages), {
					onRawData: (data) => stream.push(Buffer.from(data)),
				})
			).then(() => done(), done);
		},
		final(done) {
			stream.push(null);
			done();
		},
	});
	// postgres.js closes a connection only when it reads "open" here, as on a net.Socket.
	Object.defineProperty(stream, "readyState", {
		get: () => (stream.destroyed || stream.writableEnded ? "closed" : "open"),
	});
	return stream;
}

/** Open the database in `folder`, bring its tables up to date, and return it. */
export async function openDatabase(folder, migrationsFolder) {
	const isNew = !existsSync(folder);
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const db = await PGlite.create({ dataDir: folder });
	const sql = postgres("postgres://postgres@in-process/postgres", {
		max: 1,
		ssl: false,
		socket: () => connect(db),
		onnotice: () => {},
	});
	try {
		await migrate(drizzle(sql), { migrationsFolder });
	} catch (cause) {
		await db.close().catch(() => {});
		throw new Error("the database could not be updated for this version of Alpha", { cause });
	} finally {
		await sql.end({ timeout: 5 }).catch(() => {});
	}
	return { db, isNew };
}
