// The address the server listens on: one port of this computer, held under both of its own addresses.
// `localhost`, the name plugin UIs are framed under (gate.mjs), means ::1 as well as 127.0.0.1, and a browser
// may try ::1 first. Left free, any program here could take it and be handed what a plugin's UI is.
import { createServer } from "node:http";

const HOME = "127.0.0.1";
const HOME_V6 = "::1";

const bind = (server, options) =>
	new Promise((resolve, reject) => {
		const onError = (err) => (server.off("listening", onListening), reject(err));
		const onListening = () => (server.off("error", onError), resolve(server.address().port));
		server.once("error", onError).once("listening", onListening).listen({ exclusive: true, ...options });
	});

async function attempt(handler, wanted) {
	const servers = [createServer(handler)];
	const port = await bind(servers[0], { port: wanted, host: HOME });
	const v6 = createServer(handler);
	try {
		await bind(v6, { port, host: HOME_V6, ipv6Only: true });
		servers.push(v6);
	} catch (err) {
		// Any other failure means this computer has no ::1, for this server or anyone else.
		if (err.code === "EADDRINUSE" || err.code === "EACCES") {
			await new Promise((resolve) => servers[0].close(resolve));
			throw err;
		}
	}
	return { port, closeAllConnections: () => servers.forEach((server) => server.closeAllConnections()), close: () => servers.forEach((server) => server.close()) };
}

/**
 * Listen on the port used last time, so what the window stored for this address is still there. The last
 * server holds it until its database is closed, five seconds at most; after that it is another program that
 * has it, and this one takes a new port.
 */
export async function listen(handler, port, { tries = 25, waitMs = 300 } = {}) {
	for (let n = 0; port && n < tries; n++) {
		try {
			return await attempt(handler, port);
		} catch {
			await new Promise((resolve) => setTimeout(resolve, waitMs));
		}
	}
	// The system picks a port that is free on 127.0.0.1, and may not be on ::1.
	for (let n = 0; ; n++) {
		try {
			return await attempt(handler, 0);
		} catch (err) {
			if (n === 9) throw err;
		}
	}
}
