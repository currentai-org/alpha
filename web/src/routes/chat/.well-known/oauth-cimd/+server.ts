// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { AUTH_BASE_PATH, HF_LOGIN_CALLBACK_PATH, base } from "$lib/chat/paths";
import { OIDConfig } from "$lib/chat/server/auth";
import { config } from "$lib/chat/server/config";
import { serverBrand } from "$lib/chat/server/serverBrand";
import { authOrigins } from "$lib/chat/server/authOrigins";

function huggingFaceCallbackOrigins(publicOrigin: string): string[] {
	return authOrigins(publicOrigin, process.env);
}

/**
 * See https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/
 */
export const GET = ({ url }) => {
	// Every URL in this document comes from PUBLIC_ORIGIN, never the request's Host header, which
	// any client can set. Without PUBLIC_ORIGIN there is no origin to vouch for, so there is no document.
	const publicOrigin = config.PUBLIC_ORIGIN;
	if (!publicOrigin) {
		return new Response("PUBLIC_ORIGIN is not set", { status: 404 });
	}
	if (!OIDConfig.CLIENT_ID) {
		return new Response("Client ID not found", { status: 404 });
	}
	if (OIDConfig.CLIENT_ID !== "__CIMD__") {
		return new Response(
			`Client ID is manually set to something other than '__CIMD__': ${OIDConfig.CLIENT_ID}`,
			{
				status: 404,
			}
		);
	}
	return new Response(
		JSON.stringify({
			client_id: new URL(url.pathname, publicOrigin).toString(),
			client_name: serverBrand().product,
			client_uri: `${new URL(publicOrigin).origin}${base}`,
			redirect_uris: [
				// auth.ts's own OIDC flow.
				new URL(HF_LOGIN_CALLBACK_PATH, publicOrigin).toString(),
				// betterAuth.ts's genericOAuth HF provider, a second consumer of this same
				// CLIENT_ID='__CIMD__' identity; unlisted, HF rejects its callback as an unregistered
				// redirect_uri. One per host sign-in answers on, so chat.aipotluck.org's callback is
				// registered too. client_id stays on PUBLIC_ORIGIN: HF identifies the app by
				// this document's URL.
				...huggingFaceCallbackOrigins(publicOrigin).map((origin) =>
					new URL(`${AUTH_BASE_PATH}/callback/huggingface`, origin).toString()
				),
			],
			token_endpoint_auth_method: "none",
			scopes: OIDConfig.SCOPES,
		}),
		{
			headers: {
				"Content-Type": "application/json",
			},
		}
	);
};
