// What the tool-call probe (deploy/tool-call-probe.sh) measured on each model, read by every deployment.
//
// A chat model is offered only when its provider returns real `tool_calls`: 5 of 5 identical requests
// make it tool-capable and put it on the native tool path, and a model that answered without a tool
// call or with a 4xx is not offered, whatever a gateway lists. A model the probe has no answer for, or
// only saw failing with 5xx, is left as it is. The file's `exceptions` are offered as they are whatever
// they score: Apertus 1.5, and the self-host's bundled CPU model. Its `excluded` models are not offered
// whatever they score, each for the reason the file gives (Apertus 1.0, which answers too poorly), so a
// probe run that sees them call tools cannot put them back.
//
// Ids are compared on catalogKey, so a verdict on a gateway id covers the host's own name for the same
// weights (config/served-as.json) and the bare id a direct host serves.

import probe from "../../../../config/tool-call-probe.json" with { type: "json" };
import { catalogKey } from "$lib/chat/routing/catalog";

type Verdict = "pass" | "fail" | "unavailable";
type ProbeFile = {
	exceptions: string[];
	excluded?: Record<string, string>;
	models: Record<string, { verdict: Verdict }>;
};

/** The verdicts by catalog key, the exceptions left out. */
function readProbe(file: ProbeFile): Map<string, Verdict> {
	const exceptions = new Set(file.exceptions.map((id) => catalogKey(id)));
	const verdicts = new Map<string, Verdict>();
	for (const [id, row] of Object.entries(file.models)) {
		const key = catalogKey(id);
		if (exceptions.has(key)) continue;
		// Two ids for the same weights that disagree: a failure wins, so a model is offered only when
		// every name it was probed under called the tool, and an outage on one name moves nothing.
		const was = verdicts.get(key);
		if (was === "fail" || (was === "pass" && row.verdict === "unavailable")) continue;
		verdicts.set(key, row.verdict);
	}
	for (const id of Object.keys(file.excluded ?? {})) verdicts.set(catalogKey(id), "fail");
	return verdicts;
}

const verdicts = readProbe(probe as ProbeFile);

function verdictFor(modelId: string | undefined): Verdict | undefined {
	return modelId ? verdicts.get(catalogKey(modelId)) : undefined;
}

/** Whether the probe saw this model return a tool call on every request. */
export function probedToolCalls(modelId: string | undefined): boolean {
	return verdictFor(modelId) === "pass";
}

/** Whether the probe saw this model answer without a tool call or refuse the request, or the file
 *  excludes it: it is not offered. */
export function failsToolProbe(modelId: string | undefined): boolean {
	return verdictFor(modelId) === "fail";
}
