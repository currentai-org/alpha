import { generateHybridIdentity } from "age-encryption";
import { describe, expect, it } from "vitest";
import { adoptMasterKey } from "../lib/masterKey.mjs";

async function adopt(env: Record<string, string | undefined>, file: string | undefined) {
	const lines: string[] = [];
	await adoptMasterKey(env, (m) => lines.push(m), {
		read: () => {
			if (file === undefined) throw new Error("ENOENT");
			return file;
		},
	});
	return lines;
}

describe("a compose stack seals with the key its master-key service wrote", () => {
	it("with keys/master.json and nothing in .env, sealing turns on with that key, and the log never shows the identity", async () => {
		const identity = await generateHybridIdentity();
		const env: Record<string, string | undefined> = {};
		const lines = await adopt(env, JSON.stringify({ active: "k20261208", identities: { k20261208: identity } }));
		expect(JSON.parse(env.CUSTODIAL_MASTER_IDENTITIES!)).toEqual({ k20261208: identity });
		expect(env.CUSTODIAL_MASTER_ACTIVE).toBe("k20261208");
		expect(env.CUSTODIAL_SEAL_WRITES).toBe("true");
		expect(lines.join("\n")).toContain("sealing on");
		expect(lines.join("\n")).not.toContain(identity);
	});

	it("a master named in .env wins, and the file is not read into env", async () => {
		const own = JSON.stringify({ mine: "AGE-SECRET-KEY-PQ-1MINE" });
		const env: Record<string, string | undefined> = { CUSTODIAL_MASTER_IDENTITIES: own, CUSTODIAL_MASTER_ACTIVE: "mine" };
		await adopt(env, JSON.stringify({ active: "k1", identities: { k1: await generateHybridIdentity() } }));
		expect(env.CUSTODIAL_MASTER_IDENTITIES).toBe(own);
		expect(env.CUSTODIAL_MASTER_ACTIVE).toBe("mine");
		expect(env.CUSTODIAL_SEAL_WRITES).toBeUndefined();
	});

	it("CUSTODIAL_SEAL_WRITES=false in .env keeps sealing off while the key is still loaded for reading", async () => {
		const env: Record<string, string | undefined> = { CUSTODIAL_SEAL_WRITES: "false" };
		const lines = await adopt(env, JSON.stringify({ active: "k1", identities: { k1: await generateHybridIdentity() } }));
		expect(env.CUSTODIAL_SEAL_WRITES).toBe("false");
		expect(env.CUSTODIAL_MASTER_ACTIVE).toBe("k1");
		expect(lines.join("\n")).toContain("sealing off");
	});

	it("no key file, or one that names no identity, leaves env untouched", async () => {
		for (const file of [undefined, "not json", JSON.stringify({ active: "k2", identities: { k1: "AGE-SECRET-KEY-PQ-1X" } })]) {
			const env: Record<string, string | undefined> = {};
			await adopt(env, file);
			expect(env).toEqual({});
		}
	});
});
