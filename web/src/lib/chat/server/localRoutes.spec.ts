import { describe, expect, it } from "vitest";
import { CHAT_ROUTE_ROOT } from "$lib/surface";
import type { SavedModelConnection } from "./localRuntime";
import { localRouteAnswer } from "./localRoutes";

const connection: SavedModelConnection = {
	kind: "service",
	baseUrl: "https://api.example/v1",
	model: "a",
	models: ["a"],
	hasKey: true,
	keyMissing: false,
};
const ask = (path: string, saved: SavedModelConnection | null, init: { method?: string; accept?: string } = {}) =>
	localRouteAnswer(
		{ modelConnection: () => saved },
		{ method: init.method ?? "GET", headers: new Headers({ accept: init.accept ?? "text/html" }) },
		`${CHAT_ROUTE_ROOT}${path}`
	);

describe("the desktop app's routes", () => {
	it.each(["/login", "/login/callback", "/api/auth/sign-up/email", "/admin", "/workspace/new", "/settings/account", "/api/contribute"])(
		"has no %s, with or without a model",
		(path) => {
			expect(ask(path, connection)?.status).toBe(404);
			expect(ask(path, null, { method: "POST" })?.status).toBe(404);
		}
	);

	it("opens on the model page until a model is chosen", () => {
		const answer = ask("/", null);
		expect(answer?.status).toBe(303);
		expect(answer?.headers.get("location")).toMatch(/\/setup$/);
		expect(ask("/setup", null)).toBeNull();
		expect(ask("/setup/service", null, { method: "POST", accept: "application/json" })).toBeNull();
	});

	it("asks again when the key was not kept", () => {
		expect(ask("/", { ...connection, hasKey: false, keyMissing: true })?.status).toBe(303);
	});

	it("serves everything else once there is a model", () => {
		for (const path of ["/", "/settings", "/conversation/1", "/setup", "/administrators"]) expect(ask(path, connection)).toBeNull();
	});

	it("lets a request that is not a page load reach its own route", () => {
		expect(ask("/api/v2/conversations", null, { accept: "application/json" })).toBeNull();
	});
});
