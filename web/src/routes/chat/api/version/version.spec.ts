// /api/version tells a self-hoster and the deploy smoke which build is serving. It must report the build's own
// version and commit, say only "selfhost" or "hosted" for the edition, and carry nothing else.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ commit: "" as string, config: {} as Record<string, string> }));
vi.mock("$env/static/public", () => ({
	get PUBLIC_COMMIT_SHA() {
		return H.commit;
	},
}));
vi.mock("$lib/chat/server/config", () => ({ config: H.config }));

import { GET } from "./+server";

const packageVersion = JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8")).version;

async function version() {
	const res = await (GET as unknown as () => Response)();
	return { res, body: (await res.json()) as Record<string, unknown> };
}

afterEach(() => {
	H.commit = "";
	for (const k of Object.keys(H.config)) delete H.config[k];
});

describe("GET /api/version", () => {
	it("reports the build's package version and commit, uncached", async () => {
		H.commit = "0123456789abcdef0123456789abcdef01234567";
		const { res, body } = await version();
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(body).toEqual({ version: packageVersion, commit: H.commit, edition: "hosted" });
	});

	it("says unknown when the build resolved no commit", async () => {
		expect((await version()).body.commit).toBe("unknown");
	});

	it("names the edition selfhost or hosted, and never echoes the setting's own text", async () => {
		H.config.ALPHA_EDITION = " SelfHost ";
		expect((await version()).body.edition).toBe("selfhost");
		H.config.ALPHA_EDITION = "internal-edition-name";
		expect((await version()).body.edition).toBe("hosted");
	});

	it("carries only version, commit and edition", async () => {
		H.config.ALPHA_EDITION = "selfhost";
		H.config.DATABASE_URL = "postgres://example.invalid/db";
		expect(Object.keys((await version()).body).sort()).toEqual(["commit", "edition", "version"]);
	});
});
