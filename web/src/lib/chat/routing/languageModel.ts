/**
 * A self-hosted operator's model for each language (`roles.languages` in the models file). Auto sends a
 * message there before it scores any model, so it also reaches a model the catalog does not list.
 */
import type { DraftAnalysis } from './classifier';
import { parentLanguage } from './languages';
import { localClassifier } from './localClassifier';
import { DEFAULT_ROUTING, shownLanguage, type RoutingConfig } from './router';

/**
 * The served model the operator named for the language this draft is in, or undefined. A draft whose
 * language is a guess (`shownLanguage`) goes to none, and neither does one whose model is busy or not
 * served: Auto then chooses as it would without the file.
 */
export function languageModelFor(
	analysis: DraftAnalysis,
	languageModels: Readonly<Record<string, string>> | undefined,
	servedIds: readonly string[],
	opts: { config?: RoutingConfig; busy?: readonly string[] } = {}
): string | undefined {
	if (!languageModels) return undefined;
	let tag: string | undefined = shownLanguage(analysis, opts.config ?? DEFAULT_ROUTING);
	while (tag && !Object.hasOwn(languageModels, tag)) tag = parentLanguage(tag);
	const id = tag && languageModels[tag];
	return id && servedIds.includes(id) && !opts.busy?.includes(id) ? id : undefined;
}

/**
 * A message sent before the composer read it, read now. The instant heuristic knows few languages, so
 * without this a message pasted and sent at once would miss its language's model. Undefined when there is
 * nothing to wait for, so a stack that names no languages sends as it always did.
 */
export function readBeforeRouting(
	message: string,
	known: DraftAnalysis | undefined,
	languageModels: Readonly<Record<string, string>> | undefined
): Promise<DraftAnalysis | undefined> | undefined {
	if (known || !languageModels || Object.keys(languageModels).length === 0) return undefined;
	return localClassifier(message).catch(() => undefined);
}
