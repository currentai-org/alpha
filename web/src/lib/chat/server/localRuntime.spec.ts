import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopBuild } from "../../../../vite.defines";
import { deploymentMarker, launcherRuntime, LOCAL_RUNTIME_KEY, localMode, localRuntime } from "./localRuntime";
import { loginEnabled } from "./oidcConfig";

vi.mock("$lib/chat/server/flags", async (original) => ({ ...(await original<object>()), flagEnabledOr: () => true }));

const runtime = { ownerId: "0123456789abcdef01234567" };
const global = globalThis as { [LOCAL_RUNTIME_KEY]?: unknown };

beforeEach(() => {
	for (const name of ["DEPLOY_ENV", "VERCEL_ENV", "VERCEL", "ALPHA_EDITION"]) vi.stubEnv(name, "");
});
afterEach(() => {
	delete global[LOCAL_RUNTIME_KEY];
	vi.unstubAllEnvs();
});

// These specs run with the constants of an ordinary build, the kind every deployment is made from.
describe("an ordinary build", () => {
	it("has no no-account mode, even with a launcher's runtime in the process", () => {
		global[LOCAL_RUNTIME_KEY] = runtime;
		expect(localRuntime()).toBeNull();
		expect(localMode()).toBe(false);
	});

	it("is not turned into one by any environment variable", () => {
		global[LOCAL_RUNTIME_KEY] = runtime;
		for (const name of ["ALPHA_DESKTOP_BUILD", "__DESKTOP_BUILD__", "LOCAL_MODE", "DESKTOP"]) vi.stubEnv(name, "1");
		vi.stubEnv("ALPHA_EDITION", "selfhost");
		expect(localRuntime()).toBeNull();
	});

	it("still offers sign-in when its accounts flag is on", () => {
		global[LOCAL_RUNTIME_KEY] = runtime;
		expect(loginEnabled()).toBe(true);
	});
});

describe("a desktop build", () => {
	it("is in no-account mode only when the launcher put its runtime in the process", () => {
		expect(launcherRuntime()).toBeNull();
		global[LOCAL_RUNTIME_KEY] = runtime;
		expect(launcherRuntime()).toBe(runtime);
	});

	it.each([
		["DEPLOY_ENV", "production"],
		["DEPLOY_ENV", "preview"],
		["VERCEL_ENV", "preview"],
		["VERCEL", "1"],
		["ALPHA_EDITION", "hosted"],
	])("refuses to serve anyone when %s=%s says it is a deployment", (name, value) => {
		vi.stubEnv(name, value);
		global[LOCAL_RUNTIME_KEY] = runtime;
		expect(deploymentMarker()).not.toBeNull();
		expect(() => launcherRuntime()).toThrow(/deployment/);
	});

	it("refuses a runtime that names no owner", () => {
		global[LOCAL_RUNTIME_KEY] = { ownerId: "" };
		expect(() => launcherRuntime()).toThrow(/owner/);
	});
});

describe("making a desktop build", () => {
	const wanted = { ALPHA_DESKTOP_BUILD: "1", APP_SURFACE: "chat", ADAPTER: "node" };

	it("happens only when asked for", () => {
		expect(desktopBuild({})).toBe(false);
		expect(desktopBuild({ APP_SURFACE: "chat", ADAPTER: "node" })).toBe(false);
		expect(desktopBuild(wanted)).toBe(true);
	});

	it.each([
		[{ DEPLOY_ENV: "production" }],
		[{ DEPLOY_ENV: "preview" }],
		[{ VERCEL_ENV: "production" }],
		[{ VERCEL: "1" }],
	])("fails beside %o, so the setting left on a deployment stops its build", (marker) => {
		expect(() => desktopBuild({ ...wanted, ...marker })).toThrow(/deployment/);
	});

	it("fails for anything but the chat on plain Node, and on a value that is not 1", () => {
		expect(() => desktopBuild({ ...wanted, ADAPTER: "" })).toThrow();
		expect(() => desktopBuild({ ...wanted, APP_SURFACE: "site" })).toThrow();
		expect(() => desktopBuild({ ...wanted, ALPHA_DESKTOP_BUILD: "true" })).toThrow();
	});
});
