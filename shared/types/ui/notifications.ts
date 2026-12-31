/**
 * Notification and toast types
 */

import type { NotificationType, ButtonAction } from './index';

export interface ToastNotification {
	id: string;
	type: NotificationType;
	title: string;
	/** Left out when the title says it all; the toast is then a single line. */
	message?: string;
	/** How long it stays, in ms. 0 stays until it is dismissed. */
	duration: number;
	/** How often it was reported while on screen. */
	count: number;
	actions?: ButtonAction[];
	/** Called when the user closes it, not when it is taken away or runs out. */
	onDismiss?: () => void;
}
