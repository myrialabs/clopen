/**
 * Toasts: short messages about something that just happened.
 *
 * Wording, so they read alike everywhere:
 * - done: what happened, "Branch created";
 * - failed: "Could not …", with the reason as the message;
 * - copied: `showCopied('Link')`, a single line.
 *
 * Only a few are shown at once and the others wait their turn (`toast-queue.ts`),
 * so no error is pushed off the screen before it was seen.
 */

import type { ToastNotification } from '$shared/types/ui/notifications';
import { toastDuration } from './toast-queue';

export const notificationStore = $state({
	notifications: [] as ToastNotification[]
});

export type NewNotification = Omit<ToastNotification, 'id' | 'count' | 'duration'> & { duration?: number };

let counter = 0;

/** Show a toast. The same one again counts up on the one that is still there. */
export function addNotification(notification: NewNotification): ToastNotification {
	const duration = toastDuration(notification);
	const same = notificationStore.notifications.find(
		(shown) => shown.type === notification.type && shown.title === notification.title && shown.message === notification.message
	);
	if (same) {
		same.count += 1;
		same.duration = duration;
		same.actions = notification.actions;
		return same;
	}
	const added: ToastNotification = { ...notification, id: `toast-${++counter}`, count: 1, duration };
	notificationStore.notifications.push(added);
	return added;
}

export function removeNotification(id: string) {
	notificationStore.notifications = notificationStore.notifications.filter((n) => n.id !== id);
}

export function showSuccess(title: string, message?: string, duration?: number) {
	return addNotification({ type: 'success', title, message, duration });
}

export function showError(title: string, message?: string, duration?: number) {
	return addNotification({ type: 'error', title, message, duration });
}

export function showWarning(title: string, message?: string, duration?: number) {
	return addNotification({ type: 'warning', title, message, duration });
}

export function showInfo(title: string, message?: string, duration?: number) {
	return addNotification({ type: 'info', title, message, duration });
}

/** Say that something was copied, or that the browser did not allow it. */
export function showCopied(what: string, ok = true) {
	return ok ? showSuccess(`${what} copied`) : showError('Could not copy', 'The browser did not allow it. Select the text and copy it yourself.');
}

export function showNotificationWithActions(
	type: ToastNotification['type'],
	title: string,
	message: string,
	actions: NonNullable<ToastNotification['actions']>,
	duration?: number
) {
	return addNotification({ type, title, message, actions, duration });
}
