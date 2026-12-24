<!-- This project's notes, or the ones shown in every project. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { notesState, setScope } from '$frontend/stores/features/notes.svelte';
	import { attempt } from '$frontend/services/notes/note-actions';
	import type { NoteScope } from '$shared/types/database/schema';
	import type { IconName } from '$shared/types/ui/icons';

	const SCOPES: { id: NoteScope; label: string; icon: IconName; title: string }[] = [
		{ id: 'project', label: 'This project', icon: 'lucide:folder-git-2', title: 'Only in this project' },
		{ id: 'global', label: 'Global', icon: 'lucide:globe', title: 'Shown in every project' }
	];
</script>

<div class="flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-200/70 dark:bg-slate-800/60 w-full" role="group" aria-label="Which notes to show">
	{#each SCOPES as scope (scope.id)}
		<button
			type="button"
			onclick={() => void attempt(() => setScope(scope.id), 'Failed to load notes')}
			title={scope.title}
			aria-pressed={notesState.scope === scope.id}
			class="flex-1 flex items-center justify-center gap-1.5 h-7 px-2.5 text-xs font-medium whitespace-nowrap rounded-md transition-colors {notesState.scope === scope.id
				? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
				: 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}"
		>
			<Icon name={scope.icon} class="w-3.5 h-3.5" />
			{scope.label}
		</button>
	{/each}
</div>
