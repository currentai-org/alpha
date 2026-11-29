import { describe, expect, it } from "vitest";
import { probeMarkerHeaders } from "./probeMarker.mjs";

describe("probeMarkerHeaders — a probe sends its marker only to our own https hosts", () => {
	const env = { PROBE_MARKER_TOKEN: "probe-secret" };

	it("sends the token and the probe's name to production", () => {
		expect(probeMarkerHeaders("synthetic-turn", "https://alpha.aipotluck.org", env)).toEqual({
			"x-probe-token": "probe-secret",
			"x-probe-name": "synthetic-turn",
		});
		expect(probeMarkerHeaders("synthetic-turn", "https://alpha.aipotluck.org/chat", env)).toHaveProperty("x-probe-token");
	});

	it("sends nothing when PROBE_MARKER_TOKEN is unset or blank", () => {
		expect(probeMarkerHeaders("synthetic-turn", "https://alpha.aipotluck.org", {})).toEqual({});
		expect(probeMarkerHeaders("synthetic-turn", "https://alpha.aipotluck.org", { PROBE_MARKER_TOKEN: "  " })).toEqual(
			{}
		);
	});

	it.each([
		"http://alpha.aipotluck.org",
		"https://aipotluck.org.evil.example",
		"https://example.com",
		"http://localhost:5173",
		"nope",
	])("keeps the token from %j", (base) => {
		expect(probeMarkerHeaders("synthetic-turn", base, env)).toEqual({});
	});
});
