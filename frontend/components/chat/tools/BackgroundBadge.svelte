<script lang="ts">
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionBackgroundTasks } from '$frontend/stores/core/presence.svelte';
	import { openBackgroundTasks } from '$frontend/stores/ui/background-tasks.svelte';

	/**
	 * Marks a tool call that runs in the background: started there, moved there
	 * while it ran (the engine's task names the call), or that left a process
	 * running (Clopen found it). While that work is listed it says how it is
	 * doing and opens it in the background list; afterwards it only says the
	 * call ran in the background.
	 */
	interface Props {
		toolUseId: string;
		/** The call asked for the background itself (`run_in_background`). */
		requested?: boolean;
	}

	const { toolUseId, requested = false }: Props = $props();

	const task = $derived.by(() => {
		const chatSessionId = sessionState.currentSession?.id;
		if (!chatSessionId || !toolUseId) return null;
		return getSessionBackgroundTasks(chatSessionId, projectState.currentProject?.id)
			// A call the turn still waits on is not background work.
			.find((t) => t.toolUseId === toolUseId && t.origin !== 'foreground') ?? null;
	});

	const STATUS: Record<string, { text: string; dot: string }> = {
		running: { text: 'running', dot: 'bg-emerald-500 animate-pulse' },
		completed: { text: 'finished', dot: 'bg-slate-400' },
		failed: { text: 'failed', dot: 'bg-red-500' },
		stopped: { text: 'stopped', dot: 'bg-slate-400' }
	};
	const status = $derived(task ? STATUS[task.status] : null);

	function open(event: MouseEvent) {
		// The badge sits inside a row that toggles its details on click.
		event.stopPropagation();
		if (task) openBackgroundTasks(event.currentTarget as HTMLElement, task.id);
	}
</script>

{#if task && status}
	<button
		type="button"
		class="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[10px] font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
		onclick={open}
		title="Show background tasks"
	>
		<span class="w-1.5 h-1.5 rounded-full {status.dot}"></span>
		Background · {status.text}
	</button>
{:else if requested}
	<span class="inline-flex items-center px-1.5 py-[1px] rounded-full border border-slate-200 dark:border-slate-700 text-[10px] font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
		Background
	</span>
{/if}
