import { flagEnabledOr } from "$lib/chat/server/flags";

// Should a conversation get a model-generated title, or keep the first five words of its opening
// message?
//
// A titled conversation costs a second model call, on its first clean turn. The flag decides on or off;
// `TASK_MODEL` names the model that writes the title. Before PostHog's first successful poll it reads off.

/** PostHog flag key. Owner: chat. Remove once titling is either the permanent default or dropped. */
export const CONVERSATION_TITLES_FLAG = "conversation-titles";

/** Should this conversation get a generated title? Sync, never throws. */
export function conversationTitlesEnabled(): boolean {
	return flagEnabledOr(CONVERSATION_TITLES_FLAG, () => false);
}
