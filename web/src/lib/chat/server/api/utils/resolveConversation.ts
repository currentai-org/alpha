// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { collections } from "$lib/chat/server/database";
import { ObjectId } from "bson";
import { authCondition } from "$lib/chat/server/auth";
import { convertLegacyConversation } from "$lib/chat/utils/tree/convertLegacyConversation";
import { error } from "@sveltejs/kit";
import { logger } from "$lib/chat/server/logger";

/**
 * Resolve an owned conversation by ObjectId, with an auth check.
 * (Shared-conversation lookups removed in the B1-lite strip.)
 *
 * Returns the conversation with legacy fields converted.
 */
export async function resolveConversation(id: string, locals: App.Locals) {
	try {
		new ObjectId(id);
	} catch {
		error(400, "Invalid conversation ID format");
	}

	const conversation = await collections.conversations.findOne({
		_id: new ObjectId(id),
		...authCondition(locals),
	});

	if (!conversation) {
		// findOne rather than a countDocuments existence check, so a denial (below) can say WHICH identity
		// differs, not just "cookie was present". That tells a changed cookie from another account's
		// conversation. Neither side's ids are logged: whether they match is all the line is for.
		const owner = await collections.conversations.findOne({ _id: new ObjectId(id) });

		if (owner) {
			logger.warn(
				{
					sameSession: owner.sessionId === locals.sessionId,
					sameUser: owner.userId?.toString() === locals.user?._id?.toString(),
				},
				"[auth][CUR-1315] resolveConversation denied — owner identity did not match the requester"
			);
		}

		// The same 404 either way. A 403 here would tell any caller which ids belong to someone.
		error(404, "Conversation not found.");
	}

	return {
		...conversation,
		...convertLegacyConversation(conversation),
		shared: false,
	};
}
