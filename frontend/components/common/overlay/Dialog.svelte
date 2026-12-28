<script lang="ts">
	import { untrack } from 'svelte';
	import { fade, scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import Icon from '../display/Icon.svelte';
	import { portal } from '$frontend/utils/portal';
	import { openOverlayLayer } from '$frontend/utils/overlay-layers';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
		title?: string;
		type?: 'info' | 'warning' | 'error' | 'success';
		message?: string;
		inputValue?: string;
		inputPlaceholder?: string;
		inputType?: 'text' | 'password';
		confirmText?: string;
		cancelText?: string;
		showCancel?: boolean;
		closable?: boolean;
		confirmDisabled?: boolean;
		onConfirm?: (value?: string) => void;
		/**
		 * Whether confirming also closes the dialog. Default true, which is right
		 * for a decision that is over the moment it is made. Set false when the
		 * confirm starts something the dialog then reports on — the caller closes
		 * it when there is something to close.
		 */
		closeOnConfirm?: boolean;
		extraText?: string;
		onExtra?: () => void;
		/** Tailwind max-width class for the dialog box. Default 'max-w-md'; use a wider class for content-heavy dialogs (lists, changelogs). */
		maxWidth?: string;
		children?: import('svelte').Snippet;
		extraContent?: import('svelte').Snippet;
	}

	let {
		isOpen = $bindable(),
		onClose,
		title = 'Dialog',
		type = 'info',
		message = '',
		inputValue = $bindable(),
		inputPlaceholder = 'Enter value...',
		inputType = 'text',
		confirmText = 'OK',
		cancelText = 'Cancel',
		showCancel = true,
		closable = true,
		confirmDisabled = false,
		onConfirm,
		closeOnConfirm = true,
		extraText,
		onExtra,
		maxWidth = 'max-w-md',
		children,
		extraContent
	}: Props = $props();

	let inputElement = $state<HTMLInputElement>();
	let dialogElement = $state<HTMLDivElement>();
	let panelElement = $state<HTMLDivElement>();
	let cancelButton = $state<HTMLButtonElement>();
	let confirmButton = $state<HTMLButtonElement>();

	/** Something may be lost, so Enter must not go through with it unread. */
	const isRisky = $derived(type === 'error' || type === 'warning');

	function getIcon(type: string): IconName | null {
		switch (type) {
			case 'success':
				return 'lucide:circle-check';
			case 'error':
				return 'lucide:circle-x';
			case 'warning':
				return 'lucide:triangle-alert';
			case 'info':
				return 'lucide:info';
			default:
				return null;
		}
	}

	function getColorClasses(type: string) {
		switch (type) {
			case 'success':
				return {
					bg: 'bg-green-50 dark:bg-green-900/20',
					border: 'border-green-200 dark:border-green-700/50',
					icon: 'text-green-600 dark:text-green-400',
					text: 'text-green-900 dark:text-green-100',
					button: 'bg-green-600 dark:bg-green-600 hover:bg-green-700 dark:hover:bg-green-700 text-white',
					input: 'focus:border-green-400 dark:focus:border-green-500'
				};
			case 'error':
				return {
					bg: 'bg-red-50 dark:bg-red-900/20',
					border: 'border-red-200 dark:border-red-700/50',
					icon: 'text-red-600 dark:text-red-400',
					text: 'text-red-900 dark:text-red-100',
					button: 'bg-red-600 dark:bg-red-600 hover:bg-red-700 dark:hover:bg-red-700 text-white',
					input: 'focus:border-red-400 dark:focus:border-red-500'
				};
			case 'warning':
				return {
					bg: 'bg-amber-50 dark:bg-amber-900/20',
					border: 'border-amber-200 dark:border-amber-700/50',
					icon: 'text-amber-600 dark:text-amber-400',
					text: 'text-amber-900 dark:text-amber-100',
					button: 'bg-amber-600 dark:bg-amber-600 hover:bg-amber-700 dark:hover:bg-amber-700 text-white',
					input: 'focus:border-amber-400 dark:focus:border-amber-500'
				};
			case 'info':
			default:
				return {
					bg: 'bg-violet-50 dark:bg-violet-900/20',
					border: 'border-violet-200 dark:border-violet-700/50',
					icon: 'text-violet-600 dark:text-violet-400',
					text: 'text-slate-900 dark:text-slate-100',
					button: 'bg-violet-600 dark:bg-violet-600 hover:bg-violet-700 dark:hover:bg-violet-700 text-white',
					input: 'focus:border-violet-400 dark:focus:border-violet-500'
				};
		}
	}

	const colors = $derived(getColorClasses(type));
	const icon = $derived(getIcon(type));

	/** Keys nothing inside handled: focus is on the backdrop or nowhere. */
	function handleKeydown(event: KeyboardEvent) {
		if (event.defaultPrevented || event.isComposing) return;
		if (event.key === 'Escape' && closable) {
			event.preventDefault();
			handleCancel();
		} else if (event.key === 'Enter' && !event.repeat && !isRisky && !confirmDisabled && confirmButton) {
			event.preventDefault();
			handleConfirm();
		}
	}

	function handlePanelKeydown(event: KeyboardEvent) {
		// Kept from the window: the workspace behind has shortcuts of its own.
		event.stopPropagation();
		if (event.key === 'Escape') handleKeydown(event);
		// Enter still held from the menu item that opened this dialog would
		// press whichever button just received focus.
		else if (event.key === 'Enter' && event.repeat && event.target instanceof HTMLButtonElement) event.preventDefault();
	}

	function handleInputKeydown(event: KeyboardEvent) {
		if (event.key !== 'Enter' || event.repeat || event.isComposing || confirmDisabled) return;
		event.preventDefault();
		handleConfirm();
	}

	function handleBackdropClick(event: MouseEvent) {
		if (event.target === event.currentTarget && closable) {
			handleCancel();
		}
	}

	function handleConfirm() {
		if (onConfirm) {
			onConfirm(inputValue !== undefined ? inputValue : undefined);
		}
		if (closeOnConfirm) onClose();
	}

	function handleCancel() {
		onClose();
	}

	function handleExtra() {
		if (onExtra) {
			onExtra();
		}
		onClose();
	}

	function initialFocus(): HTMLElement | undefined {
		if (inputElement) {
			inputElement.select();
			return inputElement;
		}
		if (showCancel && cancelButton && (isRisky || confirmDisabled)) return cancelButton;
		return confirmButton ?? panelElement;
	}

	$effect(() => {
		const element = dialogElement;
		if (!isOpen || !element) return;
		return untrack(() => openOverlayLayer(element, { onKeydown: handleKeydown, initialFocus }));
	});
</script>

{#if isOpen}
	<div
		bind:this={dialogElement}
		use:portal
		class="fixed inset-0 z-[10000] bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4"
		role="dialog"
		aria-modal="true"
		aria-labelledby="dialog-title"
		aria-describedby="dialog-message"
		tabindex="-1"
		onclick={handleBackdropClick}
		in:fade={{ duration: 200, easing: cubicOut }}
		out:fade={{ duration: 150, easing: cubicOut }}
	>
		<div
			bind:this={panelElement}
			tabindex="-1"
			class="outline-none bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl {maxWidth} w-full p-6 space-y-4 shadow-xl max-h-[calc(100dvh-2rem)] overflow-y-auto wrap-anywhere"
			role="document"
			onclick={(e) => e.stopPropagation()}
			onkeydown={handlePanelKeydown}
			in:scale={{ duration: 200, easing: cubicOut, start: 0.95 }}
			out:scale={{ duration: 150, easing: cubicOut, start: 0.95 }}
		>
			{#if children}
				{@render children()}
			{:else}
				<div class="flex items-start space-x-4">
					{#if icon}
						<div class="{colors.bg} {colors.border} rounded-xl p-3 border">
							<Icon name={icon} class="w-6 h-6 {colors.icon}" />
						</div>
					{/if}
					
					<div class="flex-1 space-y-1">
						<h3 id="dialog-title" class="text-lg font-semibold {colors.text}">
							{title}
						</h3>
						{#if message}
							<div id="dialog-message" class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed space-y-2">
								<!-- Each line is a paragraph and space-y-2 already separates them, so
								     a blank line (a "\n\n" in the message) would add a second, empty
								     paragraph of gap. Blank lines are dropped instead. -->
								{#each message.split('\n').filter((line) => line.trim() !== '') as line, i (i)}
									<p>{line}</p>
								{/each}
							</div>
						{/if}
						{#if extraContent}
							{@render extraContent()}
						{/if}
						
						{#if inputValue !== undefined}
							{#if inputType === 'password'}
								<input
									bind:this={inputElement}
									bind:value={inputValue}
									type="password"
									autocomplete="off"
									placeholder={inputPlaceholder}
									onkeydown={handleInputKeydown}
									class="w-full px-4 py-2.5 mt-3 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-500/20 {colors.input}"
								/>
							{:else}
								<input
									bind:this={inputElement}
									bind:value={inputValue}
									type="text"
									placeholder={inputPlaceholder}
									onkeydown={handleInputKeydown}
									class="w-full px-4 py-2.5 mt-3 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder-slate-500 dark:placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-500/20 {colors.input}"
								/>
							{/if}
						{/if}
					</div>
				</div>
			{/if}

			{#if !children || onConfirm}
				<div class="flex justify-end gap-3 pt-2">
					{#if showCancel}
						<button
							bind:this={cancelButton}
							onclick={handleCancel}
							class="focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 px-6 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-all duration-200 font-semibold"
						>
							{cancelText}
						</button>
					{/if}
					{#if extraText && onExtra}
						<button
							onclick={handleExtra}
							class="px-6 py-2.5 bg-violet-600 dark:bg-violet-600 hover:bg-violet-700 dark:hover:bg-violet-700 text-white rounded-lg transition-all duration-200 font-semibold"
						>
							{extraText}
						</button>
					{/if}
					<button
						bind:this={confirmButton}
						onclick={handleConfirm}
						disabled={confirmDisabled}
						class="focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-slate-400 dark:focus-visible:ring-offset-slate-900 px-6 py-2.5 {colors.button} rounded-lg transition-all duration-200 font-semibold focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-current"
					>
						{confirmText}
					</button>
				</div>
			{/if}
		</div>
	</div>
{/if}
