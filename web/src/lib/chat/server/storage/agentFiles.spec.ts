import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import type { Conversation } from "$lib/chat/types/Conversation";

const recordCsamMatch = vi.hoisted(() => vi.fn(async () => {}));
const reportCsamMatchToCoop = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("$lib/chat/server/alerting", () => ({ recordCsamMatch }));
vi.mock("$lib/chat/server/moderation", () => ({ reportCsamMatchToCoop }));
vi.mock("$lib/chat/server/vercelBackground", () => ({ runInBackground: (p: Promise<unknown>) => p }));
vi.mock("$lib/chat/server/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import { storeAgentFiles } from "./agentFiles";

const conv = { _id: new ObjectId(), userId: new ObjectId() } as unknown as Conversation;

// The PNG signature and an IHDR chunk header: enough for file-type to read it as image/png.
const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
	0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
]);
const png = (name: string) => new File([PNG], name, { type: "image/png" });
const csv = (name: string) => new File(["day,height\nmon,1.2\n"], name, { type: "text/csv" });
const ref = (name: string) => ({ type: "hash" as const, value: name.padEnd(64, "0"), name, mime: "x" });

const match = { status: "match" as const, bankName: "test-bank", bankContentId: 7, distance: "0" };
/** A store that answers with one reference per file it was given, named after the file. */
const store = vi.fn(async (_c: Conversation, files: { file: File }[]) => files.map(({ file }) => ref(file.name)));

afterEach(() => vi.clearAllMocks());

describe("storeAgentFiles", () => {
	it("a picture the scan flags is not stored, and the match is alerted and reported against the conversation", async () => {
		const scan = vi.fn(async () => match);
		const out = await storeAgentFiles(conv, [png("chart.png")], {}, { scan, scanAllowed: () => true, store });
		expect(out, "a flagged file was handed back").toEqual([undefined]);
		expect(store, "a flagged file reached storage").not.toHaveBeenCalled();
		expect(recordCsamMatch).toHaveBeenCalledWith(
			conv.userId!.toString(),
			{ bankName: "test-bank", bankContentId: 7, distance: "0" },
			"refused"
		);
		expect(reportCsamMatchToCoop).toHaveBeenCalledWith(expect.objectContaining({ reportedItemId: conv._id.toString() }));
	});

	it("a picture the explicit-image screen flags is not stored, and nothing is alerted or reported as a CSAM match", async () => {
		const scan = vi.fn(async () => ({ status: "explicit" as const, provider: "nsfwjs", score: 0.9 }));
		const out = await storeAgentFiles(conv, [png("photo.png")], {}, { scan, scanAllowed: () => true, store });
		expect(out, "an explicit file was handed back").toEqual([undefined]);
		expect(store, "an explicit file reached storage").not.toHaveBeenCalled();
		expect(recordCsamMatch).not.toHaveBeenCalled();
		expect(reportCsamMatchToCoop).not.toHaveBeenCalled();
	});

	it("keeps each reference beside its own file when one in the middle is refused", async () => {
		const scan = vi.fn(async () => match);
		const out = await storeAgentFiles(conv, [csv("a.csv"), png("b.png"), csv("c.csv")], { agentTurn: "t1" }, { scan, scanAllowed: () => true, store });
		expect(out.map((r) => r?.name)).toEqual(["a.csv", undefined, "c.csv"]);
		expect(store).toHaveBeenCalledWith(conv, [expect.objectContaining({ paste: false }), expect.objectContaining({ paste: false })], { agentTurn: "t1" });
	});

	it("a text file holds no picture and is stored without a scan", async () => {
		const scan = vi.fn(async () => match);
		const out = await storeAgentFiles(conv, [csv("tides.csv")], {}, { scan, scanAllowed: () => true, store });
		expect(out.map((r) => r?.name)).toEqual(["tides.csv"]);
		expect(scan).not.toHaveBeenCalled();
	});

	it("a picture the scan clears is stored", async () => {
		const out = await storeAgentFiles(conv, [png("chart.png")], {}, { scan: async () => ({ status: "clean" }), scanAllowed: () => true, store });
		expect(out.map((r) => r?.name)).toEqual(["chart.png"]);
	});

	it("a picture is not stored when the scanner does not answer", async () => {
		const scan = vi.fn(async () => {
			throw new Error("scanner unreachable");
		});
		const out = await storeAgentFiles(conv, [png("chart.png")], {}, { scan, scanAllowed: () => true, store });
		expect(out).toEqual([undefined]);
		expect(store).not.toHaveBeenCalled();
	});

	it("a picture is not stored when the scanner config is incomplete", async () => {
		const scan = vi.fn(async () => ({ status: "clean" as const }));
		const out = await storeAgentFiles(conv, [png("chart.png")], {}, { scan, scanAllowed: () => false, store });
		expect(out).toEqual([undefined]);
		expect(scan).not.toHaveBeenCalled();
	});

	it("a PDF is refused unopened where documents are off", async () => {
		const scan = vi.fn(async () => ({ status: "clean" as const }));
		const pdf = new File(["%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"], "report.pdf", { type: "application/pdf" });
		const out = await storeAgentFiles(conv, [pdf], {}, { scan, scanAllowed: () => true, documentsAllowed: () => false, store });
		expect(out).toEqual([undefined]);
		expect(scan, "a PDF was opened with documents off").not.toHaveBeenCalled();
	});

	it("a picture named like text is still scanned: the type comes from the bytes", async () => {
		const scan = vi.fn(async () => match);
		const out = await storeAgentFiles(conv, [new File([PNG], "notes.txt", { type: "text/plain" })], {}, { scan, scanAllowed: () => true, store });
		expect(out).toEqual([undefined]);
		expect(scan).toHaveBeenCalledOnce();
	});
});
