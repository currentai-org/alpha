import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { isQuarantined, main, pingHeartbeat, runBackup, s3Credentials, s3Put, throttleCountingFetch } from "./backup.mjs";
import { sha256Hex } from "./sigv4.mjs";

const readFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const fixture = readFixture("aws-cli-putobject.json");
const sessionFixture = readFixture("aws-cli-putobject-session.json");

/** The fixture's x-amz-date as a Date, so the signature is reproducible. */
const signedAt = (f) =>
	new Date(f.headers["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));

/** A fetch that records every call and answers with `status`. */
function recordingFetch(status = 200) {
	const calls = [];
	const fn = async (url, init = {}) => {
		calls.push({ url: String(url), ...init });
		return new Response("", { status });
	};
	return { fn, calls };
}

async function* entries(list) {
	for (const e of list) yield e;
}

for (const [name, f, credentials] of [
	["a static key", fixture, { accessKeyId: fixture.accessKeyId, secretAccessKey: fixture.secretAccessKey }],
	[
		"role credentials with a session token",
		sessionFixture,
		async () => ({
			accessKeyId: sessionFixture.accessKeyId,
			secretAccessKey: sessionFixture.secretAccessKey,
			sessionToken: sessionFixture.sessionToken,
		}),
	],
]) {
	test(`signs a conditional PutObject exactly as the AWS CLI does, with ${name}, key encoding included`, async () => {
		const { fn, calls } = recordingFetch();
		const put = s3Put({ endpoint: f.endpoint, bucket: f.bucket, region: f.region, credentials, fetchImpl: fn, now: () => signedAt(f) });
		const body = Buffer.from(f.body);
		await put(f.key, body, sha256Hex(body));

		assert.equal(calls.length, 1);
		assert.equal(new URL(calls[0].url).pathname, f.url);
		for (const h of Object.keys(f.headers)) assert.equal(calls[0].headers[h], f.headers[h], h);
	});
}

test("a PUT onto a key that is already there (412) counts as written; the store keeps the first copy", async () => {
	const { fn, calls } = recordingFetch(412);
	const put = s3Put({ ...fixture, credentials: fixture, fetchImpl: fn });
	const body = Buffer.from("x");
	await put("snapshots/k", body, sha256Hex(body));
	assert.equal(calls[0].headers["if-none-match"], "*");
});

test("a provider is asked on every PUT, so a run outlasting one set of role credentials signs with the next", async () => {
	const { fn, calls } = recordingFetch();
	let n = 0;
	const credentials = async () => ({ accessKeyId: `ASIA${++n}`, secretAccessKey: "s", sessionToken: `token-${n}` });
	const put = s3Put({ ...fixture, credentials, fetchImpl: fn });
	const body = Buffer.from("x");
	await put("snapshots/a", body, sha256Hex(body));
	await put("snapshots/b", body, sha256Hex(body));
	assert.deepEqual(
		calls.map((c) => c.headers["x-amz-security-token"]),
		["token-1", "token-2"]
	);
	assert.match(calls[1].headers.authorization, /Credential=ASIA2\//);
});

test("s3Credentials: a BACKUP_S3_* key pair wins; without one, the default chain (the instance role on AWS)", () => {
	const chain = () => "the chain";
	assert.deepEqual(s3Credentials({ BACKUP_S3_ACCESS_KEY_ID: "AKID", BACKUP_S3_SECRET_ACCESS_KEY: "s" }, chain), {
		accessKeyId: "AKID",
		secretAccessKey: "s",
	});
	assert.equal(s3Credentials({}, chain), "the chain");
	assert.throws(() => s3Credentials({ BACKUP_S3_ACCESS_KEY_ID: "AKID" }, chain), /BACKUP_S3_SECRET_ACCESS_KEY is not set/);
});

test("a refused PUT fails the put with the store's status, never passes silently", async () => {
	const { fn } = recordingFetch(403);
	const put = s3Put({ ...fixture, credentials: fixture, fetchImpl: fn });
	const body = Buffer.from("x");
	await assert.rejects(put("snapshots/k", body, sha256Hex(body)), /answered 403/);
});

test("copies every file under the dated prefix and writes the manifest last", async () => {
	const puts = [];
	const files = { "users/a/documents/x.txt": "hello", "users/b/conversations/c.json": "{}" };
	const result = await runBackup({
		listEntries: () =>
			entries([
				{ type: "directory", path: "users/a" },
				...Object.keys(files).map((path) => ({ type: "file", path })),
			]),
		download: async (path) => Buffer.from(files[path]),
		put: async (key, body, sha) => puts.push({ key, body: body.toString(), sha }),
		now: () => new Date("2026-09-30T03:00:00Z"),
	});

	assert.deepEqual(
		puts.map((p) => p.key),
		[
			"snapshots/2026-09-30T030000Z/users/a/documents/x.txt",
			"snapshots/2026-09-30T030000Z/users/b/conversations/c.json",
			"snapshots/2026-09-30T030000Z/MANIFEST.json",
		]
	);
	assert.equal(puts[0].sha, sha256Hex("hello"));
	const manifest = JSON.parse(puts[2].body);
	assert.equal(manifest.files, 2);
	assert.equal(manifest.bytes, 7);
	assert.deepEqual(
		manifest.entries.map((e) => e.path),
		Object.keys(files)
	);
	assert.equal(result.files, 2);
	assert.equal(result.snapshot, "2026-09-30T030000Z");
});

test("a second run the same day writes a snapshot of its own, so its manifest never describes the first run's bytes", async () => {
	const keys = [];
	const run = (at) =>
		runBackup({
			listEntries: () => entries([{ type: "file", path: "users/a/x.txt" }]),
			download: async () => Buffer.from("v"),
			put: async (key) => keys.push(key),
			now: () => new Date(at),
		});
	await run("2026-09-30T03:00:00Z");
	await run("2026-09-30T09:15:07Z");
	const prefixes = new Set(keys.map((k) => k.split("/").slice(0, 2).join("/")));
	assert.deepEqual([...prefixes], ["snapshots/2026-09-30T030000Z", "snapshots/2026-09-30T091507Z"]);
});

test("never copies a quarantined upload, only counts it", async () => {
	const puts = [];
	const downloads = [];
	const result = await runBackup({
		listEntries: () =>
			entries([
				{ type: "file", path: "users/a/quarantine/match.jpg" },
				{ type: "file", path: "users/a/documents/ok.txt" },
			]),
		download: async (path) => {
			downloads.push(path);
			return Buffer.from("x");
		},
		put: async (key) => puts.push(key),
	});
	assert.deepEqual(downloads, ["users/a/documents/ok.txt"]);
	assert.ok(!puts.some((k) => k.includes("quarantine")));
	assert.equal(result.quarantined, 1);
	assert.equal(result.files, 1);
});

test("quarantine match is the users/<id>/quarantine/ folder, not any path containing the word", () => {
	assert.equal(isQuarantined("users/u1/quarantine/a.png"), true);
	assert.equal(isQuarantined("users/u1/documents/quarantine/a.png"), false);
	assert.equal(isQuarantined("users/u1/documents/quarantine-notes.txt"), false);
});

test("a file deleted between listing and download is skipped and counted", async () => {
	const result = await runBackup({
		listEntries: () => entries([{ type: "file", path: "users/a/documents/gone.txt" }]),
		download: async () => null,
		put: async () => {},
	});
	assert.equal(result.vanished, 1);
	assert.equal(result.files, 0);
});

test("a PUT that keeps failing stops the run before the manifest is written", async () => {
	const puts = [];
	await assert.rejects(
		runBackup({
			listEntries: () => entries([{ type: "file", path: "users/a/documents/x.txt" }]),
			download: async () => Buffer.from("x"),
			put: async (key) => {
				puts.push(key);
				throw new Error("PUT answered 500");
			},
			retry: async (fn) => fn(),
		}),
		/500/
	);
	assert.ok(!puts.some((k) => k.endsWith("MANIFEST.json")));
});

const ENV = {
	HF_BUCKETS_REPO: "buckets/example/custodial",
	BACKUP_HF_TOKEN: "hf_read_only_example",
	BACKUP_S3_ENDPOINT: "https://s3.example.test",
	BACKUP_S3_BUCKET: "backup",
	BACKUP_S3_REGION: "eu-central-1",
	BACKUP_S3_ACCESS_KEY_ID: "AKIDEXAMPLE",
	BACKUP_S3_SECRET_ACCESS_KEY: "secret",
	SLACK_ALERT_WEBHOOK: "https://hooks.example.test/alert",
	BACKUP_HEARTBEAT_URL: "https://heartbeat.example.test/ping",
	BACKUP_ENV_LABEL: "preview",
};

function fakeHub(files, { listError } = {}) {
	return {
		listFiles: async function* () {
			if (listError) throw listError;
			for (const path of Object.keys(files)) yield { type: "file", path };
		},
		downloadFile: async ({ path }) => new Blob([files[path]]),
	};
}

test("main: a failed run alerts the alerts channel, exits 1 and pings the heartbeat's failure URL", async () => {
	const { fn, calls } = recordingFetch();
	const code = await main(ENV, { fetchImpl: fn, hub: fakeHub({}, { listError: new Error("401 Unauthorized") }) });
	assert.equal(code, 1);
	const alert = calls.find((c) => c.url === ENV.SLACK_ALERT_WEBHOOK);
	assert.ok(alert, "no alert posted");
	assert.match(JSON.parse(alert.body).text, /Storage backup \(preview\) failed: 401 Unauthorized/);
	assert.ok(!calls.some((c) => c.url === ENV.BACKUP_HEARTBEAT_URL), "a failed run must not ping success");
	assert.ok(calls.some((c) => c.url === `${ENV.BACKUP_HEARTBEAT_URL}/fail`), "no failure ping");
});

test("main: a missing setting fails loud rather than running half-configured", async () => {
	const { fn, calls } = recordingFetch();
	const { BACKUP_S3_BUCKET: _, ...env } = ENV;
	const code = await main(env, { fetchImpl: fn, hub: fakeHub({}) });
	assert.equal(code, 1);
	assert.match(JSON.parse(calls[0].body).text, /BACKUP_S3_BUCKET is not set/);
});

test("main: a good run pings the heartbeat and posts nothing to Slack", async () => {
	const { fn, calls } = recordingFetch();
	const code = await main(ENV, { fetchImpl: fn, hub: fakeHub({ "users/a/documents/x.txt": "hi" }) });
	assert.equal(code, 0);
	assert.ok(calls.some((c) => c.url === ENV.BACKUP_HEARTBEAT_URL));
	assert.ok(!calls.some((c) => c.url.endsWith("/fail")));
	assert.ok(!calls.some((c) => c.url === ENV.SLACK_ALERT_WEBHOOK));
	assert.equal(calls.filter((c) => c.method === "PUT").length, 2);
});

test("main: a heartbeat that cannot be reached leaves a good run good, and logs no URL", async () => {
	const { fn: record, calls } = recordingFetch();
	const fn = async (url, init) => {
		if (String(url).startsWith(ENV.BACKUP_HEARTBEAT_URL)) throw new TypeError("fetch failed");
		return record(url, init);
	};
	const errors = [];
	const original = console.error;
	console.error = (line) => errors.push(String(line));
	let code;
	try {
		code = await main(ENV, { fetchImpl: fn, hub: fakeHub({ "users/a/documents/x.txt": "hi" }) });
	} finally {
		console.error = original;
	}
	assert.equal(code, 0);
	assert.ok(!calls.some((c) => c.url === ENV.SLACK_ALERT_WEBHOOK), "a lost ping is not a failed backup");
	assert.ok(errors.some((l) => /"heartbeat":"ok"/.test(l)), "the lost ping is not logged");
	assert.ok(!errors.some((l) => l.includes(ENV.BACKUP_HEARTBEAT_URL)), "the heartbeat URL, a secret, was logged");
});

test("pingHeartbeat: the failure URL is <url>/fail, with or without a trailing slash, and no URL pings nothing", async () => {
	const { fn, calls } = recordingFetch();
	await pingHeartbeat("https://uptime.example.test/api/v1/heartbeat/tok/", false, fn);
	await pingHeartbeat("https://uptime.example.test/api/v1/heartbeat/tok", false, fn);
	await pingHeartbeat("", false, fn);
	await pingHeartbeat(undefined, true, fn);
	assert.deepEqual(
		calls.map((c) => c.url),
		["https://uptime.example.test/api/v1/heartbeat/tok/fail", "https://uptime.example.test/api/v1/heartbeat/tok/fail"]
	);
});

test("main: a bucket below BACKUP_MIN_FILES alerts even though the copy succeeded", async () => {
	const { fn, calls } = recordingFetch();
	const code = await main({ ...ENV, BACKUP_MIN_FILES: "5" }, { fetchImpl: fn, hub: fakeHub({ "users/a/documents/x.txt": "hi" }) });
	assert.equal(code, 0);
	const alert = calls.find((c) => c.url === ENV.SLACK_ALERT_WEBHOOK);
	assert.match(JSON.parse(alert.body).text, /held 1 files, below the expected minimum of 5/);
});

/** Runs `fn` with console.log captured, and returns each logged line parsed. */
async function loggedLines(fn) {
	const lines = [];
	const original = console.log;
	console.log = (line) => lines.push(JSON.parse(line));
	try {
		return { result: await fn(), lines };
	} finally {
		console.log = original;
	}
}

test("main: with no store configured it still reads the HF bucket with BACKUP_HF_TOKEN, and its run log names hf-bucket", async () => {
	const { fn, calls } = recordingFetch();
	const seen = [];
	const hub = {
		listFiles: async function* ({ fetch, ...args }) {
			assert.equal(typeof fetch, "function", "the SDK must get the 429-counting fetch");
			seen.push({ op: "list", ...args });
			yield { type: "file", path: "users/a/documents/x.txt" };
		},
		downloadFile: async ({ fetch, ...args }) => {
			assert.equal(typeof fetch, "function", "the SDK must get the 429-counting fetch");
			seen.push({ op: "get", ...args });
			return new Blob(["hi"]);
		},
	};
	const { result, lines } = await loggedLines(() => main(ENV, { fetchImpl: fn, hub }));
	assert.equal(result, 0);
	assert.deepEqual(seen, [
		{ op: "list", repo: ENV.HF_BUCKETS_REPO, recursive: true, accessToken: ENV.BACKUP_HF_TOKEN },
		{ op: "get", repo: ENV.HF_BUCKETS_REPO, path: "users/a/documents/x.txt", accessToken: ENV.BACKUP_HF_TOKEN },
	]);
	assert.deepEqual(lines[0], { backup: "store", env: "preview", store: "hf-bucket" });
	assert.equal(lines[1].backup, "ok");
	assert.equal(lines[1].repo, ENV.HF_BUCKETS_REPO);
	assert.ok(calls.some((c) => new URL(c.url).pathname.endsWith("/users/a/documents/x.txt")));
});

test("main: refuses, rather than backs up HF, when another store is configured and none is handed in", async () => {
	const { fn, calls } = recordingFetch();
	const hub = fakeHub({}, { listError: new Error("must not list HF") });
	const code = await main({ ...ENV, CUSTODIAL_STORAGE_BACKEND: "s3" }, { fetchImpl: fn, hub });
	assert.equal(code, 1);
	assert.match(JSON.parse(calls[0].body).text, /CUSTODIAL_STORAGE_BACKEND is "s3"; this entrypoint reads Hugging Face only/);
	assert.ok(!calls.some((c) => c.method === "PUT"));
});

test("main: copies a handed-in store and names its kind, never its location, in the run log", async () => {
	const { fn, calls } = recordingFetch();
	const source = async () => ({
		kind: "local",
		listEntries: async function* () {
			yield { type: "file", path: "users/a/documents/x.age" };
		},
		download: async () => Buffer.from("sealed"),
	});
	const { result, lines } = await loggedLines(() => main({ ...ENV, CUSTODIAL_STORAGE_BACKEND: "local" }, { fetchImpl: fn, source }));
	assert.equal(result, 0);
	assert.deepEqual(lines[0], { backup: "store", env: "preview", store: "local" });
	assert.equal(lines[1].store, "local");
	assert.equal(lines[1].repo, undefined);
	assert.equal(calls.filter((c) => c.method === "PUT").length, 2);
});

test("logs a progress line every progressEvery files, with the source's 429 count", async () => {
	const lines = [];
	const paths = ["users/a/documents/1", "users/a/documents/2", "users/a/documents/3", "users/a/documents/4", "users/a/documents/5"];
	const result = await runBackup({
		listEntries: () => entries(paths.map((path) => ({ type: "file", path }))),
		download: async () => Buffer.from("xy"),
		put: async () => {},
		progressEvery: 2,
		log: (line) => lines.push(line),
		stats: () => ({ hubThrottled: 3 }),
	});
	assert.deepEqual(
		lines.map(({ backup, files, bytes, hubThrottled }) => ({ backup, files, bytes, hubThrottled })),
		[
			{ backup: "progress", files: 2, bytes: 4, hubThrottled: 3 },
			{ backup: "progress", files: 4, bytes: 8, hubThrottled: 3 },
		]
	);
	assert.equal(result.hubThrottled, 3, "the run's summary carries the 429 count too");
});

test("the Hub fetch counts 429s and keeps the quota headers, never the URL", async () => {
	let n = 0;
	const { fetch, stats } = throttleCountingFetch(async () =>
		++n === 2
			? new Response("", { status: 429, headers: { ratelimit: '"resolvers";r=0;t=30', "ratelimit-policy": '"fixed window";"resolvers";q=20000;w=300' } })
			: new Response("ok")
	);
	await fetch("https://huggingface.co/buckets/ns/b/resolve/main/users/a/name.txt");
	const throttled = await fetch("https://huggingface.co/buckets/ns/b/resolve/main/users/a/name.txt");
	assert.equal(throttled.status, 429, "the SDK still sees the 429 and retries as before");
	assert.deepEqual(stats(), {
		hubThrottled: 1,
		hubRatelimit: '"resolvers";r=0;t=30',
		hubRatelimitPolicy: '"fixed window";"resolvers";q=20000;w=300',
	});
	assert.ok(!JSON.stringify(stats()).includes("name.txt"));
});

test("with checksum sha256, every PUT signs x-amz-checksum-sha256, the body's digest in base64, as Object Lock requires", async () => {
	const { fn, calls } = recordingFetch();
	const put = s3Put({ ...fixture, credentials: fixture, checksum: "sha256", fetchImpl: fn, now: () => signedAt(fixture) });
	const body = Buffer.from("snapshot bytes");
	const hex = sha256Hex(body);
	await put("snapshots/k", body, hex);
	assert.equal(calls[0].headers["x-amz-checksum-sha256"], Buffer.from(hex, "hex").toString("base64"));
	assert.match(calls[0].headers.authorization, /SignedHeaders=[^,]*x-amz-checksum-sha256/);
});

test("without checksum, a PUT carries no checksum header, so a store without Object Lock sees the same request as before", async () => {
	const { fn, calls } = recordingFetch();
	const put = s3Put({ ...fixture, credentials: fixture, fetchImpl: fn });
	const body = Buffer.from("x");
	await put("snapshots/k", body, sha256Hex(body));
	assert.equal(calls[0].headers["x-amz-checksum-sha256"], undefined);
	assert.doesNotMatch(calls[0].headers.authorization, /x-amz-checksum/);
});

test("a checksum setting other than sha256 is refused before any PUT", () => {
	assert.throws(() => s3Put({ ...fixture, credentials: fixture, checksum: "crc32" }), /sha256 or unset/);
});
