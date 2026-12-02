import { afterEach, describe, expect, it, vi } from "vitest";
import { localizedConsent } from "$lib/chat/server/humanEval/config";
import { catalogSource } from "$lib/chat/server/rag/localStore";
import { accountClause } from "$lib/chat/server/textGeneration/persona";
import policyContext from "$lib/chat/server/textGeneration/data/policyContext.json";

// Text written for the hosted app names it "AI Potluck". On a renamed install it must name that install,
// because its raters and its people are dealing with whoever runs it; the public catalog keeps the
// project's name, because it describes the project.
const policy = policyContext.find((c) => c.id === "policy.delete-data")!;
const catalogEntry = { source: "project", title: "About AI Potluck", text: "AI Potluck assembles open components." };

afterEach(() => vi.unstubAllEnvs());

describe("a renamed install's name in the consent, its policy sources and the sign-in clause", () => {
	it("a renamed install tells raters it, not AI Potluck, keeps and shows their ratings, in English and in French", () => {
		vi.stubEnv("BRAND_PRODUCT_NAME", "Acme Chat");
		for (const lang of ["eng", "fra"]) {
			const text = localizedConsent(lang).paragraphs.join("\n");
			expect(text).toContain("Acme Chat");
			expect(text).not.toContain("AI Potluck");
		}
	});

	it("with no brand set, the consent is the reviewed text exactly", () => {
		const text = localizedConsent("eng").paragraphs.join("\n");
		expect(text).toContain("They are linked to your AI Potluck account.");
		expect(text).toContain("on AI Potluck and in what we publish");
	});

	it("a renamed install's policy sources carry its name, and catalog sources keep the project's", () => {
		vi.stubEnv("BRAND_PRODUCT_NAME", "Acme Chat");
		const own = catalogSource({ source: "policy", title: policy.title, text: policy.text }, 0.9);
		expect(own.title).toBe("Acme Chat — how to delete your data");
		expect(own.snippet).toContain("How to delete your data in Acme Chat");
		expect(`${own.title} ${own.snippet}`).not.toContain("AI Potluck");
		const project = catalogSource(catalogEntry, 0.9);
		expect(project.title).toBe("About AI Potluck");
	});

	it("a renamed install's sign-in clause names it", () => {
		vi.stubEnv("BRAND_PRODUCT_NAME", "Acme Chat");
		const clause = accountClause({ loginOffered: true, signedIn: true });
		expect(clause).toContain("Signing in to Acme Chat with more than one method");
		expect(clause).not.toContain("AI Potluck");
	});
});
