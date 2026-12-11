// The deployment's stand-ins: a configured model id the gateway no longer lists, answered by a listed
// minor-version sibling (modelsCatalog.ts). The chat layout sets it from the model list on every load,
// in the browser and in a server render, and every name the app shows for a catalog model reads it
// (catalog.ts), so a visitor sees the version that answers wherever a model is named.
import { SvelteMap } from 'svelte/reactivity';

/** Configured id, lower case, to the sibling id that answers for it. Reactive, so labels follow a reload. */
const standIns = new SvelteMap<string, string>();

/** Replace the stand-ins with those the model list names (`answeredBy`). */
export function setStandIns(models: readonly { id: string; answeredBy?: string }[] | undefined): void {
	const next = new Map((models ?? []).filter((m) => m.answeredBy).map((m) => [m.id.toLowerCase(), m.answeredBy!]));
	for (const key of [...standIns.keys()]) if (!next.has(key)) standIns.delete(key);
	for (const [key, sibling] of next) if (standIns.get(key) !== sibling) standIns.set(key, sibling);
}

/** The sibling answering for a configured id, if one is. */
export function standInFor(id: string | undefined): string | undefined {
	return id ? standIns.get(id.toLowerCase()) : undefined;
}

/** The configured id a served id stands in for, if it is a stand-in. */
export function standingInFor(servedId: string | undefined): string | undefined {
	if (!servedId) return undefined;
	const lo = servedId.toLowerCase();
	for (const [configured, sibling] of standIns) if (sibling.toLowerCase() === lo) return configured;
	return undefined;
}
