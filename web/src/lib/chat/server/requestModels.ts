/**
 * The models this request may use: the shared registry (models.ts), or with MODEL_GATEWAY_USES_SIGN_IN on
 * the signed-in person's own (personModels.ts). Code that runs for a request reads these, never the shared
 * registry's exports, which are empty in that mode.
 */
import * as shared from "$lib/chat/server/models";
import type { ProcessedModel } from "$lib/chat/server/models";
import { gatewayUsesSignIn } from "$lib/chat/server/gatewaySignIn";
import { getRequestContext } from "$lib/chat/server/requestContext";

const own = () => getRequestContext()?.gatewayPerson?.registry;

export const requestModels = (): ProcessedModel[] => own()?.models ?? shared.models;

/** Undefined, whatever the type says, while no registry could be built. As with the shared export. */
export const requestDefaultModel = (): ProcessedModel => {
	const registry = own();
	return registry ? (registry.defaultModel as ProcessedModel) : shared.defaultModel;
};

export const requestTaskModel = (): ProcessedModel => {
	const registry = own();
	return registry ? (registry.taskModel as ProcessedModel) : shared.taskModel;
};

/** Whether this request has a model to chat with. */
export const requestCanServe = (): boolean =>
	gatewayUsesSignIn() ? requestDefaultModel() !== undefined : shared.registryCanServe();
