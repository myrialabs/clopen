<script lang="ts">
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ProviderMark from '$frontend/components/common/display/ProviderMark.svelte';
	import ConnectionBadge from './ConnectionBadge.svelte';
	import ConnectionForm from './ConnectionForm.svelte';
	import LinkDatabaseModal from '../accounts/LinkDatabaseModal.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import ConfirmDestructive from '$frontend/components/common/overlay/ConfirmDestructive.svelte';
	import { rowContextMenu, type RowAction } from '$frontend/stores/ui/row-menu.svelte';
	import { showError, showInfo, showSuccess } from '$frontend/stores/ui/notification.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
	import { dbAccountsStore } from '$frontend/stores/features/db-client-accounts.svelte';
	import type { DbAccountLinkInfo, DbClientConnection } from '$shared/types/db-client';

	interface Props {
		onSelect?: () => void;
	}

	const { onSelect }: Props = $props();

	type Mode =
		| { kind: 'list' }
		| { kind: 'create' }
		| { kind: 'edit'; connection: DbClientConnection };

	let mode = $state<Mode>({ kind: 'list' });
	let searchQuery = $state('');
	let linkOpen = $state(false);
	let editingLink = $state<DbAccountLinkInfo | null>(null);

	/**
	 * The account entry points, loaded once when the list is shown.
	 *
	 * A failure is not surfaced: the entry points simply do not appear.
	 */
	$effect(() => {
		if (mode.kind !== 'list') return;
		dbAccountsStore.ensureLoaded();
		// NOT fire-once: which project is open decides the answer, and a guard
		// keyed on nothing would keep offering the previous project's stack after
		// a switch. It is a local file read, and this effect only re-runs when the
		// sidebar returns to the list.
		void dbAccountsStore.detectLocal();
	});

	const canLink = $derived(
		dbAccountsStore.accounts.length > 0 || dbAccountsStore.providers.length > 0
	);
	const localStack = $derived(dbAccountsStore.localStack);

	$effect(() => {
		dbClientStore.setFormOpen(mode.kind !== 'list');
	});

	const connections = $derived(dbClientStore.connections);
	const activeId = $derived(dbClientStore.activeConnectionId);
	const health = $derived(dbClientStore.health);

	const filtered = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return connections;
		return connections.filter((c) => {
			const subtitle = `${c.host ?? ''} ${c.database ?? ''}`.toLowerCase();
			return c.name.toLowerCase().includes(q) || subtitle.includes(q);
		});
	});

	function startCreate(): void {
		mode = { kind: 'create' };
	}

	function openLink(link: DbAccountLinkInfo | null): void {
		editingLink = link;
		linkOpen = true;
	}

	/** Adopt the `supabase start` stack the open project already describes. */
	async function adoptLocal(): Promise<void> {
		const created = await dbAccountsStore.adoptLocal();
		await dbClientStore.list();
		dbClientStore.setActive(created.id);
		onSelect?.();
	}

	function startEdit(connection: DbClientConnection): void {
		mode = { kind: 'edit', connection };
	}

	/** The open form's name, for the phone's header; undefined on the list. */
	export function formTitle(): string | undefined {
		return mode.kind === 'list' ? undefined : mode.kind === 'create' ? 'New connection' : 'Edit connection';
	}

	/** Out of the form, for the phone's own way back; false when already on the list. */
	export function back(): boolean {
		if (mode.kind === 'list') return false;
		backToList();
		return true;
	}

	function backToList(): void {
		mode = { kind: 'list' };
	}

	function onSelectConnection(connection: DbClientConnection): void {
		dbClientStore.setActive(connection.id);
		onSelect?.();
	}

	let pendingRemoval = $state<DbClientConnection | null>(null);
	let removeOpen = $state(false);

	/**
	 * Remove a connection, or unlink it when an account manages it.
	 *
	 * A managed connection is removed by dropping its LINK — deleting the row
	 * would leave the account owning a connection that no longer exists, and
	 * the next re-projection would put it straight back.
	 */
	async function removeConnection(connection: DbClientConnection): Promise<void> {
		try {
			if (connection.managedBy) {
				const link = dbAccountsStore.linkForConnection(connection.id);
				if (!link) return;
				await dbAccountsStore.unlink(link.id);
				await dbClientStore.list();
				showSuccess('Connection unlinked', `"${connection.name}" was unlinked from ${connection.managedBy.accountLabel}.`);
				return;
			}
			await dbClientStore.remove(connection.id);
			showSuccess('Connection deleted', `"${connection.name}" was removed.`);
		} catch (e) {
			showError('Could not remove the connection', e instanceof Error ? e.message : String(e));
		}
	}

	async function testConnection(connection: DbClientConnection): Promise<void> {
		showInfo('Testing connection', `Reaching "${connection.name}"…`, 2000);
		try {
			const result = await dbClientStore.test({ id: connection.id });
			if (result.ok) {
				showSuccess('Connection works', result.latencyMs != null ? `"${connection.name}" answered in ${result.latencyMs} ms.` : `"${connection.name}" answered.`);
			} else {
				showError('Connection failed', result.error ?? `"${connection.name}" did not answer.`);
			}
		} catch (e) {
			showError('Connection failed', e instanceof Error ? e.message : String(e));
		}
	}

	function actionsFor(connection: DbClientConnection): RowAction[] {
		return [
			{ id: 'open', label: 'Open', icon: 'lucide:log-in', menuOnly: true, run: () => onSelectConnection(connection) },
			{ id: 'test', label: 'Test connection', icon: 'lucide:activity', menuOnly: true, run: () => void testConnection(connection) },
			{
				id: 'edit',
				label: connection.managedBy ? 'Details' : 'Edit',
				icon: 'lucide:pencil',
				title: connection.managedBy ? 'Managed by an account — open to see where it points' : 'Edit',
				menuOnly: true,
				run: () => startEdit(connection)
			},
			{
				id: 'remove',
				label: connection.managedBy ? 'Unlink' : 'Delete',
				icon: connection.managedBy ? 'lucide:unlink' : 'lucide:trash-2',
				danger: true,
				menuOnly: true,
				run: () => {
					pendingRemoval = connection;
					removeOpen = true;
				}
			}
		];
	}
</script>

<div class="flex flex-col h-full min-h-0">
	{#if mode.kind === 'list'}
		<!-- Unified header: title/search + add -->
		<div
			class="flex items-center gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-800 shrink-0"
		>
			{#if connections.length > 0}
				<div class="flex-1 min-w-0"><SearchField bind:value={searchQuery} placeholder="Search connections…" /></div>
			{:else}
				<span
					class="flex-1 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
				>
					Connections
				</span>
			{/if}
			<button
				type="button"
				class="flex items-center justify-center w-7 h-7 pointer-coarse:w-10 pointer-coarse:h-10 rounded-md text-slate-500 hover:bg-violet-500/10 hover:text-violet-600 transition-colors shrink-0"
				onclick={startCreate}
				aria-label="New connection"
				title="New connection"
			>
				<Icon name="lucide:plus" class="w-4 h-4" />
			</button>
		</div>

		<!-- List -->
		<div class="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-1">
			<!-- Connecting starts HERE, not in Settings. A user already in DB Client
			     must never be told to go somewhere else to add a database. -->
			{#if canLink || localStack}
				<div class="flex flex-col gap-1 pb-2 mb-1 border-b border-slate-200/70 dark:border-slate-800">
					{#if canLink}
						<button
							type="button"
							class="flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-slate-600 dark:text-slate-300 hover:bg-violet-500/10 hover:text-violet-700 dark:hover:text-violet-300 transition-colors cursor-pointer"
							onclick={() => openLink(null)}
						>
							<Icon name="lucide:link" class="w-4 h-4 shrink-0 text-slate-400" />
							<span class="text-xs font-medium">Add from an account…</span>
						</button>
					{/if}
					{#if localStack && !localStack.alreadyAdded}
						<button
							type="button"
							class="flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-slate-600 dark:text-slate-300 hover:bg-violet-500/10 hover:text-violet-700 dark:hover:text-violet-300 transition-colors cursor-pointer"
							onclick={adoptLocal}
						>
							<ProviderMark provider="supabase" size="w-4 h-4" fallback="lucide:database" />
							<span class="flex flex-col min-w-0">
								<span class="text-xs font-medium">Use the local Supabase stack</span>
								<span class="text-3xs text-slate-400 truncate">
									Detected in this project · port {localStack.dbPort}
								</span>
							</span>
						</button>
					{/if}
				</div>
			{/if}

			{#if dbClientStore.isLoading && connections.length === 0}
				<div class="flex items-center justify-center py-8 text-xs text-slate-500">Loading…</div>
			{:else if connections.length === 0}
				<div class="flex flex-col items-center gap-2 py-8 px-3 text-center text-slate-500">
					<Icon name="lucide:database" class="w-8 h-8 opacity-40" />
					<span class="text-xs">No connections yet</span>
					<button
						type="button"
						class="text-xs text-violet-600 hover:text-violet-700 dark:text-violet-400 underline"
						onclick={startCreate}
					>
						Add your first connection
					</button>
				</div>
			{:else}
				{#each filtered as connection (connection.id)}
					<div
						class="flex items-center gap-1 rounded-md"
						role="presentation"
						oncontextmenu={(e) => rowContextMenu(e, actionsFor(connection), connection.name)}
					>
						<div class="flex-1 min-w-0">
							<ConnectionBadge
								{connection}
								health={health[connection.id]}
								active={activeId === connection.id}
								onClick={() => onSelectConnection(connection)}
							/>
						</div>
						<RowActions actions={actionsFor(connection)} title={connection.name} />
					</div>
				{:else}
					<div class="text-center py-6 text-xs text-slate-500">No matches</div>
				{/each}
			{/if}

			{#if dbClientStore.error}
				<div
					class="mt-2 px-2.5 py-1.5 rounded-md text-xs bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300"
				>
					{dbClientStore.error}
				</div>
			{/if}
		</div>
	{:else}
		<!-- Form replaces list -->
		{#if !viewport.isPhone}
			<div
				class="flex items-center gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-800 shrink-0"
			>
				<button
					type="button"
					class="flex items-center justify-center w-6 h-6 rounded-md text-slate-500 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
					onclick={backToList}
					aria-label="Back to connections"
					title="Back"
				>
					<Icon name="lucide:arrow-left" class="w-4 h-4" />
				</button>
				<span
					class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
				>
					{mode.kind === 'create' ? 'New Connection' : 'Edit Connection'}
				</span>
			</div>
		{/if}
		<div class="flex-1 min-h-0 overflow-y-auto p-3">
			{#if mode.kind === 'create'}
				<ConnectionForm connection={null} onSaved={backToList} onCancel={backToList} />
			{:else}
				<ConnectionForm
					connection={mode.connection}
					onSaved={backToList}
					onCancel={backToList}
					onEditLink={(connection) => openLink(dbAccountsStore.linkForConnection(connection.id))}
				/>
			{/if}
		</div>
	{/if}
</div>

<ConfirmDestructive
	bind:isOpen={removeOpen}
	title={pendingRemoval?.managedBy ? 'Unlink connection?' : 'Delete connection?'}
	message={pendingRemoval?.managedBy
		? `Unlink "${pendingRemoval.name}" from ${pendingRemoval.managedBy.accountLabel}? The database itself is not touched.`
		: `Delete the saved connection "${pendingRemoval?.name ?? ''}"? The database itself is not touched; its saved queries and history go with it.`}
	confirmText={pendingRemoval?.managedBy ? 'Unlink' : 'Delete'}
	onConfirm={() => {
		const target = pendingRemoval;
		removeOpen = false;
		if (target) void removeConnection(target);
	}}
	onClose={() => (removeOpen = false)}
/>

<LinkDatabaseModal
	bind:isOpen={linkOpen}
	link={editingLink}
	onClose={() => {
		linkOpen = false;
		editingLink = null;
	}}
	onDone={() => (mode = { kind: 'list' })}
/>
