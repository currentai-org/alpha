import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("$lib/chat/server/logger", () => ({ logger: { warn } }));

const forwarded = new Headers({ "x-forwarded-for": "203.0.113.7" });

beforeEach(() => {
	vi.resetModules();
	warn.mockClear();
});

describe("a forwarded address nothing reads is warned about", () => {
	it("once, however many requests carry it", async () => {
		const { warnIfVisitorAddressUnread } = await import("./visitorAddress");
		warnIfVisitorAddressUnread(new Headers(), {});
		expect(warn).not.toHaveBeenCalled();
		warnIfVisitorAddressUnread(forwarded, {});
		warnIfVisitorAddressUnread(forwarded, {});
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain("ADDRESS_HEADER=X-Forwarded-For");
	});

	it("never when ADDRESS_HEADER is set, or on Vercel", async () => {
		const { warnIfVisitorAddressUnread } = await import("./visitorAddress");
		warnIfVisitorAddressUnread(forwarded, { ADDRESS_HEADER: "X-Forwarded-For" });
		warnIfVisitorAddressUnread(forwarded, { VERCEL: "1" });
		expect(warn).not.toHaveBeenCalled();
	});
});

describe("sign-in counts a visitor under the address the rest of the app uses", () => {
	const event = (getClientAddress: () => string) => ({
		request: new Request("https://alpha.example.org/api/auth/sign-in/email", {
			method: "POST",
			headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.1, 203.0.113.7" },
			body: '{"email":"a@example.org"}',
		}),
		getClientAddress,
	});

	it("replaces a header the visitor added to, and keeps the body", async () => {
		const { requestWithVisitorAddress } = await import("./visitorAddress");
		const req = requestWithVisitorAddress(event(() => "203.0.113.7"));
		expect(req.headers.get("x-forwarded-for")).toBe("203.0.113.7");
		expect(req.method).toBe("POST");
		expect(await req.json()).toEqual({ email: "a@example.org" });
	});

	it("drops the header when the app has no address for the request", async () => {
		const { requestWithVisitorAddress } = await import("./visitorAddress");
		const none = () => {
			throw new Error("address header absent");
		};
		const req = requestWithVisitorAddress(event(none));
		expect(req.headers.has("x-forwarded-for")).toBe(false);
	});

	it("ignores an address the caller wrote when no proxy names the visitor", async () => {
		const { requestWithVisitorAddress } = await import("./visitorAddress");
		// With ADDRESS_HEADER unset, adapter-node answers with the connection's own address.
		const first = requestWithVisitorAddress(event(() => "192.0.2.2"));
		const spoofed = event(() => "192.0.2.2");
		spoofed.request.headers.set("x-forwarded-for", "198.51.100.99");
		expect(first.headers.get("x-forwarded-for")).toBe("192.0.2.2");
		expect(requestWithVisitorAddress(spoofed).headers.get("x-forwarded-for")).toBe("192.0.2.2");
	});
});
