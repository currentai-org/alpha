import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { listen } from "./listen.mjs";

const handler = (_req, res) => res.end("alpha");
const quick = { tries: 2, waitMs: 10 };
const answer = (host, port) => fetch(`http://${host}:${port}/`).then((res) => res.text(), () => null);
const other = (port, host) =>
	new Promise((resolve, reject) => {
		const server = createServer((_req, res) => res.end("another program"));
		server.once("error", reject).listen({ port, host, ipv6Only: host === "::1" }, () => resolve(server));
	});
const hasV6 = await other(0, "::1").then((server) => (server.close(), true), () => false);

test("the port used last time is used again", async () => {
	const first = await listen(handler, undefined, quick);
	first.close();
	const second = await listen(handler, first.port, quick);
	assert.equal(second.port, first.port);
	second.close();
});

test("both of the computer's own addresses answer, so `localhost` can only be this server", { skip: !hasV6 }, async () => {
	const server = await listen(handler, undefined, quick);
	assert.deepEqual([await answer("127.0.0.1", server.port), await answer("[::1]", server.port)], ["alpha", "alpha"]);
	await assert.rejects(other(server.port, "::1"), { code: "EADDRINUSE" });
	server.close();
});

for (const host of ["127.0.0.1", "::1"]) {
	test(`a port another program has on ${host} is not used, on either address`, { skip: host === "::1" && !hasV6 }, async () => {
		const squatter = await other(0, host);
		const taken = squatter.address().port;
		const server = await listen(handler, taken, quick);
		assert.notEqual(server.port, taken);
		assert.equal(await answer(host === "::1" ? "127.0.0.1" : "[::1]", taken), null);
		server.close();
		squatter.close();
	});
}
