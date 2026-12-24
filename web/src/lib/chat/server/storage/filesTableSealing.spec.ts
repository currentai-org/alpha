// An attachment the bucket did not take, kept in the files table: through the real store, reader and
// crypto on the local-disk backend, with a faked table and a bucket whose writes or key reads can fail.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateHybridIdentity } from "age-encryption";
import { ObjectId } from "bson";
import type { Conversation } from "$lib/chat/types/Conversation";
import type { CustodialBackend } from "./custodialBackend";

type Row = { filename: string; conversationId: string; data: Buffer; mime?: string };
const H = vi.hoisted(() => ({
	cfg: {} as Record<string, string | undefined>,
	table: new Map<string, Row>(),
	viewOn: true,
	/** The bucket paths whose reads or writes fail, as a bucket that is down for them. */
	down: null as RegExp | null,
	keyReads: 0,
}));

vi.mock("$lib/chat/server/config", () => ({ config: H.cfg }));
vi.mock("$lib/chat/server/logger", () => {
	const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	return { logger: quiet, securityLogger: quiet };
});
vi.mock("$lib/chat/server/alerting", () => ({
	recordRateLimitTrip: vi.fn(() => Promise.resolve()),
	clearRateLimitTrip: vi.fn(() => Promise.resolve()),
	recordCsamMatch: vi.fn(() => Promise.resolve()),
}));
vi.mock("$lib/chat/server/moderation", () => ({ reportCsamMatchToCoop: vi.fn(), reportHitToCoop: vi.fn() }));
vi.mock("$lib/chat/server/storage/publicKeyRecords", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/chat/server/storage/publicKeyRecords")>()),
	databasePublicKeys: (await import("$lib/chat/server/storage/testPublicKeys")).mapPublicKeys(),
}));
vi.mock("$lib/chat/server/db/advisoryLock", () => ({ withAdvisoryLock: <T>(_n: string, fn: () => Promise<T>) => fn() }));
vi.mock("$lib/chat/server/storage/custodialStorageGate", () => ({
	custodialStorageViewEnabledForUser: async () => H.viewOn,
	custodialStorageForGuestsEnabled: () => H.viewOn,
}));
vi.mock("$lib/chat/server/db/files", () => ({
	getFileByFilename: async (filename: string) => H.table.get(filename),
	putFile: async (row: Row) => void H.table.set(row.filename, row),
	deleteFileByFilename: async (filename: string) => void H.table.delete(filename),
}));
vi.mock("./custodialBackend", async (orig) => {
	const actual = await orig<typeof import("./custodialBackend")>();
	const check = (p: string) => {
		if (H.down?.test(p)) throw new Error("bucket down");
	};
	return {
		...actual,
		custodialBackend: async (): Promise<CustodialBackend> => {
			const real = await actual.custodialBackend();
			return {
				...real,
				async get(p) {
					if (p.startsWith("_keys/")) H.keyReads++;
					check(p);
					return real.get(p);
				},
				async put(p, content, opts) {
					check(p);
					return real.put(p, content, opts);
				},
			};
		},
	};
});

import { AttachmentReadError, downloadFile } from "$lib/chat/server/files/downloadFile";
import { sha256 } from "$lib/chat/utils/sha256";
import { AttachmentNotSealedError, storeChatAttachments } from "./attachmentsToCustodial";
import { forgetMatchedRecipients } from "./custodialCrypto";

const TEXT = "the quarterly numbers";
const AGE_MAGIC = "age-encryption.org/v1\n";
const ATTACHMENTS = /^(users|guests)\//;
const EVERYTHING = /./;

let master: string;
let dir: string;
let convId: ObjectId;
let person: Conversation;
let guest: Conversation;

beforeAll(async () => {
	master = await generateHybridIdentity();
});

beforeEach(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "files-table-"));
	for (const k of Object.keys(H.cfg)) delete H.cfg[k];
	Object.assign(H.cfg, {
		CUSTODIAL_STORAGE_BACKEND: "local",
		CUSTODIAL_LOCAL_DIR: dir,
		CUSTODIAL_MASTER_IDENTITIES: JSON.stringify({ k1: master }),
		CUSTODIAL_MASTER_ACTIVE: "k1",
		CUSTODIAL_SEAL_WRITES: "true",
	});
	H.table.clear();
	H.viewOn = true;
	H.down = ATTACHMENTS;
	H.keyReads = 0;
	forgetMatchedRecipients();
	convId = new ObjectId();
	person = { _id: convId, userId: "person1" } as unknown as Conversation;
	guest = { _id: convId, sessionId: "guestSession1" } as unknown as Conversation;
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const attach = (conv: Conversation, ...texts: string[]) =>
	storeChatAttachments(
		conv,
		texts.map((t, i) => ({ file: new File([t], `note${i}.txt`, { type: "text/plain" }), paste: false }))
	);
const rows = () => [...H.table.values()].map((r) => r.data.toString("latin1"));
const decoded = (f: { value: string }) => Buffer.from(f.value, "base64").toString();
const storeRow = async (content: string) => {
	const sha = await sha256(content);
	H.table.set(`${convId}-${sha}`, { filename: `${convId}-${sha}`, conversationId: convId.toString(), data: Buffer.from(content), mime: "text/plain" });
	return sha;
};

describe("an attachment the bucket did not take, with sealing on", () => {
	it("is stored in the files table as sealed bytes, and the turn reads the file back from it", async () => {
		const [ref] = await attach(person, TEXT);
		expect(rows()).toHaveLength(1);
		expect(rows()[0].startsWith(AGE_MAGIC)).toBe(true);
		expect(rows()[0]).not.toContain("quarterly");
		expect(ref).toEqual({ type: "hash", value: await sha256(TEXT), mime: "text/plain", name: "note0.txt" });
		const back = await downloadFile(ref.value, convId, { ownerId: "person1", name: ref.name });
		expect(decoded(back)).toBe(TEXT);
		expect(back.mime).toBe("text/plain");
	});

	it("is sealed for a guest too, and still opens after the conversation moves to an account that has its own key", async () => {
		const [ref] = await attach(guest, TEXT);
		expect(rows()[0].startsWith(AGE_MAGIC)).toBe(true);
		expect(decoded(await downloadFile(ref.value, convId, { guestSessionId: "guestSession1", name: ref.name }))).toBe(TEXT);
		const moved = { ownerId: "person1", guestSessionId: "guestSession1", name: ref.name };
		expect(decoded(await downloadFile(ref.value, convId, moved)), "an account with no key yet").toBe(TEXT);
		await attach(person, "another file, which makes the account's key");
		expect(decoded(await downloadFile(ref.value, convId, moved))).toBe(TEXT);
	});

	it("is sealed when the owner's files don't go to the bucket at all", async () => {
		H.viewOn = false;
		H.down = null;
		const [ref] = await attach(person, TEXT);
		expect(rows()[0].startsWith(AGE_MAGIC)).toBe(true);
		expect(decoded(await downloadFile(ref.value, convId, { ownerId: "person1", name: ref.name }))).toBe(TEXT);
	});

	it("never opens for another owner, and never hands back the sealed bytes as the file", async () => {
		const [ref] = await attach(person, TEXT);
		await expect(downloadFile(ref.value, convId, { ownerId: "stranger", name: ref.name })).rejects.toBeInstanceOf(AttachmentReadError);
		await expect(downloadFile(ref.value, convId)).rejects.toBeInstanceOf(AttachmentReadError);
	});

	it("gives a person's own age file back as they attached it", async () => {
		const own = `${AGE_MAGIC}a backup they encrypted themselves`;
		const [ref] = await attach(person, own);
		expect(rows()[0]).not.toContain("a backup");
		expect(decoded(await downloadFile(ref.value, convId, { ownerId: "person1", name: ref.name }))).toBe(own);
	});

	it.each([
		["no master key", () => void (H.cfg.CUSTODIAL_MASTER_IDENTITIES = H.cfg.CUSTODIAL_MASTER_ACTIVE = undefined)],
		["a bucket too far down to read the owner's key from", () => void (H.down = EVERYTHING)],
		["no bucket to keep a key in", () => void (H.cfg.CUSTODIAL_STORAGE_BACKEND = undefined)],
	])("is refused, with no row written for any file of the turn, when there is %s", async (_why, breakIt) => {
		breakIt();
		await expect(attach(person, TEXT, "a second file")).rejects.toBeInstanceOf(AttachmentNotSealedError);
		expect(H.table.size).toBe(0);
	});
});

describe("files-table rows that are not sealed", () => {
	it("a row stored before sealing still opens, a person's own age file among them", async () => {
		const plain = await storeRow(TEXT);
		expect(decoded(await downloadFile(plain, convId, { ownerId: "person1", name: "note0.txt" }))).toBe(TEXT);
		const own = `${AGE_MAGIC}a backup they encrypted themselves`;
		await attach(person, "makes the owner's key");
		expect(decoded(await downloadFile(await storeRow(own), convId, { ownerId: "person1", name: "backup.age" }))).toBe(own);
	});

	it("an install with sealing off stores and opens files as before, and reads no key", async () => {
		H.cfg.CUSTODIAL_SEAL_WRITES = "";
		const [ref] = await attach(person, TEXT);
		expect(rows()).toEqual([TEXT]);
		expect(decoded(await downloadFile(ref.value, convId, { ownerId: "person1", name: ref.name }))).toBe(TEXT);
		expect(H.keyReads).toBe(0);
	});

	it("rows sealed while sealing was on still open after it is turned off", async () => {
		const [ref] = await attach(person, TEXT);
		H.cfg.CUSTODIAL_SEAL_WRITES = "";
		expect(decoded(await downloadFile(ref.value, convId, { ownerId: "person1", name: ref.name }))).toBe(TEXT);
	});
});
