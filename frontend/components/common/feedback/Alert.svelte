<script lang="ts">
	import OverlaySurface from '../overlay/OverlaySurface.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import Icon from '../display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		isOpen: boolean;
		title?: string;
		message: string;
		type?: 'info' | 'success' | 'warning' | 'error';
		onClose: () => void;
		closable?: boolean;
	}

	let {
		isOpen = $bindable(),
		title = 'Alert',
		message,
		type = 'info',
		onClose,
		closable = true
	}: Props = $props();

	function getIcon(type: string): IconName {
		switch (type) {
			case 'success':
				return 'lucide:circle-check';
			case 'error':
				return 'lucide:circle-x';
			case 'warning':
				return 'lucide:triangle-alert';
			case 'info':
			default:
				return 'lucide:info';
		}
	}

	function getColorClasses(type: string) {
		switch (type) {
			case 'success':
				return {
					bg: 'bg-green-50 dark:bg-green-900/20',
					border: 'border-green-200 dark:border-green-800',
					icon: 'text-green-600 dark:text-green-400',
					text: 'text-green-900 dark:text-green-100'
				};
			case 'error':
				return {
					bg: 'bg-red-50 dark:bg-red-900/20',
					border: 'border-red-200 dark:border-red-800',
					icon: 'text-red-600 dark:text-red-400',
					text: 'text-red-900 dark:text-red-100'
				};
			case 'warning':
				return {
					bg: 'bg-amber-50 dark:bg-amber-900/20',
					border: 'border-amber-200 dark:border-amber-800',
					icon: 'text-amber-600 dark:text-amber-400',
					text: 'text-amber-900 dark:text-amber-100'
				};
			case 'info':
			default:
				return {
					bg: 'bg-violet-50 dark:bg-violet-900/20',
					border: 'border-violet-200 dark:border-violet-800',
					icon: 'text-violet-600 dark:text-violet-400',
					text: 'text-violet-900 dark:text-violet-100'
				};
		}
	}

	const colors = $derived(getColorClasses(type));

	const uid = $props.id();
	const isSheet = $derived(viewport.isPhone);

	let okButton = $state<HTMLButtonElement>();

	function handleKeydown(event: KeyboardEvent) {
		if (event.repeat || (event.key !== 'Enter' && !(event.key === 'Escape' && closable))) return;
		event.preventDefault();
		onClose();
	}

</script>

{#if isOpen}
	<!-- On Dialog's level: it reports on what a modal or a dialog just did. -->
	<OverlaySurface
		mode={isSheet ? 'sheet' : 'dialog'}
		level="dialog"
		role="alertdialog"
		{onClose}
		{closable}
		onKeydown={handleKeydown}
		onPanelKeydown={(event) => {
			event.stopPropagation();
			handleKeydown(event);
		}}
		initialFocus={() => okButton}
		labelledby="alert-title-{uid}"
		describedby="alert-message-{uid}"
		dialogClass="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl max-w-md w-full shadow-xl max-h-full overflow-y-auto wrap-anywhere"
	>
		<div class="space-y-4 {isSheet ? 'px-4 pt-1 pb-4 overflow-y-auto overscroll-contain' : 'p-6'}">
			<div class="flex items-start space-x-4">
				<div class="{colors.bg} {colors.border} rounded-xl p-3 border">
					<Icon name={getIcon(type)} class="w-6 h-6 {colors.icon}" />
				</div>
				
				<div class="flex-1 space-y-2">
					<h3 id="alert-title-{uid}" class="text-lg font-semibold {colors.text}">
						{title}
					</h3>
					<p id="alert-message-{uid}" class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
						{message}
					</p>
				</div>
			</div>
			
			<div class="flex justify-end pt-2">
				<button
					bind:this={okButton}
					onclick={onClose}
					class="{isSheet ? 'flex-1 min-h-11' : 'px-6'} py-2.5 bg-violet-600 dark:bg-violet-600 text-white rounded-lg hover:bg-violet-700 dark:hover:bg-violet-700 transition-all duration-200 font-semibold focus:outline-none"
				>
					OK
				</button>
			</div>
		</div>
	</OverlaySurface>
{/if}