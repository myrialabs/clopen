<!-- One database: what is in it, and where it lives. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { DRIVER_LABELS, objectsLabel } from '../shared/driver-labels';
	import OverviewLayout from './OverviewLayout.svelte';
	import { formatBytes, formatCount, formatLatency, useOverview } from './overview-data.svelte';
	import type { DbClientConnection } from '$shared/types/db-client';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		connection: DbClientConnection;
		database?: string;
		/**
		 * Open the environment-variables panel for this connection.
		 *
		 * It belongs HERE rather than on the connection list: the list is for
		 * choosing a database, and "put this one into my project's .env" is
		 * something you decide once you are looking at the database itself.
		 */
		onShowEnv?: () => void;
	}

	const { connection, database, onShowEnv }: Props = $props();

	const overview = useOverview(() => ({ connectionId: connection.id, database }));

	// SQLite's database is a file path (listed below); the connection's name
	// is the readable one.
	const title = $derived(connection.driver === 'sqlite' ? connection.name : (database ?? connection.name));
	const subtitle = $derived(title === connection.name ? `Database · ${DRIVER_LABELS[connection.driver]}` : `Database in ${connection.name}`);

	const cards = $derived.by(() => {
		const list: Array<{ label: string; value: string; icon: IconName }> = [
			{ label: objectsLabel(connection.driver), value: formatCount(overview.data?.tableCount), icon: 'lucide:table' }
		];
		// Redis and MongoDB have no views to count.
		if (connection.driver !== 'redis' && connection.driver !== 'mongodb') {
			list.push({ label: 'Views', value: formatCount(overview.data?.viewCount), icon: 'lucide:eye' });
		}
		list.push(
			{ label: connection.driver === 'redis' ? 'Memory used' : 'Size', value: formatBytes(overview.data?.sizeBytes), icon: 'lucide:hard-drive' },
			{ label: 'Latency', value: formatLatency(overview.data?.latencyMs), icon: 'lucide:gauge' }
		);
		return list;
	});

	const details = $derived.by(() => {
		const rows = [
			{ label: 'Connection', value: connection.name },
			{ label: 'Driver', value: DRIVER_LABELS[connection.driver] }
		];
		if (connection.host) rows.push({ label: 'Host', value: `${connection.host}${connection.port ? `:${connection.port}` : ''}` });
		rows.push({ label: 'Server version', value: overview.data?.serverVersion ?? '—' });
		// Already said above: the title names the database, a card counts the keys.
		return [...rows, ...(overview.data?.extra ?? []).filter((item) => item.label !== 'Database' && item.label !== 'Keys')];
	});
</script>

<OverviewLayout {title} {subtitle} {cards} loading={overview.loading} error={overview.error} onRefresh={overview.refresh}>
	{#snippet icon()}
		<Icon name="lucide:database" class="w-5 h-5 text-violet-500 shrink-0" />
	{/snippet}
	{#snippet actions()}
		{#if onShowEnv}
			<button
				type="button"
				class="flex items-center justify-center gap-1.5 h-7 px-2 pointer-coarse:h-9 pointer-coarse:min-w-9 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-sm shrink-0"
				onclick={onShowEnv}
				title="Environment variables"
				aria-label="Environment variables"
			>
				<Icon name="lucide:braces" class="w-3.5 h-3.5" />
				<span class="hidden sm:inline">Env vars</span>
			</button>
		{/if}
	{/snippet}
	<section>
		<h4 class="mb-2 text-xs font-semibold text-slate-500 dark:text-slate-400">Where it lives</h4>
		<dl class="bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden divide-y divide-slate-200 dark:divide-slate-800 text-sm">
			{#each details as row (row.label)}
				<div class="flex items-center justify-between gap-4 px-4 py-2.5">
					<dt class="text-slate-500 dark:text-slate-400 shrink-0">{row.label}</dt>
					<dd class="font-medium text-slate-800 dark:text-slate-200 truncate text-right">{row.value}</dd>
				</div>
			{/each}
		</dl>
	</section>
</OverviewLayout>
