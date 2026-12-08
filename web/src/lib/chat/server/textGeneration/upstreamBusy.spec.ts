import { describe, expect, it } from "vitest";
import { gatewayLimitMessage, gatewayNewUsersPausedMessage, upstreamBusyMessage } from "./upstreamBusy";
import { isRateLimitMessage } from "$lib/chat/stores/errors";

// The shape the openai SDK's RateLimitError carries.
const sdk429 = Object.assign(new Error("429 Rate limit exceeded"), { status: 429 });

describe("upstreamBusyMessage", () => {
	it("turns a model host's 429 into busy copy that names the model and says to retry", () => {
		const copy = upstreamBusyMessage(sdk429, "Mistral Large 3");
		expect(copy).toMatch(/^Mistral Large 3 is busy right now/);
		expect(copy).toMatch(/Retry/);
		expect(copy).not.toMatch(/429|rate limit/i);
	});

	it("never reads as the visitor's own send limit, which would blame them for the provider's cap", () => {
		expect(isRateLimitMessage(upstreamBusyMessage(sdk429, "Mistral Large 3") ?? "")).toBe(false);
	});

	it("reads statusCode as well as status", () => {
		expect(upstreamBusyMessage({ statusCode: 429 }, "Apertus")).toMatch(/^Apertus is busy/);
	});

	it("returns null for any other failure, so its own message still reaches the visitor", () => {
		expect(upstreamBusyMessage(Object.assign(new Error("boom"), { status: 500 }), "X")).toBeNull();
		expect(upstreamBusyMessage(new Error("no status"), "X")).toBeNull();
		expect(upstreamBusyMessage(null, "X")).toBeNull();
	});
});

// What the operator's gateway (Otari) sends: its code in the Otari-Error-Code header.
const gatewayRefusal = (status: number, code: string) =>
	Object.assign(new Error(`${status}`), { status, headers: new Headers({ "otari-error-code": code }) });

describe("the operator's gateway refusing one person", () => {
	it("a guest over the gateway's own rule gets the composer's limit copy with the wait, never busy copy", () => {
		const err = gatewayRefusal(429, "rate_limited");
		expect(upstreamBusyMessage(err, "Mistral Large 4")).toBeNull();
		const copy = gatewayLimitMessage(err, 40) ?? "";
		expect(copy).toMatch(/Send will work again in 1 minute/);
		expect(isRateLimitMessage(copy), "the page holds Send and keeps the text only for limit copy").toBe(true);
	});

	it("a provider's 429 the gateway passes on is still the model being busy", () => {
		const err = gatewayRefusal(429, "upstream_rate_limited");
		expect(gatewayLimitMessage(err, 40)).toBeNull();
		expect(upstreamBusyMessage(err, "Mistral Large 4")).toMatch(/^Mistral Large 4 is busy/);
	});

	it("a new guest refused at the gateway's end-user cap is told new guests are paused", () => {
		expect(gatewayNewUsersPausedMessage(gatewayRefusal(403, "end_user_limit_reached"))).toMatch(/isn't taking new guests/);
		expect(gatewayNewUsersPausedMessage(gatewayRefusal(429, "rate_limited"))).toBeNull();
	});
});
