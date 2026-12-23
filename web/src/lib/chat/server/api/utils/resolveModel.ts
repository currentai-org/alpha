// SPDX-FileCopyrightText: 2018- The Hugging Face team
// SPDX-License-Identifier: Apache-2.0
// Modified by Current AI from huggingface/chat-ui.
import { error } from "@sveltejs/kit";

/**
 * Resolve a model by namespace and optional model name.
 * Looks up in the models registry and returns the model, or throws 404 if not found or unlisted.
 */
export async function resolveModel(namespace: string, model?: string) {
	let modelId = namespace;
	if (model) {
		modelId += "/" + model;
	}

	try {
		const { requestModels } = await import("$lib/chat/server/requestModels");
		const found = requestModels().find((m) => m.id === modelId);
		if (!found || found.unlisted) {
			error(404, "Model not found");
		}
		return found;
	} catch (e) {
		// Re-throw SvelteKit HttpErrors
		if (e && typeof e === "object" && "status" in e) {
			throw e;
		}
		error(500, "Models not available");
	}
}
