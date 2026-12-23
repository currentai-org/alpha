import assert from "node:assert/strict";
import { test } from "node:test";
import { createGate, ENTER_PATH } from "./gate.mjs";

const HOST = "127.0.0.1:4100";
const SANDBOX = "localhost:4100";
const SANDBOX_PAGE = "/chat/api/mcp-apps/sandbox";

/** Send one request to a gate and report what it did with it. */
function ask(gate, { url = "/", method = "GET", ...headers } = {}) {
	const seen = { status: null, headers: {} };
	const res = {
		writeHead: (status, sent) => Object.assign(seen, { status, headers: sent }),
		end: () => {},
	};
	const admitted = gate({ url, method, headers: { host: HOST, ...headers } }, res);
	return { admitted, ...seen };
}
const open = () => createGate({ host: HOST, sandboxHost: SANDBOX, enterCode: "the-code" });
const enter = (gate) => ask(gate, { url: `${ENTER_PATH}?code=the-code` }).headers["set-cookie"].split(";")[0];

test("a request without the window's cookie is refused", () => {
	const gate = open();
	enter(gate);
	assert.equal(ask(gate).status, 403);
	assert.equal(ask(gate, { cookie: "alpha-desktop=guess" }).status, 403);
	assert.equal(ask(gate, { cookie: "alpha-desktop=" }).status, 403);
});

test("the window's cookie is admitted, among others too", () => {
	const gate = open();
	const cookie = enter(gate);
	assert.equal(ask(gate, { cookie }).admitted, true);
	assert.equal(ask(gate, { cookie: `theme=dark; ${cookie}` }).admitted, true);
});

test("the entry code works once, and a wrong one does not use it up", () => {
	const gate = open();
	assert.equal(ask(gate, { url: `${ENTER_PATH}?code=wrong` }).status, 403);
	assert.equal(ask(gate, { url: ENTER_PATH }).status, 403);
	assert.equal(ask(gate, { url: `${ENTER_PATH}?code=the-code` }).status, 200);
	assert.equal(ask(gate, { url: `${ENTER_PATH}?code=the-code` }).status, 403);
	assert.equal(ask(gate, { url: ENTER_PATH }).status, 403);
});

test("the cookie cannot be read by scripts or sent from another site", () => {
	const cookie = ask(open(), { url: `${ENTER_PATH}?code=the-code` }).headers["set-cookie"];
	assert.match(cookie, /HttpOnly/);
	assert.match(cookie, /SameSite=Strict/);
});

test("a name that only points at this computer is refused, with or without the cookie", () => {
	const gate = open();
	const cookie = enter(gate);
	for (const host of ["alpha.example:4100", "localhost:4100", "127.0.0.1", undefined]) {
		assert.equal(ask(gate, { host, cookie }).status, 421);
	}
});

test("a page from elsewhere cannot use the window's cookie", () => {
	const gate = open();
	const cookie = enter(gate);
	for (const origin of ["https://alpha.example", "http://127.0.0.1:4101", "null"]) {
		assert.equal(ask(gate, { method: "POST", cookie, origin }).status, 403);
	}
	assert.equal(ask(gate, { method: "POST", cookie, origin: `http://${HOST}` }).admitted, true);
});

test("the sandbox name serves the page a plugin's UI is framed in, which comes without the cookie", () => {
	const gate = open();
	assert.equal(ask(gate, { host: SANDBOX, url: SANDBOX_PAGE }).admitted, true);
	assert.equal(ask(gate, { host: SANDBOX, url: `${SANDBOX_PAGE}?csp=%7B%7D` }).admitted, true);
});

test("the sandbox name serves nothing else, with or without the cookie", () => {
	const gate = open();
	const cookie = enter(gate);
	const elsewhere = [
		"/", "/chat", "/chat/api/mcp-apps/pills", `${SANDBOX_PAGE}/`, `${SANDBOX_PAGE}/../pills`, `//x${SANDBOX_PAGE}`,
		`http://x${SANDBOX_PAGE}`, `${ENTER_PATH}?code=the-code`, undefined,
	];
	for (const url of elsewhere) for (const sent of [{}, { cookie }]) assert.equal(ask(gate, { host: SANDBOX, url: url ?? "", ...sent }).status, 421, url);
	for (const method of ["POST", "HEAD", "OPTIONS"]) assert.equal(ask(gate, { host: SANDBOX, url: SANDBOX_PAGE, method }).status, 421);
});

test("a look at the entry page under the sandbox name does not use up the code", () => {
	const gate = open();
	ask(gate, { host: SANDBOX, url: `${ENTER_PATH}?code=the-code` });
	assert.equal(ask(gate, { url: `${ENTER_PATH}?code=the-code` }).status, 200);
});

test("with plugins' UIs off, the sandbox name serves nothing", () => {
	const gate = createGate({ host: HOST, enterCode: "the-code" });
	for (const host of [SANDBOX, undefined]) assert.equal(ask(gate, { host, url: SANDBOX_PAGE }).status, 421);
});
