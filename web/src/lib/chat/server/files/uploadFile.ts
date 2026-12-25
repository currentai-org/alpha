// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import type { Conversation } from "$lib/chat/types/Conversation";
import type { MessageFile } from "$lib/chat/types/Message";
import { sha256 } from "$lib/chat/utils/sha256";
import { fileTypeFromBuffer } from "file-type";
import { putFile } from "$lib/chat/server/db/files";
import type { TableSeal } from "$lib/chat/server/storage/custodialStorage";

/** Stores one attachment in the files table, as `seal` returns it (`filesTableSeal`). The sha, the mime and
 *  the reference describe the file as attached. */
export async function uploadFile(file: File, conv: Conversation, seal: TableSeal): Promise<MessageFile> {
	const sha = await sha256(await file.text());
	const buffer = await file.arrayBuffer();

	// Attempt to detect the mime type of the file, fallback to the uploaded mime
	const mime = await fileTypeFromBuffer(buffer).then((fileType) => fileType?.mime ?? file.type);

	// Filename mirrors the GridFS convention so downloadFile can locate it: `${convId}-${sha}`.
	await putFile({
		filename: `${conv._id.toString()}-${sha}`,
		conversationId: conv._id.toString(),
		mime,
		data: Buffer.from(await seal(new Uint8Array(buffer))),
	});

	return { type: "hash", value: sha, mime: file.type, name: file.name };
}
