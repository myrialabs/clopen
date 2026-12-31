<!--
  Where toasts appear: the top right corner of a desktop, the top of a compact
  screen. Below the first row of buttons either way (the panels' own, or the top
  bar), so a toast never lies on what the user was about to press.

  Above every dialog, or a dialog would hide the toast about what it started.
-->
<script lang="ts">
	import { flip } from 'svelte/animate';
	import { cubicOut } from 'svelte/easing';
	import { prefersReducedMotion } from 'svelte/motion';
	import { notificationStore, removeNotification } from '$frontend/stores/ui/notification.svelte';
	import { visibleToasts } from '$frontend/stores/ui/toast-queue';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import { rem } from '$frontend/utils/rem';
	import NotificationToast, { type SwipeDirection } from './NotificationToast.svelte';

	const all = $derived(notificationStore.notifications);
	const shown = $derived(visibleToasts(all, viewport.isPhone ? 1 : 3));
	const waiting = $derived(all.some((toast) => toast.duration > 0 && !shown.includes(toast)));

	/** Which way each one was thrown, so it leaves in that direction. */
	const thrown = new Map<string, SwipeDirection>();

	function dismiss(id: string, direction?: SwipeDirection) {
		if (direction) thrown.set(id, direction);
		notificationStore.notifications.find((toast) => toast.id === id)?.onDismiss?.();
		removeNotification(id);
	}

	const still = () => prefersReducedMotion.current;

	function arrive(_node: HTMLElement) {
		const from = still() ? 0 : -rem(1.5);
		return {
			duration: still() ? 120 : 260,
			easing: cubicOut,
			css: (t: number, u: number) => `transform: translateY(${u * from}px) scale(${still() ? 1 : 0.96 + 0.04 * t}); opacity: ${t}`
		};
	}

	function leave(_node: HTMLElement, id: string) {
		const direction = thrown.get(id);
		thrown.delete(id);
		const distance = still() ? 0 : rem(direction ? 12 : 1);
		const x = direction === 'left' ? -distance : direction === 'right' ? distance : 0;
		const y = !direction || direction === 'up' ? -distance : 0;
		return {
			duration: still() ? 120 : 180,
			easing: cubicOut,
			css: (t: number, u: number) => `transform: translate(${u * x}px, ${u * y}px); opacity: ${t}`
		};
	}
</script>

<div
	class="fixed z-[10200] flex flex-col gap-2 pointer-events-none
		top-[calc(var(--view-top,0rem)+env(safe-area-inset-top)+var(--banner-height,0rem)+3.75rem)] transition-[top] duration-200 motion-reduce:transition-none
		{viewport.isCompact ? 'inset-x-2 mx-auto max-w-md items-center' : 'right-4 w-92 items-end'}"
	role="region"
	aria-label="Notifications"
	aria-live="polite"
	data-above-overlays
>
	{#each shown as toast (toast.id)}
		<div
			class="flex max-w-full {toast.message ? 'w-full' : ''}"
			animate:flip={{ duration: still() ? 0 : 220, easing: cubicOut }}
			in:arrive
			out:leave={toast.id}
		>
			<NotificationToast notification={toast} {waiting} onDismiss={(direction) => dismiss(toast.id, direction)} />
		</div>
	{/each}
</div>
