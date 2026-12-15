import { afterEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { captionImage } from "./captionImage";

const createChatCompletion = vi.hoisted(() => vi.fn());
vi.mock("$lib/chat/server/chatRequest", () => ({ createChatCompletion }));
vi.mock("./env", async (original) => ({
	...(await original<typeof import("./env")>()),
	ragVisionModel: () => "sees",
}));

afterEach(() => vi.clearAllMocks());

const fields = JSON.stringify({ ocr_text: "Pier 7", description: "A ferry sign.", tags: ["ferry"] });

// A reply's content is a string or a list of parts, with any reasoning in parts of its own.
it.each([
	["a string", fields],
	[
		"a list of parts",
		[
			{ type: "thinking", thinking: [{ type: "text", text: "The sign reads {Pier 9}?" }] },
			{ type: "text", text: fields },
		],
	],
])("describes an image when the model's answer is %s", async (_shape, content) => {
	createChatCompletion.mockResolvedValue({ choices: [{ message: { content } }] });
	const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toBuffer();
	const { text } = await captionImage({ bytes: new Uint8Array(png), name: "sign.png" });
	expect(text).toBe("Pier 7\n\nA ferry sign.\n\nTags: ferry");
});
