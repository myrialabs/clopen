<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import MenuSurface from '$frontend/components/common/overlay/MenuSurface.svelte';
	import { clickOutside } from '$frontend/utils/click-outside';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionBackgroundTasks } from '$frontend/stores/core/presence.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		isLoading: boolean;
		isCancelling: boolean;
		hasActiveProject: boolean;
		isProcessingFiles: boolean;
		/** What the submit button does right now. */
		submitMode: 'send' | 'queue' | 'edit';
		/** Whether there is anything to submit. */
		hasContent: boolean;
		/** Why submitting is not possible right now (null = it is). */
		submitBlockedReason: string | null;
		onSubmit: () => void;
		onCancel: () => void;
		onAttachFile: () => void;
		onAttachFolder: () => void;
		/** Open the `@` picker, as typing "@" does. */
		onMention: () => void;
	}

	const {
		isLoading,
		isCancelling,
		hasActiveProject,
		isProcessingFiles,
		submitMode,
		hasContent,
		submitBlockedReason,
		onSubmit,
		onCancel,
		onAttachFile,
		onAttachFolder,
		onMention
	}: Props = $props();

	const attachDisabled = $derived(
		isProcessingFiles || !hasActiveProject
	);

	const attachTitle = 'Attach files or a folder';

	// Stop ends the engine's run, and with it whatever the engine runs in the
	// background — say so, so a dev server going down is no surprise. Processes
	// the AI detached are not the engine's and keep running.
	const runningInBackground = $derived(
		sessionState.currentSession?.id
			? getSessionBackgroundTasks(sessionState.currentSession.id, projectState.currentProject?.id)
				.filter((task) => task.status === 'running' && (task.origin ?? 'engine') === 'engine').length
			: 0
	);
	const stopTitle = $derived(
		runningInBackground === 0
			? 'Stop'
			: `Stop the AI and ${runningInBackground === 1 ? '1 background task' : `${runningInBackground} background tasks`}`
	);

	let attachMenuOpen = $state(false);
	const menuRowClass =
		'flex items-center gap-2 w-full px-3 py-1.5 text-xs text-left transition-colors text-slate-700 dark:text-slate-200 hover:bg-violet-500/10';

	/** Phones have no folder picker: there the button picks files at once. */
	function handleAttachClick() {
		if (window.matchMedia('(pointer: coarse)').matches) {
			onAttachFile();
			return;
		}
		attachMenuOpen = !attachMenuOpen;
	}

	function pick(action: () => void) {
		attachMenuOpen = false;
		action();
	}

	const submitLabel = $derived(
		submitMode === 'queue' ? 'Queue message' : submitMode === 'edit' ? 'Send edited message' : 'Send message'
	);
	const submitIcon = $derived<IconName>(submitMode === 'queue' ? 'lucide:list-plus' : 'lucide:send-horizontal');

	// While a response runs, the submit button only appears once there is
	// something to queue — Stop stays the obvious action.
	const showSubmit = $derived(!isCancelling && (!isLoading || hasContent));
	const submitDisabled = $derived(!hasContent || !!submitBlockedReason);
</script>

<!--
	Every control in the toolbar is the same height as the pickers beside it
	(32px; 40px on touch), with one gap between them: the two icon buttons are
	square, the solid send button a little wider.
-->
<div class="flex shrink-0 items-center gap-2">
	<div class="flex shrink-0 items-center gap-1">
		<!-- Mention button: the same picker as typing "@" -->
		<button
			type="button"
			onmousedown={(event) => event.preventDefault()}
			onclick={onMention}
			disabled={!hasActiveProject}
			class="inline-flex w-8 h-8 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg items-center justify-center transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
			title="Mention files, terminals, git, preview, chats… (@)"
			aria-label="Mention"
		>
			<Icon name="lucide:at-sign" class="text-slate-600 dark:text-slate-400 w-4.5 h-4.5" />
		</button>

		<!-- Attach: files or a folder. A browser picker takes one or the other, so
		     the button offers both; phones have no folder picker and go straight
		     to files. Drop and paste take both at once. -->
		<div class="relative shrink-0" use:clickOutside={() => (attachMenuOpen = false)}>
			<button
				type="button"
				onclick={handleAttachClick}
				disabled={attachDisabled}
				class="inline-flex w-8 h-8 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg items-center justify-center transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
				title={attachTitle}
				aria-label={attachTitle}
				aria-haspopup="menu"
				aria-expanded={attachMenuOpen}
			>
				<Icon name="lucide:paperclip" class="text-slate-600 dark:text-slate-400 w-4.5 h-4.5" />
			</button>
			{#if attachMenuOpen}
				<MenuSurface prefer="start" width="w-40" class="py-0.5" label="Attach" onClose={() => (attachMenuOpen = false)}>
					<button type="button" class={menuRowClass} onclick={() => pick(onAttachFile)}>
						<Icon name="lucide:file-plus" class="w-3.5 h-3.5 shrink-0" />
						<span class="min-w-0 flex-1 truncate">Files</span>
					</button>
					<button type="button" class={menuRowClass} onclick={() => pick(onAttachFolder)}>
						<Icon name="lucide:folder-plus" class="w-3.5 h-3.5 shrink-0" />
						<span class="min-w-0 flex-1 truncate">Folder</span>
					</button>
				</MenuSurface>
			{/if}
		</div>
	</div>

	{#if showSubmit}
		<button
			type="button"
			onclick={onSubmit}
			disabled={submitDisabled}
			class="inline-flex shrink-0 w-10 h-8 pointer-coarse:h-10 rounded-lg items-center justify-center transition-colors disabled:cursor-not-allowed
				{submitMode === 'queue'
				? 'bg-slate-700 hover:bg-slate-800 dark:bg-slate-600 dark:hover:bg-slate-500 disabled:bg-slate-300 dark:disabled:bg-slate-700'
				: 'bg-violet-600 hover:bg-violet-700 disabled:bg-slate-300 dark:disabled:bg-slate-700'}"
			title={submitBlockedReason ?? submitLabel}
			aria-label={submitLabel}
		>
			<Icon name={submitIcon} class="text-white w-4.5 h-4.5" />
		</button>
	{/if}

	{#if isLoading}
		<button
			type="button"
			onclick={onCancel}
			class="inline-flex shrink-0 w-10 h-8 pointer-coarse:h-10 bg-red-500 hover:bg-red-600 rounded-lg items-center justify-center transition-colors"
			title={stopTitle}
			aria-label={runningInBackground === 0 ? 'Stop response' : stopTitle}
		>
			<Icon name="lucide:circle-stop" class="text-white w-4.5 h-4.5" />
		</button>
	{:else if isCancelling}
		<button
			type="button"
			disabled
			class="inline-flex shrink-0 w-10 h-8 pointer-coarse:h-10 bg-red-500 opacity-70 rounded-lg items-center justify-center cursor-not-allowed"
			title="Stopping..."
			aria-label="Stopping..."
		>
			<Icon name="lucide:loader-circle" class="text-white w-4.5 h-4.5 animate-spin" />
		</button>
	{/if}
</div>
