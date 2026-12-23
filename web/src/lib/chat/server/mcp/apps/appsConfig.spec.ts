import { afterEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ PUBLIC_ORIGIN: "https://alpha.example.org", MCP_APPS_SANDBOX_ORIGIN: "" as string | undefined }));
const flag = vi.hoisted(() => ({ value: undefined as boolean | undefined }));
vi.mock("$lib/chat/server/config", () => ({ config: env }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: (_k: string, fallback: () => boolean) => flag.value ?? fallback() }));

const { mcpAppsFor, sandboxOriginFrom } = await import("./config");

afterEach(() => {
	flag.value = undefined;
	env.MCP_APPS_SANDBOX_ORIGIN = "";
});

describe("app pills", () => {
	it("are off without the flag, even with the sandbox origin set", () => {
		env.MCP_APPS_SANDBOX_ORIGIN = "https://apps.example.org";
		expect(mcpAppsFor()).toBeNull();
	});
	it("stay off with the flag alone, since an app would have nowhere safe to run", () => {
		flag.value = true;
		expect(mcpAppsFor()).toBeNull();
	});
	it("are on with both", () => {
		flag.value = true;
		env.MCP_APPS_SANDBOX_ORIGIN = "https://apps.example.org/ignored";
		expect(mcpAppsFor()).toEqual({ sandboxOrigin: "https://apps.example.org" });
	});
	it("can use this computer's two names as the two hosts, whichever one Alpha is on", () => {
		expect(sandboxOriginFrom("http://127.0.0.1:4100", "http://localhost:4100")).toBe("http://127.0.0.1:4100");
		expect(sandboxOriginFrom("http://localhost:4100", "http://127.0.0.1:4100")).toBe("http://localhost:4100");
	});
	it("refuse a sandbox on Alpha's own host, port or no port, since cookies ignore the port", () => {
		expect(sandboxOriginFrom("https://alpha.example.org", "https://alpha.example.org")).toBeNull();
		expect(sandboxOriginFrom("https://alpha.example.org:8443", "https://alpha.example.org")).toBeNull();
		expect(sandboxOriginFrom("javascript:alert(1)", "https://alpha.example.org")).toBeNull();
		expect(sandboxOriginFrom("https://apps.example.org", undefined)).toBeNull();
	});
});
