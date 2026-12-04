// The worker (`build/cli/worker.mjs`) runs the app's own chat code: a long task's turn lists the chat
// sandbox's tools through mcp/client.ts, which reads __APP_VERSION__. A constant the app's build inlines
// and the worker's build leaves out throws a ReferenceError there, and the turn goes on without the
// sandbox. Both builds take their constants from vite.defines.ts; this holds the worker's build to it.
import { describe, expect, it } from "vitest";
import operatorCliConfig from "../../vite.operator-cli.config";
import { appDefines } from "../../vite.defines";

describe("the worker's build", () => {
	it("defines every build constant the app's build does, so a long task's turn can reach the sandbox", () => {
		const app = appDefines();
		expect(Object.keys(app)).toContain("__APP_VERSION__");
		expect(operatorCliConfig.define).toEqual(app);
	});
});
