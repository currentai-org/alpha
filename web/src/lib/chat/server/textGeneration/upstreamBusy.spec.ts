import { describe, expect, it } from "vitest";
import {
	gatewayBudgetSpentMessage,
	gatewayCapBelowOneRequest,
	gatewayLimitMessage,
	gatewayNewUsersPausedMessage,
	upstreamBusyMessage,
} from "./upstreamBusy";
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

describe("the operator's gateway refusing one person whose spend budget is used up", () => {
	const spent = gatewayRefusal(403, "budget_exceeded");
	const now = new Date("2026-12-08T15:30:00Z");

	it("says the budget is used up and names the UTC clock time it resets at, with the time left", () => {
		const copy = gatewayBudgetSpentMessage(spent, 30_600, now) ?? "";
		expect(copy).toMatch(/^Budget used up/);
		expect(copy).toContain("resets at 2026-12-09 00:00 UTC, in about 9 hours");
	});

	it("blames the cap, never the person's spending, when the gateway named no reset time", () => {
		const copy = gatewayBudgetSpentMessage(spent, undefined, now) ?? "";
		expect(copy).toContain("spending cap per person is lower than what one answer could cost");
		expect(copy).not.toMatch(/used up|resets at/i);
		expect(gatewayCapBelowOneRequest(spent, undefined)).toBe(true);
		expect(gatewayCapBelowOneRequest(spent, 30_600)).toBe(false);
	});

	it("is never the model being busy, nor the composer's own send limit", () => {
		expect(upstreamBusyMessage(spent, "Mistral Large 4")).toBeNull();
		expect(gatewayLimitMessage(spent, 60)).toBeNull();
		expect(isRateLimitMessage(gatewayBudgetSpentMessage(spent, 60, now) ?? "")).toBe(false);
	});

	it("returns null for another gateway code or a provider's own 403", () => {
		expect(gatewayBudgetSpentMessage(gatewayRefusal(403, "end_user_limit_reached"), 60, now)).toBeNull();
		expect(gatewayBudgetSpentMessage(Object.assign(new Error("403"), { status: 403 }), 60, now)).toBeNull();
	});
});
