// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { config } from "$lib/chat/server/config";
import { secretEquals } from "$lib/chat/server/crypto";
import { MetricsServer } from "$lib/chat/server/metrics";

// This route is reachable wherever the app is, so it answers only a caller holding METRICS_TOKEN. A
// scraper on the compose network reads the standalone server on METRICS_PORT instead, which needs none.
export async function GET({ request }: { request: Request }) {
	const token = config.METRICS_TOKEN;
	if (config.METRICS_ENABLED !== "true" || !token) {
		return new Response("Not Found", { status: 404 });
	}
	const given = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
	if (!secretEquals(given, token)) {
		return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
	}

	const payload = await MetricsServer.getInstance().render();

	return new Response(payload, {
		status: 200,
		headers: {
			"Content-Type": "text/plain; version=0.0.4",
			"Cache-Control": "no-store",
		},
	});
}
