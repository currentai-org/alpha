// The container image's start command (web/Dockerfile). The image has no shell, so this does what a
// `sh -c` wrapper did before: fill in the environment self-hosting supplies by other names, apply the
// database migrations, then serve.
//
// The migrator runs as its own process, as it did under the shell (it calls process.exit on every
// path), and a non-zero exit stops here, so the server never starts on a schema it doesn't match. The
// server then runs in this process, PID 1, so SIGTERM reaches its graceful shutdown.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { adoptAgentToken } from "./lib/agentToken.mjs";
import { adoptMasterKey } from "./lib/masterKey.mjs";

const log = (msg) => console.log(`[serve] ${msg}`);
const env = process.env;

// deploy/'s names for the S3 key pair, for an .env carried over from that stack. The app reads only the
// AWS_* pair, through the AWS SDK's default chain.
if (!env.AWS_ACCESS_KEY_ID && env.FILES_ACCESS_KEY) env.AWS_ACCESS_KEY_ID = env.FILES_ACCESS_KEY;
if (!env.AWS_SECRET_ACCESS_KEY && env.FILES_SECRET_KEY) env.AWS_SECRET_ACCESS_KEY = env.FILES_SECRET_KEY;

// The branch and commit the image was built from, when neither a build argument nor .env named them:
// build/git.json, which the image build writes from the checkout's .git (write-git-info.mjs).
if (!env.GIT_REF || !env.GIT_SHA) {
	try {
		const git = JSON.parse(readFileSync(new URL("../build/git.json", import.meta.url), "utf8"));
		if (!env.GIT_REF && git.ref) env.GIT_REF = git.ref;
		if (!env.GIT_SHA && git.sha) env.GIT_SHA = git.sha;
	} catch {
		// No build/git.json: a build without the gitmeta context. The app names no branch, as before.
	}
}

// The agent profile's token, from the agent-token volume (lib/agentToken.mjs).
await adoptAgentToken(env, log);
// The compose stack's sealing master key, from its keys/ directory (lib/masterKey.mjs).
await adoptMasterKey(env, log);

const migrate = spawnSync(process.execPath, [new URL("./db-migrate.mjs", import.meta.url).pathname], {
	stdio: "inherit",
});
if (migrate.status !== 0) process.exit(migrate.status ?? 1);
await import("../build/index.js");
