<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '../../common/display/Icon.svelte';
	import ws from '$frontend/utils/ws';
	import { debug } from '$shared/utils/logger';
	import type { IconName } from '$shared/types/ui/icons';

	type Status = 'ok' | 'warn' | 'fail' | 'info';
	interface Check {
		id: string;
		status: Status;
		title: string;
		detail: string;
		fix?: string;
	}

	// Network checks reach the public address and wait for it, so this is
	// longer than a plain request — and run on demand, not on a timer.
	const TIMEOUT_MS = 30000;

	let checks = $state<Check[] | null>(null);
	let running = $state(false);
	let error = $state<string | null>(null);

	const STYLE: Record<Status, { icon: IconName; color: string }> = {
		ok: { icon: 'lucide:circle-check', color: 'text-emerald-500' },
		warn: { icon: 'lucide:triangle-alert', color: 'text-amber-500' },
		fail: { icon: 'lucide:circle-x', color: 'text-red-500' },
		info: { icon: 'lucide:info', color: 'text-slate-400' }
	};
	const ORDER: Record<Status, number> = { fail: 0, warn: 1, info: 2, ok: 3 };

	// What needs doing first; the checks that passed after.
	const sorted = $derived(checks ? [...checks].sort((a, b) => ORDER[a.status] - ORDER[b.status]) : []);
	const problems = $derived(checks ? checks.filter((c) => c.status === 'fail' || c.status === 'warn').length : 0);

	/** `code` in a check's text is a command or a place in the UI. */
	function parts(text: string): { code: boolean; text: string }[] {
		return text.split('`').map((part, i) => ({ code: i % 2 === 1, text: part })).filter((part) => part.text);
	}

	async function run() {
		if (running) return;
		running = true;
		error = null;
		try {
			const result = await ws.http('system:doctor', { origin: window.location.origin }, TIMEOUT_MS);
			checks = result.checks;
		} catch (err) {
			debug.error('settings', 'Health check failed:', err);
			error = err instanceof Error ? err.message : 'The check did not finish';
		} finally {
			running = false;
		}
	}

	onMount(run);
</script>

<div class="flex items-center justify-between gap-3 mb-1.5">
	<h3 class="text-base font-bold text-slate-900 dark:text-slate-100">Health</h3>
	<button
		type="button"
		onclick={run}
		disabled={running}
		class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-600 dark:text-violet-400 hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-default"
	>
		<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5 {running ? 'animate-spin' : ''}" />
		Check again
	</button>
</div>
<p class="text-sm text-slate-600 dark:text-slate-500 mb-5">
	{#if checks && !running}
		{problems === 0 ? 'Nothing to fix.' : `${problems} to look at.`}
	{:else}
		Is this setup ready to use from anywhere? Same as <code class="font-mono font-semibold text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1.5 py-0.5 rounded">clopen doctor</code>.
	{/if}
</p>

{#if error && !checks}
	<div class="flex items-center gap-2 px-4 py-3 bg-red-500/10 border border-red-500/20 rounded-xl">
		<Icon name="lucide:circle-alert" class="w-4 h-4 text-red-500 shrink-0" />
		<span class="text-xs text-red-600 dark:text-red-400">{error}</span>
	</div>
{:else if !checks}
	<div class="flex flex-col gap-2 animate-pulse">
		{#each Array(6) as _, i (i)}
			<div class="h-14 bg-slate-100/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-800 rounded-xl"></div>
		{/each}
	</div>
{:else}
	<div class="flex flex-col gap-2 {running ? 'opacity-60' : ''}">
		{#each sorted as check (check.id)}
			<div class="flex items-start gap-3 px-4 py-3 bg-slate-100/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-800 rounded-xl">
				<Icon name={STYLE[check.status].icon} class="w-4 h-4 mt-0.5 shrink-0 {STYLE[check.status].color}" />
				<div class="min-w-0 flex-1">
					<div class="text-sm font-semibold text-slate-900 dark:text-slate-100 break-words">{check.title}</div>
					{#if check.detail}
						<div class="text-xs text-slate-600 dark:text-slate-500 break-words">
							{#each parts(check.detail) as part, i (i)}{#if part.code}<code class="font-mono">{part.text}</code>{:else}{part.text}{/if}{/each}
						</div>
					{/if}
					{#if check.fix && check.status !== 'ok'}
						<div class="mt-1.5 text-xs text-slate-700 dark:text-slate-300 break-words">
							{#each parts(check.fix) as part, i (i)}{#if part.code}<code class="font-mono text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1 py-px rounded select-all">{part.text}</code>{:else}{part.text}{/if}{/each}
						</div>
					{/if}
				</div>
			</div>
		{/each}
	</div>
{/if}
