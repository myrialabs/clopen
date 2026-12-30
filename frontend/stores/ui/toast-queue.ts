/** Which toasts are on screen, and for how long. */

import type { ToastNotification } from '$shared/types/ui/notifications';

type Timed = Pick<ToastNotification, 'type' | 'title' | 'message' | 'actions'> & { duration?: number };

/** Reading speed, on the slow side: a toast comes unasked, so finding it takes a moment too. */
const MS_PER_CHARACTER = 55;
const FIND_IT = 1500;
const LONGEST = 15000;

function shortest(toast: Timed): number {
	if (toast.type === 'error' || toast.actions?.length) return 9000;
	if (toast.type === 'warning') return 6000;
	return toast.message ? 4000 : 2000;
}

/** Long enough to read. A caller may ask for longer, never for less. */
export function toastDuration(toast: Timed): number {
	if (toast.duration === 0) return 0;
	const reading = FIND_IT + (toast.title.length + (toast.message?.length ?? 0)) * MS_PER_CHARACTER;
	const enough = Math.min(LONGEST, Math.max(shortest(toast), toast.message ? reading : 0));
	return Math.max(enough, toast.duration ?? 0);
}

/** How long it has to have been there before a waiting one may take its place. */
export function timeOnScreen(toast: Pick<ToastNotification, 'type' | 'duration'>, waiting: boolean): number {
	if (!waiting) return toast.duration;
	return Math.min(toast.duration, toast.type === 'error' ? 5000 : 2500);
}

/**
 * The toasts to draw, oldest first. One that stays until it is dismissed would
 * hold its place for good, so it steps aside while others need the room.
 */
export function visibleToasts<T extends Pick<ToastNotification, 'duration'>>(toasts: T[], limit: number): T[] {
	const timed = toasts.filter((toast) => toast.duration > 0).slice(0, limit);
	const room = limit - timed.length;
	const staying = room > 0 ? toasts.filter((toast) => toast.duration === 0).slice(-room) : [];
	return toasts.filter((toast) => timed.includes(toast) || staying.includes(toast));
}
