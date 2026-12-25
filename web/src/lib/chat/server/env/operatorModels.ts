// A self-hosted Alpha's own model list. ALPHA_MODELS_FILE names a JSON file outside web/config/
// holding providers, models and roles in config/inference.ts's schema. The file replaces the env vars the
// model layer reads (OPENAI_BASE_URL, OPENAI_API_KEY, MODEL_ALLOWLIST and the role models), so a self-host
// changes which models it offers by editing its own file, never the repo.
//
// It is validated where the env is read, at boot: a role naming a model the file does not list, or any
// other schema problem, throws with the file's path in the message, and the server does not start.
//
// The default chat model's provider becomes the primary endpoint. A picker model on another provider is
// served by that provider: each one is filed as an extra endpoint under the names the Open WebUI path uses
// (extraEndpointEnv), so models.ts lists its /models and sends its models there with its own key. The role
// models (task, arithmetic_route, compare_panel, aggregator) are side calls on the primary endpoint, so
// they must sit on the default chat model's provider.

import { readFileSync } from "node:fs";
import {
	buildInferenceConfig,
	committedConfigEnv,
	inferenceEnvironment,
	type InferenceConfig,
} from "../../../../../config/inference";
import { deployEnvName } from "../../../server/runtimeEnv.js";
import { detectedTagFor } from "../../routing/languages";
import { extraEndpointEnv } from "./openWebUiAliases";

/** The highest extra-endpoint number models.ts reads (filedExtraEndpoints). */
const LAST_EXTRA_ENDPOINT = 64;

const MODELS_FILE_ENV = "ALPHA_MODELS_FILE";

/** The env vars an operator file decides. Set from the file, or cleared when the file leaves a role out. */
const ROLE_ENV = {
	task: "TASK_MODEL",
	arithmetic_route: "ARITHMETIC_ROUTE_MODEL",
	compare_panel: "COMPARE_PANEL",
	aggregator: "AGGREGATOR_MODEL",
} as const;

/** Model settings the file replaces, so a stale value in .env cannot quietly win over it. */
const REPLACED_ENV = [
	"OPENAI_BASE_URL",
	"OPENAI_API_KEY",
	"OPENAI_API_BASE_URLS",
	"OPENAI_API_KEYS",
	"MODEL_ALLOWLIST",
	"SECOND_OPINION_MODEL",
	"THIRD_OPINION_MODEL",
	...Object.values(ROLE_ENV),
] as const;

export type OperatorModels = {
	path: string;
	config: InferenceConfig;
	/** Models the file marks tool-capable (`model_info.supports_function_calling`). */
	toolModels: string[];
	/** Detected language tag to the model its messages go to (`roles.languages`). */
	languageModels: Record<string, string>;
	/** The env values the file sets. An empty string clears a setting. */
	env: Record<string, string>;
	/** Env vars that held a value before the file replaced them, names only. */
	replaced: string[];
};

const fail = (path: string, problem: string): never => {
	throw new Error(`[models file] ${path} (${MODELS_FILE_ENV}): ${problem}`);
};

/**
 * Read, validate and translate the operator file `path` into the env the model layer reads. Pure apart
 * from the read, which `read` replaces in specs. Throws with `path` in the message on any problem.
 */
function loadOperatorModels(
	path: string,
	env: Record<string, string | undefined>,
	read: (p: string) => string = (p) => readFileSync(p, "utf8")
): OperatorModels {
	if (committedConfigEnv(env)) {
		fail(
			path,
			"the file is read only on a self-hosted Alpha. Set ALPHA_EDITION=selfhost, or unset ALPHA_MODELS_FILE on a hosted deployment, whose models come from config/inference.ts."
		);
	}
	let raw: string;
	try {
		raw = read(path);
	} catch (e) {
		return fail(path, `cannot be read: ${e instanceof Error ? e.message : String(e)}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (e) {
		return fail(path, `is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return fail(path, "must hold one JSON object with providers, model_list and roles");
	}

	let config: InferenceConfig;
	try {
		config = buildInferenceConfig({
			environment: inferenceEnvironment(deployEnvName(env)),
			...(parsed as Record<string, unknown>),
		} as Parameters<typeof buildInferenceConfig>[0]);
	} catch (e) {
		return fail(path, e instanceof Error ? e.message : String(e));
	}

	const models = new Map(config.model_list.map((m) => [m.model_name, m]));
	for (const m of config.model_list) {
		if (m.litellm_params.model !== m.model_name) {
			fail(
				path,
				`model ${m.model_name} is sent upstream as ${m.litellm_params.model}. Alpha lists a model by the id its server reports, so set model_name to ${m.litellm_params.model}.`
			);
		}
	}

	const { roles } = config;
	const picker = roles.picker.length
		? roles.picker
		: [roles.default_chat, ...config.model_list.map((m) => m.model_name).filter((id) => id !== roles.default_chat)];
	if (picker[0] !== roles.default_chat) {
		fail(path, `roles.default_chat is ${roles.default_chat}, but the first picker entry is ${picker[0]}. The first picker entry is the default chat model, so make them the same.`);
	}

	const provider = models.get(roles.default_chat)!.litellm_params.provider;
	const roleModels = [
		...[roles.task, roles.arithmetic_route, roles.aggregator].filter((id): id is string => !!id),
		...roles.compare_panel,
	];
	for (const id of roleModels) {
		const p = models.get(id)!.litellm_params.provider;
		if (p !== provider) {
			fail(path, `model ${id} has a role but is on provider ${p}, while the default chat model is on ${provider}. Side calls go to the default chat model's provider, so every model with a role must be on it. A model on another provider can be offered in the picker.`);
		}
	}

	const languageModels: Record<string, string> = {};
	for (const [code, model] of Object.entries(roles.languages)) {
		const tag = detectedTagFor(code);
		if (!tag) {
			fail(path, `roles.languages names ${code}, which is not a language code Alpha can detect. Use the language's three-letter ISO 639-3 code, such as yor for Yoruba.`);
			continue;
		}
		if (tag in languageModels) {
			fail(path, `roles.languages names one language twice: ${code} is also ${tag}.`);
		}
		if (!picker.includes(model)) {
			fail(path, `roles.languages sends ${code} to ${model}, which is not in roles.picker. Alpha sends messages only to models it offers.`);
		}
		languageModels[tag] = model;
	}

	const keyOf = (name: string) => {
		const prov = config.providers.find((p) => p.name === name)!;
		// The file names its key variables, and SvelteKit's $env carries only the variables src/env.ts
		// declares, so a name of the operator's own choosing is read from the process too.
		const key = (env[prov.api_key_env] ?? process.env[prov.api_key_env] ?? "").trim();
		if (!key) {
			fail(path, `provider ${name} reads its key from ${prov.api_key_env}, which is not set. For a server that takes no key, set it to any value, such as none.`);
		}
		return { prov, key };
	};
	const { prov, key } = keyOf(provider);

	// Every other provider a picker model sits on, in the file's provider order, as an extra endpoint.
	const pickerProviders = new Set(picker.map((id) => models.get(id)!.litellm_params.provider));
	const extras = config.providers.filter((p) => p.name !== provider && pickerProviders.has(p.name));
	if (extras.length > LAST_EXTRA_ENDPOINT - 1) {
		fail(path, `the picker uses ${extras.length + 1} providers; Alpha serves at most ${LAST_EXTRA_ENDPOINT}.`);
	}
	const extraEnv: Record<string, string> = {};
	// Clear every numbered endpoint first, so one left in .env cannot add models the file does not offer.
	for (let n = 2; n <= LAST_EXTRA_ENDPOINT; n++) {
		const names = extraEndpointEnv(n);
		if ((env[names.urlEnv] ?? "").trim()) extraEnv[names.urlEnv] = "";
		if ((env[names.keyEnv] ?? "").trim()) extraEnv[names.keyEnv] = "";
	}
	for (const [i, p] of extras.entries()) {
		if (!p.lists_models) {
			fail(path, `provider ${p.name} has lists_models false, but a picker model on a second provider is offered only when that provider's GET /models lists it. Set lists_models to true if it does, or move the model to provider ${provider}.`);
		}
		const names = extraEndpointEnv(i + 2);
		extraEnv[names.urlEnv] = p.api_base.replace(/\/$/, "");
		extraEnv[names.keyEnv] = keyOf(p.name).key;
	}

	const out: Record<string, string> = {
		OPENAI_BASE_URL: prov.api_base.replace(/\/$/, ""),
		OPENAI_API_KEY: key,
		OPENAI_API_BASE_URLS: "",
		OPENAI_API_KEYS: "",
		MODEL_ALLOWLIST: picker.join(","),
		SECOND_OPINION_MODEL: "",
		THIRD_OPINION_MODEL: "",
		[ROLE_ENV.task]: roles.task ?? "",
		[ROLE_ENV.arithmetic_route]: roles.arithmetic_route ?? "",
		[ROLE_ENV.compare_panel]: roles.compare_panel.join(","),
		[ROLE_ENV.aggregator]: roles.aggregator ?? "",
		...extraEnv,
	};
	const replaced = REPLACED_ENV.filter((k) => (env[k] ?? "").trim() && env[k] !== out[k]);
	const toolModels = config.model_list.filter((m) => m.model_info.supports_function_calling === true).map((m) => m.model_name);
	return { path, config, env: out, replaced, toolModels, languageModels };
}

// The loaded file's tool-capable models, for the catalog. An OpenAI-compatible server's `/models` says
// nothing about tools, so on a self-host the operator's file is the only place that can.
let operatorToolModels: ReadonlySet<string> = new Set();

/** Whether the operator's models file marks `modelId` tool-capable. */
export function operatorMarksTools(modelId: string): boolean {
	return operatorToolModels.has(modelId);
}

let languageModels: Readonly<Record<string, string>> = {};

/** The models the operator's file sends each language to, by detected tag; empty when it names none. */
export function operatorLanguageModels(): Readonly<Record<string, string>> {
	return languageModels;
}

/**
 * When ALPHA_MODELS_FILE is set, load it and write its values into `env` (mutated in place). Returns the
 * load, or null when the variable is unset. Throws on any problem with the file.
 */
export function applyOperatorModels(
	env: Record<string, string | undefined>,
	read?: (p: string) => string
): OperatorModels | null {
	const path = (env[MODELS_FILE_ENV] ?? "").trim();
	if (!path) return null;
	const loaded = loadOperatorModels(path, env, read);
	Object.assign(env, loaded.env);
	operatorToolModels = new Set(loaded.toolModels);
	languageModels = loaded.languageModels;
	return loaded;
}
