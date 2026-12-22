<script lang="ts">
	/**
	 * "auto" beside a cleanup: whether the schedule runs it, and after how many
	 * days for those that take an age. Saved on every change. Disabled while
	 * Auto clean as a whole is off.
	 */
	import type { CleanupActionId } from '$shared/types/storage';
	import { savePolicy, storageStore } from '$frontend/stores/features/storage.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { ACTION_COPY } from './storage-copy';

	interface Props {
		action: CleanupActionId;
		/** Word beside the checkbox. */
		label?: string;
	}

	const { action, label = 'auto' }: Props = $props();

	const AGE_OPTIONS = [7, 14, 30, 60, 90, 180, 365];

	let saving = $state(false);

	const policy = $derived(storageStore.policy);
	const meta = $derived(storageStore.actions.find(item => item.id === action) ?? null);
	const setting = $derived(policy?.actions[action] ?? { enabled: false });

	async function update(patch: { enabled?: boolean; olderThanDays?: number }): Promise<void> {
		if (!policy) return;
		saving = true;
		try {
			await savePolicy({ ...policy, actions: { ...policy.actions, [action]: { ...setting, ...patch } } });
		} catch (error) {
			addNotification({ type: 'error', title: 'Auto clean', message: error instanceof Error ? error.message : 'Could not save', duration: 5000 });
		} finally {
			saving = false;
		}
	}
</script>

{#if policy && meta?.automatable}
	<span class="inline-flex items-center gap-1 shrink-0 text-2xs text-slate-500 dark:text-slate-400">
		<label class="inline-flex items-center gap-1 cursor-pointer" title="Run on the Auto clean schedule">
			<input
				type="checkbox"
				checked={setting.enabled}
				disabled={saving || !policy.enabled}
				aria-label="Auto clean {ACTION_COPY[action].label}"
				onchange={(event) => update({ enabled: (event.currentTarget as HTMLInputElement).checked })}
				class="w-3.5 h-3.5 accent-violet-600 cursor-pointer disabled:cursor-not-allowed"
			/>
			{label}
		</label>
		{#if meta.usesAge && setting.enabled}
			<select
				value={setting.olderThanDays ?? 90}
				disabled={saving || !policy.enabled}
				aria-label="After how many days"
				onchange={(event) => update({ olderThanDays: Number((event.currentTarget as HTMLSelectElement).value) })}
				class="px-1 py-0.5 text-2xs font-semibold rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer"
			>
				{#each AGE_OPTIONS as option (option)}
					<option value={option}>after {option}d</option>
				{/each}
			</select>
		{/if}
	</span>
{/if}
