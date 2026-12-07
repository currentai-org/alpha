import { goto } from '$app/navigation';
import { page } from '$app/state';
import { m } from '$lib/paraglide/messages.js';
import { base } from '$lib/chat/paths';
import { isActiveConversationId } from '$lib/chat/utils/conversationId';

// The browser notification for a long task that parked on its card while a tab was open (stores/waitingTasks).
// It shows only where the person allowed notifications. BackgroundTaskNotice asks for that ("Notify me if it
// needs me") while a task runs, when the reason for asking is on screen. Clicking it opens the conversation,
// where the card is. Each task's notification carries one tag, so open tabs share a single notification.

export function notificationsAllowed(): boolean {
	return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

/** The tasks this browser has already notified about, newest last: every tab and every reload reads the
 *  same list, so a task is announced once. Capped, since an old id can never park again. */
const NOTIFIED_KEY = 'alpha:parked-tasks-notified';
const NOTIFIED_CAP = 50;

/** Records `taskId` as announced. False when this browser already announced it. */
export function claimNotification(taskId: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): boolean {
	let seen: string[] = [];
	try {
		const raw = JSON.parse(storage.getItem(NOTIFIED_KEY) ?? '[]');
		if (Array.isArray(raw)) seen = raw.filter((x): x is string => typeof x === 'string');
	} catch {
		// A list this code cannot read is started again.
	}
	if (seen.includes(taskId)) return false;
	try {
		storage.setItem(NOTIFIED_KEY, JSON.stringify([...seen, taskId].slice(-NOTIFIED_CAP)));
	} catch {
		// Storage full or refused: announce anyway, at the cost of a repeat on the next tab.
	}
	return true;
}

export function notifyTaskParked(task: { taskId: string; conversationId: string }, title?: string): void {
	if (!notificationsAllowed()) return;
	// The person is looking at the card already.
	if (document.visibilityState === 'visible' && isActiveConversationId(task.conversationId, page.params.id)) return;
	if (!claimNotification(task.taskId)) return;
	const shown = title?.trim();
	const n = new Notification(m.chat_taskParkedNotificationTitle(), {
		body: shown ? m.chat_taskParkedNotificationBody({ title: shown }) : m.chat_taskParkedNotificationBodyUntitled(),
		tag: `task-parked-${task.taskId}`,
	});
	n.onclick = () => {
		window.focus();
		n.close();
		void goto(`${base}/conversation/${task.conversationId}`);
	};
}
