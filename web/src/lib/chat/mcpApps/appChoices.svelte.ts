// What the person has chosen for each plugin app on this page: pinned, just listed, or off. The server's answer
// comes with the listing (`pinned`); a choice made here is laid over it at once, so the pill, the list and the
// header agree without a reload, and taken back if it could not be saved.
import { CHAT_API_PATH } from '$lib/chat/paths';
import type { McpAppPillInfo } from './payload';
import type { AppChoice } from './pillRules';

const chosen = $state<Record<string, AppChoice>>({});

export const isPinned = (app: Pick<McpAppPillInfo, 'fnName' | 'pinned'>): boolean =>
	(chosen[app.fnName] ?? (app.pinned ? 'pinned' : 'listed')) === 'pinned';

/** One at a time, so two quick choices are saved in the order they were made. */
let last: Promise<unknown> = Promise.resolve();

/** Saves the choice for one app. False when it was not saved, and then it is back as it was. */
export async function chooseApp(fnName: string, choice: AppChoice): Promise<boolean> {
	const was = chosen[fnName];
	chosen[fnName] = choice;
	const save = last.then(async () => {
		const res = await fetch(`${CHAT_API_PATH}/mcp-apps/pills`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ fnName, choice })
		});
		await res.text();
		return res.ok;
	}).catch(() => false);
	last = save;
	if (await save) return true;
	if (chosen[fnName] === choice) {
		if (was === undefined) delete chosen[fnName];
		else chosen[fnName] = was;
	}
	return false;
}
