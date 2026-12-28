<!--
  Where a file that has never been saved goes: its name and the folder it
  belongs in. The folder starts at the one the explorer is on.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import PathBrowser from '$frontend/components/common/form/PathBrowser.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { fileNameProblem } from '$frontend/utils/editor-tabs';

	interface Props {
		isOpen: boolean;
		/** The name to start from. */
		suggestedName: string;
		initialFolder: string;
		onConfirm: (folder: string, name: string) => void;
		onClose: () => void;
	}

	const { isOpen, suggestedName, initialFolder, onConfirm, onClose }: Props = $props();

	let name = $state('');
	let folder = $state('');
	let browsing = $state(false);
	let nameInput = $state<HTMLInputElement>();

	const problem = $derived(fileNameProblem(name));

	$effect(() => {
		if (!isOpen) return;
		name = suggestedName;
		folder = initialFolder;
		browsing = false;
		void tick().then(() => {
			nameInput?.focus();
			nameInput?.select();
		});
	});

	function confirm() {
		if (problem || !folder) return;
		onConfirm(folder, name.trim());
	}
</script>

<Modal {isOpen} {onClose} title="Save File" size="sm">
	<div class="space-y-4 text-sm">
		<label class="block space-y-1.5">
			<span class="block text-xs font-medium text-slate-600 dark:text-slate-400">Name</span>
			<input
				bind:this={nameInput}
				bind:value={name}
				type="text"
				autocomplete="off"
				spellcheck="false"
				placeholder="notes.md"
				class="w-full px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 outline-none focus:border-violet-500/50"
				onkeydown={(event) => {
					if (event.key === 'Enter' && !event.isComposing) {
						event.preventDefault();
						confirm();
					}
				}}
			/>
			{#if name && problem}
				<span class="block text-xs text-red-600 dark:text-red-400">{problem}</span>
			{/if}
		</label>

		<div class="space-y-1.5">
			<span class="block text-xs font-medium text-slate-600 dark:text-slate-400">Folder</span>
			<button
				type="button"
				class="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-left text-slate-800 dark:text-slate-200 hover:border-violet-500/40 transition-colors"
				title={folder}
				onclick={() => (browsing = true)}
			>
				<Icon name="lucide:folder" class="w-4 h-4 shrink-0 text-slate-400" />
				<span class="min-w-0 flex-1 truncate">{folder}</span>
				<span class="shrink-0 text-xs font-medium text-violet-600 dark:text-violet-400">Change</span>
			</button>
		</div>
	</div>

	{#snippet footer()}
		<button
			type="button"
			class="px-3 py-1.5 rounded-md text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
			onclick={onClose}
		>
			Cancel
		</button>
		<button
			type="button"
			class="px-3 py-1.5 rounded-md text-sm font-medium bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
			disabled={!!problem || !folder}
			onclick={confirm}
		>
			Save
		</button>
	{/snippet}
</Modal>

{#if browsing}
	<PathBrowser
		bind:isOpen={browsing}
		mode="directory"
		title="Save in Folder"
		confirmText="Choose Folder"
		initialPath={folder}
		onSelect={(path) => {
			folder = path;
			browsing = false;
		}}
		onClose={() => (browsing = false)}
	/>
{/if}
