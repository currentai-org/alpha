import { isHfRouter } from "./providerPin";

const norm = (u: string) => u.trim().replace(/\/+$/, "");

/**
 * The lane talks straight to a model's own host (for example Mistral's La Plateforme): neither the
 * LiteLLM gateway nor the Hugging Face router sits in front of it.
 *
 * @remarks
 * Those two report what answered in response headers (`x-litellm-model-api-base`,
 * `x-inference-provider`). A direct host sends neither, so the only record of the served model is
 * the model id in its own response body, and the backend is the host the request connected to.
 *
 * `OPENAI_BASE_URL` is hosted Alpha's gateway, but on a self-host it is the operator's one provider.
 * There it counts as direct unless the response carries a LiteLLM header, which the operator's own
 * gateway would send.
 */
export function isDirectLane(
	baseURL: string | undefined,
	gatewayBaseURL: string | undefined,
	selfHost = false,
	headers?: Headers
): boolean {
	if (!baseURL || !gatewayBaseURL) return false;
	if (norm(baseURL) === norm(gatewayBaseURL)) {
		if (!selfHost || !headers) return false;
		if ([...headers.keys()].some((name) => name.startsWith("x-litellm-"))) return false;
	}
	return !isHfRouter(baseURL);
}
