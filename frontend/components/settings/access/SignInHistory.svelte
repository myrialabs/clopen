<script lang="ts">
	import { onMount } from 'svelte';
	import ws from '$frontend/utils/ws';
	import { parseUserAgent } from '$shared/utils/user-agent';
	import { debug } from '$shared/utils/logger';
	import Icon from '../../common/display/Icon.svelte';

	interface Entry {
		id: string;
		at: string;
		what: string;
		failed: boolean;
		ipAddress: string | null;
		userAgent: string | null;
	}

	let entries = $state<Entry[]>([]);
	let loaded = $state(false);
	let open = $state(false);

	async function load() {
		try {
			entries = await ws.http('auth:sign-in-history', {});
			loaded = true;
		} catch (err) {
			debug.error('settings', 'Could not load the sign-in history:', err);
		}
	}

	function formatDate(iso: string): string {
		return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	}

	onMount(() => {
		return ws.on('auth:sign-in-alert', () => { if (open) void load(); });
	});
</script>

<div class="py-1">
	<button
		type="button"
		aria-expanded={open}
		class="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
		onclick={() => { open = !open; if (open) void load(); }}
	>
		<Icon name={open ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5" />
		Recent sign-ins
	</button>

	{#if open && loaded && entries.length === 0}
		<p class="mt-3 text-xs text-slate-500 dark:text-slate-400">No sign-ins yet.</p>
	{:else if open}
		<div class="mt-2 px-3 max-h-72 overflow-y-auto overscroll-contain border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800">
			{#each entries as entry (entry.id)}
				<div class="flex items-start gap-3 py-2">
					<Icon
						name={entry.failed ? 'lucide:triangle-alert' : 'lucide:log-in'}
						class="w-4 h-4 mt-0.5 shrink-0 {entry.failed ? 'text-red-500' : 'text-slate-400'}"
					/>
					<div class="flex-1 min-w-0">
						<div class="text-xs font-medium {entry.failed ? 'text-red-600 dark:text-red-400' : 'text-slate-800 dark:text-slate-200'}">{entry.what}</div>
						<div class="text-2xs text-slate-500 dark:text-slate-400 break-words">
							{formatDate(entry.at)}
							{#if entry.userAgent}· {parseUserAgent(entry.userAgent).label}{/if}
							{#if entry.ipAddress}· <span class="font-mono">{entry.ipAddress}</span>{/if}
						</div>
					</div>
				</div>
			{/each}
		</div>
	{/if}
</div>
