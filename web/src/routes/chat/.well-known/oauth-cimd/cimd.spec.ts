import { beforeEach, describe, expect, it, vi } from "vitest";

const config = { PUBLIC_ORIGIN: "" };
vi.mock("$lib/chat/server/config", () => ({ config }));
vi.mock("$lib/chat/server/auth", () => ({
	OIDConfig: { CLIENT_ID: "__CIMD__", SCOPES: "openid profile" },
}));
vi.mock("$lib/chat/server/serverBrand", () => ({ serverBrand: () => ({ product: "Test Chat" }) }));

const { GET } = await import("./+server");

const PATH = "/chat/.well-known/oauth-cimd";

function get(requestUrl: string) {
	return GET({ url: new URL(requestUrl) } as never);
}

describe("the OAuth client metadata document names only the configured origin", () => {
	beforeEach(() => {
		config.PUBLIC_ORIGIN = "";
	});

	it("an install without PUBLIC_ORIGIN serves no document", async () => {
		const res = get(`https://chat.example.org${PATH}`);
		expect(res.status).toBe(404);
	});

	it("a request under another Host header still gets PUBLIC_ORIGIN's client id and redirects", async () => {
		config.PUBLIC_ORIGIN = "https://chat.example.org";
		const res = get(`https://attacker.example.net${PATH}`);
		expect(res.status).toBe(200);
		const doc = await res.json();
		expect(doc.client_id).toBe(`https://chat.example.org${PATH}`);
		expect(doc.client_uri.startsWith("https://chat.example.org")).toBe(true);
		expect(doc.redirect_uris.length).toBeGreaterThan(0);
		for (const uri of doc.redirect_uris) {
			expect(new URL(uri).origin).toBe("https://chat.example.org");
		}
		expect(JSON.stringify(doc)).not.toContain("attacker.example.net");
	});
});
