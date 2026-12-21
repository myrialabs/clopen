<!--
  A connection with no database chosen yet: the server, and the databases on
  it. Each one opens from here, because choosing one is the next step.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import DriverIcon from '../shared/DriverIcon.svelte';
	import { DRIVER_LABELS } from '../shared/driver-labels';
	import OverviewLayout from './OverviewLayout.svelte';
	import { formatBytes, formatCount, formatLatency, shortVersion, useOverview } from './overview-data.svelte';
	import type { DbClientConnection, DbClientDatabaseSummary } from '$shared/types/db-client';

	interface Props {
		connection: DbClientConnection;
		onOpenDatabase: (name: string) => void;
	}

	const { connection, onOpenDatabase }: Props = $props();

	const overview = useOverview(() => ({ connectionId: connection.id }));

	const databases = $derived(overview.data?.databases ?? []);
	const own = $derived(databases.filter((d) => !d.system));
	const system = $derived(databases.filter((d) => d.system));

	const address = $derived(connection.host ? `${connection.host}${connection.port ? `:${connection.port}` : ''}` : null);
	const subtitle = $derived(['Connection', DRIVER_LABELS[connection.driver], address].filter(Boolean).join(' · '));

	const cards = $derived([
		{
			label: 'Databases',
			value: overview.data ? formatCount(databases.length) : '—',
			icon: 'lucide:database' as const,
			hint: system.length > 0 ? `${own.length} yours, ${system.length} system` : undefined
		},
		{
			label: 'Total size',
			value: formatBytes(overview.data?.sizeBytes),
			icon: 'lucide:hard-drive' as const,
			hint: system.length > 0 ? 'without system databases' : undefined
		},
		{ label: 'Server version', value: shortVersion(overview.data?.serverVersion), icon: 'lucide:server' as const },
		{ label: 'Latency', value: formatLatency(overview.data?.latencyMs), icon: 'lucide:gauge' as const }
	]);

	function describe(database: DbClientDatabaseSummary): string {
		const parts: string[] = [];
		if (database.tableCount !== null) parts.push(`${formatCount(database.tableCount)} table${database.tableCount === 1 ? '' : 's'}`);
		if (database.sizeBytes !== null) parts.push(formatBytes(database.sizeBytes));
		return parts.join(' · ');
	}
</script>

{#snippet list(title: string, items: DbClientDatabaseSummary[])}
	<section>
		<h4 class="mb-2 text-xs font-semibold text-slate-500 dark:text-slate-400">{title}</h4>
		<ul class="bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden divide-y divide-slate-200 dark:divide-slate-800">
			{#each items as database (database.name)}
				<li>
					<button
						type="button"
						class="flex items-center gap-2.5 w-full px-4 py-2.5 pointer-coarse:py-3 text-left text-sm hover:bg-violet-500/10 transition-colors cursor-pointer"
						onclick={() => onOpenDatabase(database.name)}
					>
						<Icon name="lucide:database" class="w-4 h-4 text-slate-400 shrink-0" />
						<span class="flex-1 min-w-0 truncate font-medium text-slate-800 dark:text-slate-200">{database.name}</span>
						<span class="text-xs text-slate-500 dark:text-slate-400 tabular-nums shrink-0">{describe(database)}</span>
						<Icon name="lucide:chevron-right" class="w-4 h-4 text-slate-400 shrink-0" />
					</button>
				</li>
			{/each}
		</ul>
	</section>
{/snippet}

<OverviewLayout title={connection.name} {subtitle} {cards} loading={overview.loading} error={overview.error} onRefresh={overview.refresh}>
	{#snippet icon()}
		<DriverIcon driver={connection.driver} class="w-5 h-5 shrink-0" />
	{/snippet}
	{#if own.length > 0}
		{@render list('Open a database', own)}
	{:else if overview.data}
		<p class="py-6 text-center text-sm text-slate-500 dark:text-slate-400">This server has no databases of yours yet.</p>
	{/if}
	{#if system.length > 0}
		{@render list('System databases', system)}
	{/if}
</OverviewLayout>
