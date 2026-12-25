import { describe, expect, it, vi } from "vitest";
import { isHttpError, isRedirect } from "@sveltejs/kit";

const resolve = vi.hoisted(() => vi.fn<(shareId: string) => Promise<string | null>>());
const linksOn = vi.hoisted(() => ({ value: true }));
vi.mock("$lib/chat/server/openWebUiImport/oldLinks", () => ({ importedShareId: resolve }));
vi.mock("$lib/chat/server/shareLinksGate", () => ({ shareLinksEnabled: () => linksOn.value }));

import { load } from "./+page.server";

type LoadEvent = Parameters<typeof load>[0];

async function opening(shareId: string): Promise<unknown> {
	const event = { params: { shareId }, locals: {}, setHeaders: () => {} } as unknown as LoadEvent;
	try {
		await load(event);
	} catch (thrown) {
		return thrown;
	}
	return undefined;
}

describe("an old Open WebUI /s/<share id> address", () => {
	it("sends anyone on to the share viewer for a link the import wrote", async () => {
		resolve.mockResolvedValueOnce("5b0c7f1e-2a8d-4c3e-9f61-0a1b2c3d4e5f");
		const thrown = await opening("5b0c7f1e-2a8d-4c3e-9f61-0a1b2c3d4e5f");
		expect(isRedirect(thrown) && thrown.status).toBe(302);
		expect(isRedirect(thrown) && thrown.location).toMatch(/\/r\/5b0c7f1e-2a8d-4c3e-9f61-0a1b2c3d4e5f$/);
	});

	it("is a 404 for a link the import did not write or that is gone", async () => {
		resolve.mockResolvedValueOnce(null);
		const thrown = await opening("5b0c7f1e-0000-4000-8000-000000000000");
		expect(isHttpError(thrown) && thrown.status).toBe(404);
	});

	it("is a 404 while share links are off, without looking the id up", async () => {
		linksOn.value = false;
		resolve.mockClear();
		const thrown = await opening("5b0c7f1e-2a8d-4c3e-9f61-0a1b2c3d4e5f");
		linksOn.value = true;
		expect(isHttpError(thrown) && thrown.status).toBe(404);
		expect(resolve).not.toHaveBeenCalled();
	});
});
