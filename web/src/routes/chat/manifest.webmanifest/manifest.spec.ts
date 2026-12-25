import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";

vi.mock("$lib/chat/server/config", () => ({ config: { PUBLIC_APP_ASSETS: "" } }));

const { GET } = await import("./+server");

async function manifest() {
	const res = GET();
	expect(res.headers.get("content-type")).toBe("application/manifest+json");
	return res.json();
}

describe("the installed-app manifest names the app after this install", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("an install that sets BRAND_PRODUCT_NAME installs as that name", async () => {
		vi.stubEnv("BRAND_PRODUCT_NAME", "Acme Chat");
		const m = await manifest();
		expect(m.name).toBe("Acme Chat");
		expect(m.short_name).toBe("Acme Chat");
	});

	it("an install that sets nothing installs under today's name", async () => {
		vi.stubEnv("BRAND_PRODUCT_NAME", "");
		vi.stubEnv("WEBUI_NAME", "");
		expect((await manifest()).name).toBe("AI Potluck");
	});

	it("every icon it names is a file the build ships", async () => {
		const { icons } = await manifest();
		expect(icons.length).toBeGreaterThan(0);
		for (const icon of icons) {
			expect(icon.src).toMatch(/^\/chatui\/icon-\d+x\d+\.png$/);
			expect(existsSync(join(__dirname, "..", "..", "..", "..", "static", icon.src))).toBe(true);
		}
	});
});
