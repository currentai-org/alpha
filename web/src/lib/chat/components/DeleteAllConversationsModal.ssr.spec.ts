import { describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";

const state = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
vi.mock("$app/state", () => ({ page: state }));
vi.mock("$lib/analytics", () => ({ trackEvent: () => {} }));

import DeleteAllConversationsModal from "./DeleteAllConversationsModal.svelte";

const text = (data: Record<string, unknown>) => {
	state.data = data;
	return render(DeleteAllConversationsModal, { props: { open: true } })
		.body.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ");
};
const BACKUPS = "Whoever runs this server keeps backups, and a copy can stay in those until they age out.";

describe("the delete dialog says a deleted chat can stay in backups only where an operator keeps them", () => {
	it("tells a self-host's visitor that a copy can stay in the operator's backups, signed in or not", () => {
		expect(text({ selfHost: true, user: { id: "u1" } })).toContain(BACKUPS);
		expect(text({ selfHost: true })).toContain(BACKUPS);
	});

	it("says nothing about backups on the hosted edition, or when the layout sent no edition", () => {
		expect(text({ selfHost: false, user: { id: "u1" } })).not.toContain("backups");
		expect(text({})).not.toContain("backups");
	});
});
