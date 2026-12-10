import { describe, expect, it, vi } from "vitest";
import { isHttpError, isRedirect } from "@sveltejs/kit";

const resolve = vi.hoisted(() => vi.fn<(userId: string, chatId: string) => Promise<string | null>>());
vi.mock("$lib/chat/server/openWebUiImport/oldLinks", () => ({ importedConversationId: resolve }));

import { load } from "./+page.server";

type LoadEvent = Parameters<typeof load>[0];

async function opening(chatId: string, userId?: string): Promise<{ thrown: unknown; headers: Record<string, string> }> {
	const headers: Record<string, string> = {};
	const event = {
		params: { chatId },
		locals: userId ? { user: { _id: { toString: () => userId } } } : {},
		setHeaders: (h: Record<string, string>) => Object.assign(headers, h),
	} as unknown as LoadEvent;
	try {
		await load(event);
	} catch (thrown) {
		return { thrown, headers };
	}
	return { thrown: undefined, headers };
}

describe("an old Open WebUI /c/<chat id> address", () => {
	it("sends the signed-in owner to the conversation their chat became, uncached", async () => {
		resolve.mockResolvedValueOnce("conv-1");
		const { thrown, headers } = await opening("owui-chat", "owner-1");
		expect(resolve).toHaveBeenLastCalledWith("owner-1", "owui-chat");
		expect(isRedirect(thrown) && thrown.status).toBe(302);
		expect(isRedirect(thrown) && thrown.location).toMatch(/\/conversation\/conv-1$/);
		expect(headers["cache-control"]).toBe("private, no-store");
	});

	it("is a 404 for an id this person has no conversation for, whoever else might", async () => {
		resolve.mockResolvedValueOnce(null);
		const { thrown } = await opening("someone-elses-chat", "owner-1");
		expect(isHttpError(thrown) && thrown.status).toBe(404);
	});

	it("is a 404 signed out, without looking the id up", async () => {
		resolve.mockClear();
		const { thrown } = await opening("owui-chat");
		expect(isHttpError(thrown) && thrown.status).toBe(404);
		expect(resolve).not.toHaveBeenCalled();
	});
});
