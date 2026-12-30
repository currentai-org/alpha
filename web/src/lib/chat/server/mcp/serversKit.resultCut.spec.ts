// A tool result longer than the cap reaches the model with a line saying it was cut and by how much,
// inside the fence, so the model does not answer from the head as if it had read the whole result.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("$lib/chat/server/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("$lib/chat/server/flags", () => ({ flagEnabledOr: () => true, ensureFlagsPolled: async () => {} }));
vi.mock("$lib/chat/server/database", () => ({ collections: {} }));

const { fenceResult, MAX_RESULT_CHARS } = await import("./serversKit");

/** The text between the fence's two markers. */
function inside(fenced: string): string {
	const open = fenced.match(/<<tool-result (\w+)>>\n/);
	if (!open) throw new Error("no opening marker");
	const close = fenced.indexOf(`\n<<end tool-result ${open[1]}>>`);
	return fenced.slice(open.index! + open[0].length, close);
}

describe("fenceResult", () => {
	it("a result over the cap ends inside the fence with how many characters were shown and dropped", () => {
		const text = "row\n".repeat(5_000) + "Traceback: ValueError on the last line";
		const body = inside(fenceResult("sandbox", "run_command", text));
		expect(body.startsWith(text.slice(0, MAX_RESULT_CHARS))).toBe(true);
		expect(body).not.toContain("Traceback");
		const lastLine = body.split("\n").at(-1)!;
		expect(lastLine).toContain(`first ${MAX_RESULT_CHARS} of ${text.length} characters`);
		expect(lastLine).toContain(`last ${text.length - MAX_RESULT_CHARS} were left out`);
	});

	it("a result under the cap reaches the model unchanged, with no cut line", () => {
		const text = "exit code 0 (12 ms)\nstdout:\nhello";
		expect(inside(fenceResult("sandbox", "run_code", text))).toBe(text);
	});

	it("the largest reply of a sandbox run is under the cap, so it is not cut a second time", () => {
		const sandbox = readFileSync(resolve(process.cwd(), "../sandbox/api/sandbox_mcp.py"), "utf8");
		const largest = Number(sandbox.match(/^REPLY_MAX_CHARS = (\d+)$/m)![1]);
		const text = "x".repeat(largest);
		expect(inside(fenceResult("sandbox", "run_code", text))).toBe(text);
	});

	it("a result exactly at the cap is whole and carries no cut line", () => {
		const text = "x".repeat(MAX_RESULT_CHARS);
		expect(inside(fenceResult("files", "read", text))).toBe(text);
	});
});
