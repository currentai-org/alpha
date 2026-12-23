import { describe, expect, it } from "vitest";
import { CHAT_DATA_FIELDS, CHAT_DATA_META_KEY, chatDataFor, requestedFields, sharedFields, type UsageSource } from "./chatData";

const usage: UsageSource = {
	hasEnergy: true,
	energyWh: 1.5,
	energyRangeWh: { min: 1, max: 2 },
	outputTokens: 0,
	waterRangeL: { min: 0.001, max: 0.002 },
	elapsedMs: 60_000,
	serverTurns: 2,
	unpricedTurns: 1,
};

describe("what an app may learn about the chat", () => {
	it("is nothing at all without a grant, however much it asks for", () => {
		const fields = sharedFields([...CHAT_DATA_FIELDS], undefined);
		expect(fields).toEqual([]);
		expect(chatDataFor(fields, usage)).toBeUndefined();
	});
	it("is nothing when granted but not asked for", () => {
		expect(sharedFields([], [...CHAT_DATA_FIELDS])).toEqual([]);
	});
	it("is only the fields both asked for and granted", () => {
		const fields = sharedFields(["usage.energy", "usage.time"], ["usage.time", "usage.water"]);
		expect(chatDataFor(fields, usage)).toEqual({ "usage.time": { activeMs: 60_000 } });
	});
	it("drops a request for anything outside the list, such as message text", () => {
		const meta = { [CHAT_DATA_META_KEY]: ["chat.messages", "usage.time", "constructor", 7] };
		expect(requestedFields(meta)).toEqual(["usage.time"]);
		expect(chatDataFor(["chat.messages", "constructor"], usage)).toBeUndefined();
	});
	it("reads no value it does not pass on", () => {
		const read: string[] = [];
		const watched = new Proxy(usage, { get: (t, k) => (read.push(String(k)), Reflect.get(t, k)) });
		chatDataFor(["usage.time"], watched);
		expect(read).toEqual(["elapsedMs"]);
	});
	it("says so when a figure was never estimated, rather than passing a zero", () => {
		const none = { ...usage, hasEnergy: false, waterRangeL: null };
		expect(chatDataFor(["usage.energy", "usage.water"], none)).toEqual({ "usage.energy": null, "usage.water": null });
	});
});
