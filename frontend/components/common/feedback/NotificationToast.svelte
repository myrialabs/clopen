<!-- One toast. It waits while it is being read: under the pointer, touched, or unfolded. -->
<script lang="ts" module>
	export type SwipeDirection = 'left' | 'right' | 'up';
</script>

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { timeOnScreen } from '$frontend/stores/ui/toast-queue';
	import { copyText } from '$frontend/utils/clipboard';
	import { rem } from '$frontend/utils/rem';
	import type { ToastNotification } from '$shared/types/ui/notifications';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		notification: ToastNotification;
		/** Others are waiting for their turn. */
		waiting: boolean;
		onDismiss: (direction?: SwipeDirection) => void;
	}

	const { notification, waiting, onDismiss }: Props = $props();

	const LOOK: Record<ToastNotification['type'], { icon: IconName; color: string }> = {
		success: { icon: 'lucide:circle-check', color: 'text-green-600 dark:text-green-400' },
		error: { icon: 'lucide:circle-x', color: 'text-red-600 dark:text-red-400' },
		warning: { icon: 'lucide:triangle-alert', color: 'text-amber-600 dark:text-amber-400' },
		info: { icon: 'lucide:info', color: 'text-blue-600 dark:text-blue-400' }
	};
	const look = $derived(LOOK[notification.type]);

	// ── Time ──
	let hovered = $state(false);
	let focused = $state(false);
	let touched = $state(false);
	let expanded = $state(false);
	let hidden = $state(document.hidden);
	const paused = $derived(hovered || focused || touched || expanded || hidden);

	/** How long it has been readable so far, in ms, and for which report of it. */
	let seen = 0;
	let counted = 0;

	$effect(() => {
		// Reported again: it starts over.
		if (notification.count !== counted) {
			counted = notification.count;
			seen = 0;
		}
		if (paused || notification.duration === 0) return;
		const started = performance.now();
		const timer = setTimeout(() => onDismiss(), Math.max(0, timeOnScreen(notification, waiting) - seen));
		return () => {
			clearTimeout(timer);
			seen += performance.now() - started;
		};
	});

	// ── Long messages ──
	let text = $state<HTMLParagraphElement>();
	let cut = $state(false);
	let copied = $state(false);

	$effect(() => {
		void notification.message;
		if (text && !expanded) cut = text.scrollHeight > text.clientHeight + 1;
	});

	async function copy() {
		copied = await copyText([notification.title, notification.message].filter(Boolean).join('\n'));
	}

	// ── Throwing it away ──
	let start: { x: number; y: number; id: number } | null = null;
	let axis = $state<'x' | 'y' | null>(null);
	let offset = $state(0);

	function handlePointerDown(event: PointerEvent) {
		if (event.pointerType === 'mouse') return;
		start = { x: event.clientX, y: event.clientY, id: event.pointerId };
		touched = true;
	}

	function handlePointerMove(event: PointerEvent) {
		if (!start || event.pointerId !== start.id) return;
		const x = event.clientX - start.x;
		const y = event.clientY - start.y;
		if (!axis) {
			if (Math.hypot(x, y) < 8) return;
			axis = Math.abs(x) > Math.abs(y) || expanded ? 'x' : 'y';
			(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		}
		if (axis === 'x') offset = x;
		// Up is where it came from; downwards it only gives a little.
		else offset = y < 0 ? y : y / 6;
	}

	function handlePointerEnd(event: PointerEvent) {
		if (!start || event.pointerId !== start.id) return;
		const far = axis === 'y' ? offset < -rem(1.75) : Math.abs(offset) > rem(4.5);
		if (axis && far && event.type === 'pointerup') {
			onDismiss(axis === 'y' ? 'up' : offset > 0 ? 'right' : 'left');
		} else {
			offset = 0;
		}
		start = null;
		axis = null;
		touched = false;
	}

	const linkButton =
		'p-0 bg-transparent border-none text-xs font-semibold text-violet-600 dark:text-violet-400 cursor-pointer hover:underline';
</script>

<svelte:document onvisibilitychange={() => (hidden = document.hidden)} />

<div
	class="flex items-start gap-3 min-w-0 pointer-events-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg shadow-slate-900/10 dark:shadow-black/40
		{notification.message ? 'w-full py-3 pl-3.5 pr-2' : 'py-2 pl-3 pr-1.5 items-center!'}
		{expanded ? 'touch-pan-y' : 'touch-none'} {axis ? '' : 'transition-transform duration-200 motion-reduce:transition-none'}"
	style:transform={offset ? (axis === 'y' ? `translateY(${offset}px)` : `translateX(${offset}px)`) : undefined}
	role={notification.type === 'error' ? 'alert' : undefined}
	onpointerenter={(event) => (hovered = event.pointerType === 'mouse')}
	onpointerleave={() => (hovered = false)}
	onfocusin={() => (focused = true)}
	onfocusout={() => (focused = false)}
	onpointerdown={handlePointerDown}
	onpointermove={handlePointerMove}
	onpointerup={handlePointerEnd}
	onpointercancel={handlePointerEnd}
>
	<Icon name={look.icon} class="w-5 h-5 shrink-0 {look.color}" />

	<div class="flex-1 min-w-0">
		<p class="m-0 text-sm font-semibold text-slate-900 dark:text-slate-100 wrap-anywhere">
			{notification.title}
			{#if notification.count > 1}
				<span class="ml-1 px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 tabular-nums">×{notification.count}</span>
			{/if}
		</p>

		{#if notification.message}
			<p
				bind:this={text}
				class="m-0 mt-0.5 text-sm text-slate-600 dark:text-slate-400 whitespace-pre-line wrap-anywhere {expanded ? 'max-h-60 overflow-y-auto overscroll-contain' : 'line-clamp-3'}"
			>{notification.message}</p>
		{/if}

		{#if cut || notification.actions?.length}
			<div class="flex flex-wrap items-center gap-x-4 gap-y-2 mt-2">
				{#each notification.actions ?? [] as action (action.label)}
					<button
						type="button"
						class="h-7 pointer-coarse:h-9 px-3 bg-violet-500/10 border-none rounded-md text-xs font-semibold text-violet-700 dark:text-violet-300 cursor-pointer transition-colors hover:bg-violet-500/20"
						onclick={() => {
							onDismiss();
							action.action();
						}}
					>
						{action.label}
					</button>
				{/each}
				{#if cut}
					<button type="button" class="{linkButton} pointer-coarse:py-2" onclick={() => (expanded = !expanded)} aria-expanded={expanded}>
						{expanded ? 'Show less' : 'Show more'}
					</button>
					<button type="button" class="{linkButton} pointer-coarse:py-2" onclick={copy}>{copied ? 'Copied' : 'Copy'}</button>
				{/if}
			</div>
		{/if}
	</div>

	<button
		type="button"
		class="flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 -my-1 shrink-0 bg-transparent border-none rounded-lg text-slate-400 cursor-pointer transition-colors hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200"
		onclick={() => onDismiss()}
		title="Dismiss"
		aria-label="Dismiss"
	>
		<Icon name="lucide:x" class="w-4 h-4" />
	</button>
</div>
