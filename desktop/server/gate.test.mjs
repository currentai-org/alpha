import assert from "node:assert/strict";
import { test } from "node:test";
import { createGate, ENTER_PATH } from "./gate.mjs";

const HOST = "127.0.0.1:4100";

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
const open = () => createGate({ host: HOST, enterCode: "the-code" });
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
