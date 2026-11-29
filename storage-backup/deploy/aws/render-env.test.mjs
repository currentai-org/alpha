import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { readKeys, render } from "./render-env.mjs";

const deploy = {
	stack: "preview",
	region: "eu-central-1",
	backup_bucket: "snapshots-bucket",
	s3_endpoint: "https://s3.eu-central-1.amazonaws.com",
};
const keys = readKeys(readFileSync(new URL("./job.keys", import.meta.url), "utf8"));
const secrets = {
	HF_BUCKETS_REPO: "buckets/org/store",
	BACKUP_HF_TOKEN: "hf-read-only",
	SLACK_ALERT_WEBHOOK: "https://hooks.example/x",
	BACKUP_HEARTBEAT_URL: "https://uptime.example/api/v1/heartbeat/tok",
	// In the same Doppler config, but not the job's: it must never reach the job.
	HF_BUCKETS_TOKEN: "app-token-that-can-delete",
};

function parse(text) {
	return Object.fromEntries(text.trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

test("the rendered env carries every setting backup.mjs requires, with the stack's bucket and label", () => {
	const env = parse(render({ secrets, ...keys, deploy }));
	for (const k of [
		"HF_BUCKETS_REPO",
		"BACKUP_HF_TOKEN",
		"BACKUP_S3_ENDPOINT",
		"BACKUP_S3_BUCKET",
		"BACKUP_S3_REGION",
		"BACKUP_HEARTBEAT_URL",
	]) {
		assert.ok(env[k], `${k} is set`);
	}
	assert.equal(env.BACKUP_S3_BUCKET, "snapshots-bucket");
	assert.equal(env.BACKUP_ENV_LABEL, "preview");
});

test("the app's own delete-capable storage token never reaches the job", () => {
	assert.ok(!("HF_BUCKETS_TOKEN" in parse(render({ secrets, ...keys, deploy }))));
});

test("an S3 key pair left in Doppler never reaches the job, which writes with the host's role instead", () => {
	const env = parse(
		render({ secrets: { ...secrets, BACKUP_S3_ACCESS_KEY_ID: "id", BACKUP_S3_SECRET_ACCESS_KEY: "secret" }, ...keys, deploy })
	);
	assert.ok(!("BACKUP_S3_ACCESS_KEY_ID" in env));
	assert.ok(!("BACKUP_S3_SECRET_ACCESS_KEY" in env));
});

test("a required key missing from Doppler stops the render and is named, an optional one does not", () => {
	const { BACKUP_HF_TOKEN: _omit, ...rest } = secrets;
	assert.throws(() => render({ secrets: rest, ...keys, deploy }), /lacks BACKUP_HF_TOKEN/);
	assert.doesNotThrow(() => render({ secrets, ...keys, deploy })); // BACKUP_MIN_FILES? is absent here
});

test("a deploy with no heartbeat URL in Doppler is refused, naming the key", () => {
	const { BACKUP_HEARTBEAT_URL: _omit, ...rest } = secrets;
	assert.throws(() => render({ secrets: rest, ...keys, deploy }), /lacks BACKUP_HEARTBEAT_URL/);
});

test("a value spanning lines is refused, naming the key and not the value", () => {
	assert.throws(() => render({ secrets: { ...secrets, BACKUP_HF_TOKEN: "a\nb" }, ...keys, deploy }), (err) => {
		assert.match(err.message, /BACKUP_HF_TOKEN span lines/);
		assert.doesNotMatch(err.message, /a\nb/);
		return true;
	});
});

test("a bucket with Object Lock gets the checksum setting, one without it gets none", () => {
	assert.equal(parse(render({ secrets, ...keys, deploy: { ...deploy, checksum: "sha256" } })).BACKUP_S3_CHECKSUM, "sha256");
	assert.equal(parse(render({ secrets, ...keys, deploy: { ...deploy, checksum: "" } })).BACKUP_S3_CHECKSUM, undefined);
	assert.equal(parse(render({ secrets, ...keys, deploy })).BACKUP_S3_CHECKSUM, undefined);
});
