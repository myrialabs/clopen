<!--
  The sidebar of an open connection: its databases, or the objects of the one
  that is open.

  Every row carries its actions the same three ways the Git panel's rows do —
  a ⋯ button that is always there (a touchscreen has no hover and no right
  click), a right-click, and a long-press where the browser turns that into
  one — and they all open the same shared menu. What the actions ARE is
  decided by the modal, which owns the dialogs they open.
-->
<script lang="ts" module>
	export type CreateKind = 'table' | 'view' | 'function' | 'procedure';
</script>

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import DriverIcon from '../shared/DriverIcon.svelte';
	import { objectsLabel } from '../shared/driver-labels';
	import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
	import { openRowMenu, rowContextMenu, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
	import { debug } from '$shared/utils/logger';
	import type { DbClientSchemaNode } from '$shared/types/db-client';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		connectionId: string;
		/** The actions of one row; `database` is the database the node lives in. */
		actionsFor: (node: DbClientSchemaNode, database?: string) => RowActionEntry[];
		/** Actions on the open database as a whole (empty, rename, drop…). */
		scopeActions: () => RowActionEntry[];
		onBackToConnections: () => void;
		onCreate: (kind: CreateKind, database?: string) => void;
		/** An object was opened — the mobile drawer closes on this. */
		onOpened?: () => void;
	}

	const { connectionId, actionsFor, scopeActions, onBackToConnections, onCreate, onOpened }: Props = $props();

	let loading = $state(false);
	let error = $state<string | null>(null);
	let databases = $state<DbClientSchemaNode[]>([]);
	let search = $state('');

	let createDbOpen = $state(false);
	let createDbName = $state('');
	let createDbError = $state<string | null>(null);
	let createDbSaving = $state(false);

	let collapsed = $state<Record<string, boolean>>({});

	const currentDb = $derived(dbClientStore.openedDatabase[connectionId] ?? null);
	const connection = $derived(dbClientStore.connections.find((c) => c.id === connectionId) ?? null);
	const driver = $derived(connection?.driver);

	const useDatabaseTree = $derived(
		!!connection && !connection.database && (driver === 'mysql' || driver === 'postgres' || driver === 'mongodb' || driver === 'mssql')
	);
	const showingDatabases = $derived(useDatabaseTree && currentDb === null);
	const scopeDb = $derived(useDatabaseTree ? (currentDb ?? undefined) : undefined);

	const objects = $derived<DbClientSchemaNode[]>(dbClientStore.schema[connectionId] ?? []);
	const canCreateDatabase = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'mssql');
	const canCreateTable = $derived(driver !== 'redis');
	const isSqlDriver = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite' || driver === 'mssql');

	const tableLabel = $derived(objectsLabel(driver));

	const needle = $derived(search.trim().toLowerCase());
	const matches = (node: DbClientSchemaNode) => !needle || node.name.toLowerCase().includes(needle);

	interface Folder {
		key: string;
		label: string;
		/** Every node of the kind, before the search. */
		all: DbClientSchemaNode[];
		create: CreateKind | null;
	}

	const folders = $derived<Folder[]>(
		([
			{ key: 'tables', label: tableLabel, all: objects.filter((n) => n.type === 'table' || n.type === 'collection' || n.type === 'key'), create: canCreateTable ? 'table' : null },
			{ key: 'views', label: 'Views', all: objects.filter((n) => n.type === 'view'), create: isSqlDriver ? 'view' : null },
			{ key: 'functions', label: 'Functions', all: objects.filter((n) => n.type === 'function'), create: isSqlDriver && driver !== 'sqlite' ? 'function' : null },
			{ key: 'procedures', label: 'Procedures', all: objects.filter((n) => n.type === 'procedure'), create: isSqlDriver && driver !== 'sqlite' ? 'procedure' : null }
			// The first folder is always shown — it is where "new table" lives —
			// the others only when the database has something of that kind.
		] as Folder[]).filter((folder, index) => index === 0 || folder.all.length > 0)
	);

	const filteredDatabases = $derived(databases.filter(matches));

	$effect(() => {
		void dbClientStore.schemaNonce;
		if (!connection) return;
		if (showingDatabases) void loadDatabases();
		else void loadObjects(scopeDb);
	});

	// A different connection or database starts with an empty search.
	$effect(() => {
		void connectionId;
		void currentDb;
		search = '';
		createDbOpen = false;
	});

	async function loadObjects(database?: string): Promise<void> {
		loading = true;
		error = null;
		try {
			await dbClientStore.refreshSchema(connectionId, { database });
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			debug.error('db-client', 'schema load failed:', e);
		} finally {
			loading = false;
		}
	}

	async function loadDatabases(): Promise<void> {
		loading = true;
		error = null;
		try {
			databases = await dbClientStore.listDatabases(connectionId);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			debug.error('db-client', 'list databases failed:', e);
		} finally {
			loading = false;
		}
	}

	function refresh(): void {
		if (showingDatabases) void loadDatabases();
		else void loadObjects(scopeDb);
	}

	function backToDatabases(): void {
		dbClientStore.setOpenedDatabase(connectionId, null);
		dbClientStore.setActiveObject(connectionId, null);
	}

	function openDatabase(name: string): void {
		dbClientStore.setOpenedDatabase(connectionId, name);
		dbClientStore.setActiveObject(connectionId, null);
	}

	function openObject(node: DbClientSchemaNode): void {
		const isRoutine = node.type === 'function' || node.type === 'procedure';
		dbClientStore.openTable(
			connectionId,
			{ name: node.name, type: node.type, database: scopeDb },
			isRoutine ? 'structure' : 'data',
			{ remember: true }
		);
		onOpened?.();
	}

	function isActiveNode(node: DbClientSchemaNode): boolean {
		const obj = dbClientStore.views[connectionId]?.activeObject;
		return !!obj && obj.name === node.name && (obj.database ?? undefined) === scopeDb;
	}

	function nodeIcon(node: DbClientSchemaNode): IconName {
		switch (node.type) {
			case 'database': return 'lucide:database';
			case 'view': return 'lucide:eye';
			case 'function': return 'lucide:code';
			case 'procedure': return 'lucide:terminal';
			case 'key': return 'lucide:key-round';
			default: return 'lucide:table';
		}
	}

	async function submitCreateDb(): Promise<void> {
		const name = createDbName.trim();
		if (!name) return;
		createDbSaving = true;
		createDbError = null;
		try {
			await dbClientStore.createDatabase(connectionId, name);
			createDbOpen = false;
			createDbName = '';
			await loadDatabases();
		} catch (e) {
			createDbError = e instanceof Error ? e.message : String(e);
		} finally {
			createDbSaving = false;
		}
	}

	function openScopeMenu(event: MouseEvent): void {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(scopeActions(), currentDb ?? connection?.name ?? 'Database', rect.left, rect.bottom + 4);
	}

	const headerButton =
		'relative flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-500 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400 transition-colors disabled:opacity-50 shrink-0';
</script>

{#snippet nodeRow(node: DbClientSchemaNode, onOpen: () => void, active: boolean)}
	{@const actions = actionsFor(node, scopeDb)}
	<div
		class="flex items-center gap-1 pr-1 rounded-md transition-colors {active
			? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
			: 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
		role="presentation"
		oncontextmenu={(e) => rowContextMenu(e, actions, node.name)}
	>
		<button
			type="button"
			class="flex-1 min-w-0 flex items-center gap-2 pl-2.5 py-1.5 pointer-coarse:py-2.5 text-left text-sm bg-transparent border-none cursor-pointer"
			onclick={onOpen}
			title={node.name}
		>
			<Icon name={nodeIcon(node)} class="w-4 h-4 shrink-0 {active ? 'text-violet-500' : 'text-slate-400'}" />
			<span class="truncate">{node.name}</span>
		</button>
		<RowActions {actions} title={node.name} />
	</div>
{/snippet}

<div class="flex flex-col h-full min-h-0">
	<!-- Where this is, and the way back up — one level per step, in words. -->
	<div class="shrink-0 border-b border-slate-200 dark:border-slate-800">
		<button
			type="button"
			class="flex items-center gap-1 w-full px-3 pt-2 pb-0.5 text-xs text-slate-500 hover:text-violet-600 dark:hover:text-violet-400 bg-transparent border-none cursor-pointer text-left"
			onclick={() => (useDatabaseTree && currentDb !== null ? backToDatabases() : onBackToConnections())}
		>
			<Icon name="lucide:chevron-left" class="w-3.5 h-3.5" />
			{useDatabaseTree && currentDb !== null ? 'All databases' : 'All connections'}
		</button>
		<div class="flex items-center gap-2 pl-3 pr-2 pb-2 pt-1">
			{#if connection}
				<DriverIcon driver={connection.driver} class="w-4 h-4 shrink-0" />
				<div class="min-w-0 flex-1 leading-tight">
					<div class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate" title={connection.name}>
						{useDatabaseTree && currentDb !== null ? currentDb : connection.name}
					</div>
					{#if useDatabaseTree && currentDb !== null}
						<div class="text-2xs text-slate-500 truncate">{connection.name}</div>
					{/if}
				</div>
			{/if}
			{#if showingDatabases && canCreateDatabase}
				<button
					type="button"
					class={headerButton}
					onclick={() => {
						createDbName = '';
						createDbError = null;
						createDbOpen = true;
					}}
					aria-label="New database"
					title="New database"
				>
					<Icon name="lucide:plus" class="w-4 h-4" />
				</button>
			{/if}
			<button type="button" class={headerButton} onclick={refresh} disabled={loading} aria-label="Refresh" title="Refresh">
				<Icon name={loading ? 'lucide:loader' : 'lucide:refresh-cw'} class="w-3.5 h-3.5 {loading ? 'animate-spin' : ''}" />
			</button>
			{#if !showingDatabases && scopeActions().length > 0}
				<button
					type="button"
					class={headerButton}
					onclick={openScopeMenu}
					aria-label="Database actions"
					title="Database actions"
					aria-haspopup="menu"
				>
					<Icon name="lucide:ellipsis" class="w-4 h-4" />
				</button>
			{/if}
		</div>
	</div>

	{#if createDbOpen}
		<form
			class="px-3 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 shrink-0"
			onsubmit={(e) => {
				e.preventDefault();
				void submitCreateDb();
			}}
		>
			<label for="db-client-new-db" class="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1.5">New database</label>
			<div class="flex items-center gap-1.5">
				<!-- svelte-ignore a11y_autofocus -->
				<input
					id="db-client-new-db"
					type="text"
					bind:value={createDbName}
					placeholder="database_name"
					autofocus
					class="flex-1 min-w-0 px-2 py-1.5 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-violet-500"
					onkeydown={(e) => {
						if (e.key === 'Escape') {
							e.preventDefault();
							createDbOpen = false;
						}
					}}
				/>
				<button
					type="submit"
					class="px-2.5 h-8 rounded-md bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold disabled:opacity-50 transition-colors shrink-0"
					disabled={!createDbName.trim() || createDbSaving}
				>
					{createDbSaving ? 'Creating…' : 'Create'}
				</button>
				<button
					type="button"
					class="px-2.5 h-8 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors shrink-0"
					onclick={() => (createDbOpen = false)}
				>
					Cancel
				</button>
			</div>
			{#if createDbError}
				<div class="mt-1.5 text-xs text-red-600 dark:text-red-400">{createDbError}</div>
			{/if}
		</form>
	{/if}

	<!-- One filter for everything listed below, always in reach. -->
	<div class="px-2 pt-2 pb-1 shrink-0">
		<div class="flex items-center gap-2 px-2.5 bg-slate-100/80 dark:bg-slate-800/60 rounded-md focus-within:ring-1 focus-within:ring-violet-500/50">
			<Icon name="lucide:search" class="w-3.5 h-3.5 text-slate-400 shrink-0" />
			<input
				type="search"
				bind:value={search}
				placeholder={showingDatabases ? 'Filter databases…' : `Filter ${tableLabel.toLowerCase()}, views…`}
				aria-label="Filter the list"
				class="py-1.5 pointer-coarse:py-2 flex-1 bg-transparent border-none outline-none text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 min-w-0"
			/>
			{#if search}
				<button type="button" class="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 shrink-0" onclick={() => (search = '')} title="Clear filter" aria-label="Clear filter">
					<Icon name="lucide:x" class="w-3.5 h-3.5" />
				</button>
			{/if}
		</div>
	</div>

	<div class="@container flex-1 min-h-0 overflow-y-auto px-1 pb-2">
		{#if error}
			<div class="m-2 px-2.5 py-2 rounded-md text-xs bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300">
				{error}
				<button type="button" class="block mt-1 underline" onclick={refresh}>Try again</button>
			</div>
		{:else if showingDatabases}
			<div class="px-2.5 pt-1 pb-1 text-2xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
				Databases ({databases.length})
			</div>
			{#each filteredDatabases as db (db.name)}
				{@render nodeRow(db, () => openDatabase(db.name), false)}
			{:else}
				{#if !loading}
					<div class="px-3 py-2 text-xs text-slate-400">{needle ? 'No database matches' : 'No databases'}</div>
				{/if}
			{/each}
		{:else}
			{#each folders as folder (folder.key)}
				{@const shown = folder.all.filter(matches)}
				{@const isOpen = !collapsed[folder.key] || !!needle}
				<div class="mt-1">
					<div class="flex items-center gap-1 pr-1">
						<button
							type="button"
							class="flex-1 flex items-center gap-1 pl-2 py-1 text-left text-2xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300 bg-transparent border-none cursor-pointer select-none"
							onclick={() => (collapsed = { ...collapsed, [folder.key]: !collapsed[folder.key] })}
							aria-expanded={isOpen}
						>
							<Icon name={isOpen ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3" />
							<span>{folder.label} ({needle ? `${shown.length}/${folder.all.length}` : folder.all.length})</span>
						</button>
						{#if folder.create}
							{@const kind = folder.create}
							<button
								type="button"
								class="relative flex items-center gap-1 h-6 pointer-coarse:h-8 px-1.5 rounded text-2xs font-medium text-slate-500 hover:text-violet-600 dark:hover:text-violet-400 hover:bg-violet-500/10 transition-colors shrink-0"
								onclick={() => onCreate(kind, scopeDb)}
								title="New {kind}"
							>
								<Icon name="lucide:plus" class="w-3 h-3" />
								New
							</button>
						{/if}
					</div>
					{#if isOpen}
						{#each shown as node (node.type + ':' + node.name)}
							{@render nodeRow(node, () => openObject(node), isActiveNode(node))}
						{:else}
							{#if !loading}
								<div class="pl-7 pr-3 py-1.5 text-xs text-slate-400">
									{needle ? 'No match' : folder.key === 'tables' ? `No ${tableLabel.toLowerCase()} yet` : 'None'}
								</div>
							{/if}
						{/each}
					{/if}
				</div>
			{/each}
		{/if}
	</div>
</div>
