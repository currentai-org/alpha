import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateHybridIdentity, identityToRecipient } from "age-encryption";

// A chat is sealed only to the history key its owner enrolled, whatever the file store holds now.
const H = vi.hoisted(() => ({ security: vi.fn() }));
vi.mock("$lib/chat/server/logger", () => {
	const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
	return { logger: quiet, securityLogger: { ...quiet, error: H.security } };
});

import { ownerGrant, type KeyBucket, type OwnerLock } from "./custodialCrypto";
import { historyRecipientToSealTo, resetHistoryKey, storeHistoryKey } from "./historyKey";
import { mapPublicKeys } from "./testPublicKeys";

const alice = ownerGrant("users", "alice");
const lock: OwnerLock = (_name, fn) => fn();
const wrapped = new TextEncoder().encode("age-encryption.org/v1\n-> made up\n");
const RECIPIENT_FILE = "_keys/user/alice.history.recipient";
let objects: Map<string, Uint8Array>;
let records: ReturnType<typeof mapPublicKeys>;
const bucket: KeyBucket = {
	read: async (p) => objects.get(p) ?? null,
	write: async (p, bytes) => void objects.set(p, bytes),
};
const newRecipient = async () => identityToRecipient(await generateHybridIdentity());
const toSealTo = () => historyRecipientToSealTo(alice, bucket, lock, records);

describe("the history recipient a chat is sealed to", () => {
	let enrolled: string;
	beforeEach(async () => {
		objects = new Map();
		records = mapPublicKeys();
		H.security.mockReset();
		enrolled = await newRecipient();
		await storeHistoryKey(alice, bucket, lock, records, { wrapped, recipient: enrolled });
	});

	it("is the enrolled one", async () => {
		expect(await toSealTo()).toBe(enrolled);
		expect(H.security).not.toHaveBeenCalled();
	});

	it("is refused as recipient_mismatch, and logged, when the store holds one the owner did not enroll", async () => {
		objects.set(RECIPIENT_FILE, new TextEncoder().encode(await newRecipient()));
		await expect(toSealTo()).rejects.toMatchObject({ code: "recipient_mismatch" });
		expect(H.security).toHaveBeenCalledOnce();
		expect(H.security.mock.calls[0][0]).toEqual(expect.objectContaining({ event: "history-seal-refused" }));
	});

	it("is refused when an enrolled owner has none in the store, so the chat is not written unsealed", async () => {
		objects.delete(RECIPIENT_FILE);
		await expect(toSealTo()).rejects.toMatchObject({ code: "recipient_missing" });
		expect(H.security.mock.calls[0][0]).toEqual(expect.objectContaining({ event: "history-seal-refused", reason: "missing" }));
	});

	it("throws the store's own error, not a missing key, when the store can't be read", async () => {
		const down: KeyBucket = { ...bucket, read: async () => Promise.reject(new Error("store down")) };
		await expect(historyRecipientToSealTo(alice, down, lock, records)).rejects.toThrow("store down");
		expect(H.security).not.toHaveBeenCalled();
	});

	it("is recorded at the next write for an owner who enrolled before the table", async () => {
		records.rows.clear();
		expect(await toSealTo()).toBe(enrolled);
		expect([...records.rows.values()]).toEqual([enrolled]);
	});

	it("is null for an owner who never enrolled, and again after a reset, until they enroll a new key", async () => {
		expect(await historyRecipientToSealTo(ownerGrant("users", "bob"), bucket, lock, records)).toBeNull();
		await resetHistoryKey(alice, bucket, lock, records);
		expect(await toSealTo()).toBeNull();
		const second = await newRecipient();
		await storeHistoryKey(alice, bucket, lock, records, { wrapped, recipient: second });
		expect(await toSealTo()).toBe(second);
		expect(H.security).not.toHaveBeenCalled();
	});

	it("is read again when a reset and a new enrolment land between reading it and comparing it", async () => {
		const second = await newRecipient();
		let first = true;
		const straddling: KeyBucket = {
			...bucket,
			read: async (p) => {
				const bytes = objects.get(p) ?? null;
				if (p === RECIPIENT_FILE && first) {
					first = false;
					await resetHistoryKey(alice, bucket, lock, records);
					await storeHistoryKey(alice, bucket, lock, records, { wrapped, recipient: second });
				}
				return bytes;
			},
		};
		expect(await historyRecipientToSealTo(alice, straddling, lock, records)).toBe(second);
		expect(H.security).not.toHaveBeenCalled();
	});
});
