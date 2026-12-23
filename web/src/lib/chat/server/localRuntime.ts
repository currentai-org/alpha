// The desktop app's local mode: one person's Alpha on their own computer, with no account.
//
// The person is a real row in `users`, made on first start with a random id, that owns the chats, files
// and settings in this computer's own database (localOwner.ts). It is not a guest, whose chats expire,
// and not a login everyone shares.
//
// NO ENVIRONMENT VARIABLE TURNS THIS ON, because a variable can be set on a hosted deployment by
// mistake, where it would hand every visitor the same owner. Three things must all hold:
//
// 1. The build was made for the desktop (`__DESKTOP_BUILD__`, vite.defines.ts). In every other build
//    `localRuntime()` is `return null`, so nothing at run time can turn it on. vite.defines.ts refuses to
//    make a desktop build that is also a deployment.
// 2. The desktop launcher (desktop/server/main.mjs) put a LocalRuntime on `globalThis` in this same process before
//    it loaded the server. serve.mjs, `node build` and Vercel never do.
// 3. Nothing says this process is a deployment. If something does, starting fails rather than serving.
//
// Relative imports only: db/client.ts reads this, and plain tsx scripts load that without SvelteKit.
import type { Duplex } from "node:stream";
import { deployEnvName } from "../../server/runtimeEnv.js";

/** Where the launcher leaves the runtime. desktop/server/main.mjs uses the same key. */
export const LOCAL_RUNTIME_KEY = Symbol.for("aipotluck.alpha.localRuntime");

/** `builtin`: a model Alpha downloaded and runs itself. `ollama`: a model app on this computer. `service`: any
 *  OpenAI-compatible address, usually with a key. */
export type ModelConnectionKind = "builtin" | "ollama" | "service";

export interface ModelConnection {
	kind: ModelConnectionKind;
	/** OpenAI-compatible base, ending in /v1 for Ollama. Empty for `builtin`: the launcher has a new one each start. */
	baseUrl: string;
	/** The model a new chat starts on. */
	model: string;
	/** Every model the picker offers, `model` first. */
	models: string[];
	/** The model for side calls (titles, whether to search), when the chat model is a poor fit for them. */
	taskModel?: string;
}

export interface SavedModelConnection extends ModelConnection {
	hasKey: boolean;
	/** It was saved with a key this start does not have: this computer has no keychain that keeps one. */
	keyMissing: boolean;
}

/** A model this computer can run. Sizes are in bytes. */
export interface LocalModelChoice {
	id: string;
	name: string;
	maker: string;
	/** Where the maker or packager describes it. */
	page: string;
	quality: "small" | "medium" | "large";
	/** An estimate for this computer. */
	speed: "fast" | "steady" | "slow" | "verySlow";
	/** What is left to download, the engine included. */
	download: number;
	/** What it will take up on the disk that it does not yet. */
	disk: number;
	/** What the disk must have free to start, and whether it has. */
	space: number;
	room: boolean;
}

export interface LocalModelJob {
	model: string;
	phase: "engine" | "unpacking" | "model" | "preparing" | "ready" | "stopped" | "failed";
	/** Bytes while downloading, a share of 1 while preparing. */
	done: number;
	total: number;
	problem?: "network" | "disk" | "damaged" | "memory" | "engine";
}

export interface LocalModelsState {
	freeDisk: number;
	/** The one to suggest, or null and why there is none. */
	suggested: string | null;
	reason: "system" | "memory" | "disk" | null;
	choices: LocalModelChoice[];
	installed: { id: string; name: string; bytes: number }[];
	job: LocalModelJob | null;
}

/** The models Alpha downloads and runs on this computer (desktop/server/local/). */
export interface LocalModels {
	status(): Promise<LocalModelsState>;
	/** Download it and get it ready, or carry on. Returns why it could not start, or null. */
	start(id: string): Promise<"memory" | "disk" | null>;
	/** Stop, and keep what has been downloaded. */
	cancel(): Promise<void>;
	/** Delete a model, finished or not. If it was the one in use, the server restarts with none chosen. */
	remove(id: string): Promise<{ restarting: boolean }>;
}

export interface LocalRuntime {
	localModels: LocalModels;
	/** The owner row's id: 24 hex characters, made once for this computer. */
	ownerId: string;
	/** A new connection to the database inside this process. It never touches the network. */
	connectDatabase(): Duplex;
	/** The saved model connection, or null before the person has chosen one. Never holds the key. */
	modelConnection(): SavedModelConnection | null;
	/** The saved key, for checking a connection the person is editing without asking for it again. */
	modelKey(): string | null;
	/**
	 * Save the connection, then restart the server on it. `apiKey` undefined keeps the saved key.
	 * `keyKept` is false when this computer has no working keychain, so the key lasts until Alpha quits.
	 */
	saveModelConnection(next: ModelConnection & { apiKey?: string | null }): Promise<{ keyKept: boolean }>;
}

const desktopBuild = (): boolean => typeof __DESKTOP_BUILD__ !== "undefined" && __DESKTOP_BUILD__;

/** Why this process counts as a deployment, or null when nothing says it is one. */
export function deploymentMarker(env: Record<string, string | undefined> = process.env): string | null {
	const declared = (deployEnvName(env) ?? "").trim().toLowerCase();
	if (declared && declared !== "development") return `DEPLOY_ENV is ${declared}`;
	if ((env.VERCEL ?? "").trim()) return "VERCEL is set";
	if ((env.ALPHA_EDITION ?? "").trim().toLowerCase() === "hosted") return "ALPHA_EDITION is hosted";
	return null;
}

/** What a desktop build does: the launcher's runtime, null without one, and an error on a deployment. Apart
 *  from `localRuntime` so a test can reach it; nothing else may call it. */
export function launcherRuntime(): LocalRuntime | null {
	const runtime = (globalThis as { [LOCAL_RUNTIME_KEY]?: LocalRuntime })[LOCAL_RUNTIME_KEY];
	if (!runtime) return null;
	const marker = deploymentMarker();
	if (marker) throw new Error(`[local] the desktop's no-account mode refuses to run on a deployment: ${marker}`);
	if (!/^[0-9a-f]{24}$/.test(runtime.ownerId)) throw new Error("[local] the desktop launcher gave no owner id");
	return runtime;
}

/** The desktop launcher's runtime, or null everywhere else. */
export const localRuntime = (): LocalRuntime | null => (desktopBuild() ? launcherRuntime() : null);

/** Whether this is the desktop app, where everything belongs to the one person using it. */
export const localMode = (): boolean => localRuntime() !== null;
