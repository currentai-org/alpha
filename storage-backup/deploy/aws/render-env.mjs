// Render the backup job's container env for the AWS host (README.md), as the agent hosts' render_env.py does.
//
//   doppler secrets download --no-file --format json ... | node render-env.mjs deploy.json > env
//
// Two layers, the second winning: the Doppler keys named in job.keys (a trailing `?` marks an optional one; any other
// missing key stops the render), then what only this stack knows (bucket, region, endpoint, env label) from
// `terraform output -json deploy`. Nothing else in the Doppler config reaches the job.
//
// Prints KEY=VALUE lines for `docker run --env-file`, which takes each value raw to the end of the line, so a value
// with a newline is refused rather than cut. Errors name keys, never values.

import { readFileSync } from "node:fs";

export function readKeys(text) {
	const names = [];
	const optional = new Set();
	for (const raw of text.split("\n")) {
		let line = raw.split("#", 1)[0].trim();
		if (!line) continue;
		if (line.endsWith("?")) {
			line = line.slice(0, -1);
			optional.add(line);
		}
		names.push(line);
	}
	return { names, optional };
}

export function platformEnv(deploy) {
	return {
		BACKUP_S3_ENDPOINT: deploy.s3_endpoint,
		BACKUP_S3_BUCKET: deploy.backup_bucket,
		BACKUP_S3_REGION: deploy.region,
		BACKUP_ENV_LABEL: deploy.stack,
	};
}

export function render({ secrets, names, optional, deploy }) {
	const missing = names.filter((k) => !(k in secrets) && !optional.has(k));
	if (missing.length) throw new Error(`Doppler config lacks ${missing.join(", ")} (job.keys)`);
	const env = {};
	for (const k of names) if (k in secrets && String(secrets[k]) !== "") env[k] = String(secrets[k]);
	Object.assign(env, platformEnv(deploy));
	const empty = Object.keys(platformEnv(deploy)).filter((k) => !env[k]);
	if (empty.length) throw new Error(`terraform output deploy lacks a value for ${empty.join(", ")}`);
	// Set only for a bucket with Object Lock, which refuses a PUT without a checksum.
	if (deploy.checksum) env.BACKUP_S3_CHECKSUM = deploy.checksum;
	const multiline = Object.keys(env).filter((k) => /[\r\n]/.test(env[k]));
	if (multiline.length) throw new Error(`${multiline.sort().join(", ")} span lines, which docker's --env-file cannot carry`);
	return Object.keys(env)
		.sort()
		.map((k) => `${k}=${env[k]}\n`)
		.join("");
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		const deploy = JSON.parse(readFileSync(process.argv[2], "utf8"));
		const { names, optional } = readKeys(readFileSync(new URL("./job.keys", import.meta.url), "utf8"));
		const secrets = JSON.parse(readFileSync(0, "utf8"));
		process.stdout.write(render({ secrets, names, optional, deploy }));
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	}
}
