import { describe, expect, it } from "vitest";
import { diffLines } from "./diff";
import { linkHost, revealHidden } from "./reveal";

describe("text an agent wants a person to approve", () => {
	it("shows characters that could reorder, hide or overwrite a command", () => {
		expect(revealHidden("rm \u202egpj.exe")).toBe("rm [U+202E]gpj.exe");
		expect(revealHidden("safe\rrm -rf /")).toBe("safe[U+000D]rm -rf /");
		expect(revealHidden("a\u200bb")).toBe("a[U+200B]b");
		expect(revealHidden("a\u{e0041}b")).toBe("a[U+E0041]b");
	});

	it("leaves ordinary text alone, in any script", () => {
		const text = "ls\t-la\nمرحبا 👋 naïve 日本";
		expect(revealHidden(text)).toBe(text);
		expect(revealHidden("a\r\nb")).toBe("a\nb");
	});

	it("names a link's real host, flags a lookalike, and gives none for a scheme that is not a web page", () => {
		expect(linkHost("https://example.org/a")).toEqual({ host: "example.org", lookalike: false });
		expect(linkHost("https://ex\u0430mple.org/")).toMatchObject({ lookalike: true });
		expect(linkHost("javascript:alert(1)")).toBeNull();
		expect(linkHost("nonsense")).toBeNull();
	});
});

describe("a file change", () => {
	const shown = (a: string, b: string) => diffLines(a, b).map((l) => `${{ same: " ", add: "+", remove: "-", gap: "~" }[l.kind]}${l.text}`);

	it("shows only the changed lines and three around them", () => {
		const lines = Array.from({ length: 20 }, (_, i) => `l${i}`);
		const next = lines.with(10, "new");
		expect(shown(lines.join("\n"), next.join("\n"))).toEqual(["~…", " l7", " l8", " l9", "-l10", "+new", " l11", " l12", " l13", "~…"]);
	});

	it("shows a new file as all added and an emptied one as all removed", () => {
		expect(shown("", "a\nb")).toEqual(["+a", "+b"]);
		expect(shown("a\nb", "")).toEqual(["-a", "-b"]);
	});

	it("still shows every changed line when the change is too large to match line by line", () => {
		const a = Array.from({ length: 1100 }, (_, i) => `a${i}`);
		const b = Array.from({ length: 1100 }, (_, i) => `b${i}`);
		const out = diffLines(a.join("\n"), b.join("\n"));
		expect(out.filter((l) => l.kind === "remove")).toHaveLength(1100);
		expect(out.filter((l) => l.kind === "add")).toHaveLength(1100);
	});
});
