<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ProviderMark from '$frontend/components/common/display/ProviderMark.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import ConnectionList from './sidebar/ConnectionList.svelte';
	import SchemaTree, { type CreateKind } from './sidebar/SchemaTree.svelte';
	import ConfirmDestructive from '$frontend/components/common/overlay/ConfirmDestructive.svelte';
	import { DRIVER_LABELS, objectsLabel } from './shared/driver-labels';
	import ConfirmTyped from './shared/ConfirmTyped.svelte';
	import Checkbox from './shared/Checkbox.svelte';
	import QueryEditor from './main/QueryEditor.svelte';
	import DataGrid from './main/DataGrid.svelte';
	import StructureManager from './main/StructureManager.svelte';
	import ConnectionOverview from './main/ConnectionOverview.svelte';
	import DatabaseOverview from './main/DatabaseOverview.svelte';
	import ErDiagram from './main/ErDiagram.svelte';
	import TableDesigner from './main/TableDesigner.svelte';
	import ExportModal from './main/ExportModal.svelte';
	import ImportModal from './main/ImportModal.svelte';
	import SupabasePanel from './supabase/SupabasePanel.svelte';
	import EnvVarsModal from './env/EnvVarsModal.svelte';
	import MonacoCodeEditor from '$frontend/components/common/editor/MonacoCodeEditor.svelte';
	import { dbClientStore, type DbClientActiveObject, type DbClientView } from '$frontend/stores/features/db-client.svelte';
	import { dbAccountsStore } from '$frontend/stores/features/db-client-accounts.svelte';
	import { openRowMenu, type RowAction, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
	import { showError, showInfo, showSuccess } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { ensureSqlCompletion } from './sql-completion';
	import { buildQueryTemplate, looksGenerated, templateKinds, type QueryTemplateKind } from './main/query-templates';
	import { debug } from '$shared/utils/logger';
	import ws from '$frontend/utils/ws';
	import type { DbClientSchemaNode, DbClientSchemaNodeType } from '$shared/types/db-client';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	let { isOpen = $bindable(), onClose }: Props = $props();

	let isMobileMenuOpen = $state(false);
	let windowWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);

	const isMobile = $derived(windowWidth < 768);
	const activeConnection = $derived(dbClientStore.activeConnection);
	const view = $derived(activeConnection ? dbClientStore.getView(activeConnection.id) : null);
	const activeView = $derived(view?.activeView ?? 'structure');
	const activeObject = $derived(view?.activeObject ?? null);
	const isFormOpen = $derived(dbClientStore.isFormOpen);

	/** A table, view, collection or key the action works on, and where it lives. */
	interface ObjectTarget {
		name: string;
		type: DbClientSchemaNodeType;
		database?: string;
	}

	let renameOpen = $state(false);
	let renameValue = $state('');
	let renameTarget = $state<ObjectTarget | null>(null);
	let confirmTruncate = $state(false);
	let confirmDrop = $state(false);
	let confirmReset = $state(false);
	let objectTarget = $state<ObjectTarget | null>(null);
	let createTableOpen = $state(false);
	let createTableDb = $state<string | undefined>(undefined);
	let createViewOpen = $state(false);
	let createViewName = $state('');
	let createViewQuery = $state('');
	let createViewDb = $state<string | undefined>(undefined);
	let createViewSaving = $state(false);
	let createViewError = $state<string | null>(null);
	let exportOpen = $state(false);
	let exportPreselect = $state<string[]>([]);
	let importOpen = $state(false);
	let envOpen = $state(false);
	let envConnectionId = $state<string | null>(null);
	let envDatabase = $state<string | null>(null);
	let createRoutineOpen = $state(false);
	let createRoutineType = $state<'function' | 'procedure'>('function');
	let createRoutineQuery = $state('');
	let createRoutineDb = $state<string | undefined>(undefined);
	let createRoutineSaving = $state(false);
	let createRoutineError = $state<string | null>(null);

	let confirmDropDatabase = $state(false);
	let confirmEmptyDatabase = $state(false);
	let confirmFlushDatabase = $state(false);
	let dbActionTarget = $state<{ name: string; scope?: string } | null>(null);

	let renameDbOpen = $state(false);
	let renameDbValue = $state('');
	let renameDbTarget = $state<string | null>(null);

	let duplicateOpen = $state(false);
	let duplicateName = $state('');
	let duplicateWithData = $state(true);
	let duplicateSource = $state<ObjectTarget | null>(null);

	const driver = $derived(activeConnection?.driver);
	const isSql = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite' || driver === 'mssql');
	const canDropDatabase = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'mongodb' || driver === 'mssql');
	const canRenameDatabase = $derived(driver === 'postgres' || driver === 'mysql' || driver === 'mssql');
	const canEmptyDatabase = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite' || driver === 'mongodb' || driver === 'mssql');
	const canFlushDatabase = $derived(driver === 'redis');
	const canResetTable = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite' || driver === 'mongodb' || driver === 'mssql');
	const canDuplicateTable = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite' || driver === 'mongodb' || driver === 'mssql');
	const canCopyCreate = $derived(isSql);
	const canErd = $derived(isSql);

	// The database currently in scope: the one opened in the sidebar (tree
	// drivers) or the connection's fixed database. Single source of truth so
	// overview, import/export and database-level actions never target the
	// parent by mistake. `||`, not `??`: a connection saved without a database
	// holds an empty string, which is no database either.
	const scopeDb = $derived(
		activeConnection
			? (dbClientStore.openedDatabase[activeConnection.id] || activeConnection.database || undefined)
			: undefined
	);

	// True when the sidebar shows the database list (connection has no fixed
	// database and none is opened yet). At this level there is no table context,
	// so the Data/Structure tabs are meaningless.
	const useDatabaseTree = $derived(
		!!activeConnection && !activeConnection.database && (driver === 'mysql' || driver === 'postgres' || driver === 'mongodb' || driver === 'mssql')
	);
	const atConnectionScope = $derived(
		useDatabaseTree && !!activeConnection && (dbClientStore.openedDatabase[activeConnection.id] ?? null) === null
	);

	/**
	 * Whether the active connection is a Supabase one.
	 *
	 * Asked of the server whenever the selection changes, because the answer
	 * depends on things the client cannot see — which account owns the row, and
	 * whether the open project has a `supabase/config.toml`. A plain Postgres
	 * connection answers null and the entry never appears.
	 */
	const supabaseContext = $derived(
		activeConnection ? dbAccountsStore.contextFor(activeConnection.id) : null
	);

	$effect(() => {
		const id = activeConnection?.id;
		if (!isOpen || !id) return;
		dbAccountsStore.ensureContext(id);
	});

	// A connection can stop being Supabase — unlinked, or the project switched
	// out from under it — while its tab is open.
	//
	// `null` specifically, not falsy: `undefined` means the answer has not
	// arrived, and treating that as "not Supabase" bounced a restored Supabase
	// tab to Overview every time the panel opened.
	$effect(() => {
		if (activeView === 'supabase' && supabaseContext === null && activeConnection) {
			dbClientStore.setView(activeConnection.id, 'overview');
		}
	});

	/**
	 * The third-party strip, or null for a connection nobody else owns.
	 *
	 * Two sources, because they answer different halves. `managedBy` says which
	 * ACCOUNT projected this row and works for every provider; the Supabase
	 * context is what knows the API budget, and is also the only thing that
	 * recognises a local stack, which has an owner of neither kind.
	 */
	const thirdPartyFooter = $derived.by(() => {
		const managed = activeConnection?.managedBy ?? null;
		if (managed) {
			return {
				provider: managed.provider,
				providerName: managed.providerName,
				// The account's default label IS the provider's name, so a single
				// account rendered as "Supabase · Supabase". The label is only worth
				// showing once it actually distinguishes something.
				owner: managed.accountLabel === managed.providerName ? null : managed.accountLabel,
				rateLimit: supabaseContext?.rateLimit ?? null,
				// Named only when there is no figure to show, so the row never sits
				// empty and never implies a quota we have not measured.
				note: supabaseContext && !supabaseContext.hasAccount ? 'No account · SQL only' : null
			};
		}
		if (supabaseContext?.isLocal) {
			return {
				provider: 'supabase',
				providerName: 'Supabase',
				owner: 'local stack',
				rateLimit: null,
				note: 'Runs on this machine · no API quota'
			};
		}
		return null;
	});

	const canNavBack = $derived(dbClientStore.canNavBack(activeConnection?.id));
	const canNavForward = $derived(dbClientStore.canNavForward(activeConnection?.id));

	$effect(() => {
		if (isOpen) {
			ensureSqlCompletion();
			dbClientStore.list().catch((err) => {
				debug.error('db-client', 'failed to load connections on modal open:', err);
			});
		}
	});

	// On a phone the sidebar is a drawer, closed by default — with nothing
	// chosen yet, the drawer IS the next step, so it opens by itself.
	$effect(() => {
		if (isOpen && isMobile && !activeConnection) isMobileMenuOpen = true;
	});

	// A projected connection appears and disappears for reasons this client did
	// not cause — a database linked from another device, or an account being
	// disconnected in Settings. Without this the list is only correct until
	// someone else changes it.
	$effect(() => {
		if (!isOpen) return;
		return ws.on('db-client:connections-changed', () => {
			void dbClientStore.list();
		});
	});

	// Table-scoped views need a table in scope; bounce back to Overview when we
	// step up to the connection (database-list) level while on one of them.
	// Declared before the recorder so the correction lands before we snapshot.
	$effect(() => {
		if (atConnectionScope && activeConnection && isTableScopedView(activeView)) {
			dbClientStore.setView(activeConnection.id, 'overview');
		}
	});

	// Record every navigation (view / object / database change) so the
	// back/forward buttons can replay it. Reading the deriveds registers deps.
	$effect(() => {
		if (!activeConnection) return;
		void activeView;
		void activeObject;
		void scopeDb;
		dbClientStore.recordNav(activeConnection.id);
	});

	function handleResize(): void {
		windowWidth = window.innerWidth;
		if (!isMobile) isMobileMenuOpen = false;
	}

	function closeDrawerOnMobile(): void {
		if (isMobile) isMobileMenuOpen = false;
	}

	/**
	 * Open the environment panel for one connection.
	 *
	 * Mounted ONCE here rather than per entry point: the sidebar list and the
	 * footer both open it, and two instances of a store-backed panel would race
	 * each other's preview.
	 */
	function openEnv(connectionId: string, database: string): void {
		envConnectionId = connectionId;
		envDatabase = database;
		envOpen = true;
		isMobileMenuOpen = false;
	}

	function backToConnections(): void {
		dbClientStore.setActive(null);
	}

	function errorText(e: unknown): string {
		return e instanceof Error ? e.message : String(e);
	}

	/**
	 * Run a database action and say how it went.
	 *
	 * Every action here used to log a failure and carry on, so a rename that
	 * the database refused looked exactly like one that worked.
	 */
	async function attempt(failTitle: string, action: () => Promise<void>, success?: [string, string]): Promise<boolean> {
		try {
			await action();
			if (success) showSuccess(success[0], success[1]);
			return true;
		} catch (e) {
			debug.error('db-client', `${failTitle}:`, e);
			showError(failTitle, errorText(e));
			return false;
		}
	}

	async function copy(text: string, what: string): Promise<void> {
		if (await copyText(text)) showInfo('Copied', `${what} copied to the clipboard.`, 2500);
		else showError('Copy failed', 'The clipboard is not available here.');
	}

	function getFunctionTemplate(): string {
		const drv = activeConnection?.driver;
		if (drv === 'postgres') {
			return `-- New PostgreSQL Function Template\nCREATE OR REPLACE FUNCTION new_function()\nRETURNS INTEGER AS $$\nBEGIN\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;`;
		}
		if (drv === 'mysql') {
			return `-- New MySQL Function Template\nCREATE FUNCTION new_function()\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  DECLARE res INT;\n  SET res = 1;\n  RETURN res;\nEND`;
		}
		if (drv === 'mssql') {
			return `-- New MSSQL Function Template\nCREATE FUNCTION new_function()\nRETURNS INT\nAS\nBEGIN\n  DECLARE @res INT;\n  SET @res = 1;\n  RETURN @res;\nEND`;
		}
		return `CREATE FUNCTION new_function() RETURNS INTEGER AS $$ BEGIN RETURN 1; END $$;`;
	}

	function getProcedureTemplate(): string {
		const drv = activeConnection?.driver;
		if (drv === 'postgres') {
			return `-- New PostgreSQL Procedure Template\nCREATE OR REPLACE PROCEDURE new_procedure()\nLANGUAGE plpgsql AS $$\nBEGIN\n  -- procedure logic here\nEND;\n$$;`;
		}
		if (drv === 'mysql') {
			return `-- New MySQL Procedure Template\nCREATE PROCEDURE new_procedure()\nBEGIN\n  -- procedure logic here\nEND`;
		}
		if (drv === 'mssql') {
			return `-- New MSSQL Procedure Template\nCREATE PROCEDURE new_procedure\nAS\nBEGIN\n  -- procedure logic here\nEND`;
		}
		return `CREATE PROCEDURE new_procedure() BEGIN END;`;
	}

	// ── Creating things ─────────────────────────────────────────────────

	function startCreate(kind: CreateKind, database?: string): void {
		switch (kind) {
			case 'table':
				createTableDb = database;
				createTableOpen = true;
				break;
			case 'view':
				createViewDb = database;
				createViewName = '';
				// The SELECT only: the name goes in its own field, and the server
				// writes the CREATE VIEW around it.
				createViewQuery = 'SELECT *\nFROM table_name';
				createViewError = null;
				createViewOpen = true;
				break;
			case 'function':
			case 'procedure':
				createRoutineType = kind;
				createRoutineQuery = kind === 'function' ? getFunctionTemplate() : getProcedureTemplate();
				createRoutineDb = database;
				createRoutineError = null;
				createRoutineSaving = false;
				createRoutineOpen = true;
				break;
		}
		closeDrawerOnMobile();
	}

	// ── Query shortcuts ──────────────────────────────────────────────────

	const TEMPLATE_META: Record<QueryTemplateKind, { label: string; icon: IconName; title: string }> = {
		select: { label: 'SELECT rows…', icon: 'lucide:search', title: 'SELECT' },
		update: { label: 'UPDATE rows…', icon: 'lucide:square-pen', title: 'UPDATE' },
		delete: { label: 'DELETE rows…', icon: 'lucide:trash-2', title: 'DELETE' },
		insert: { label: 'INSERT a row…', icon: 'lucide:list-plus', title: 'INSERT' }
	};

	/**
	 * Open a ready-made query for `target` in a new editor tab, with the cursor
	 * where the user has to decide something — right after `WHERE` for a
	 * SELECT. The columns come from the table's details when they can be had,
	 * so UPDATE and INSERT name real columns.
	 */
	async function openTemplate(kind: QueryTemplateKind, target: ObjectTarget): Promise<void> {
		const conn = activeConnection;
		if (!conn) return;
		let columns: { name: string; isPrimary?: boolean; autoIncrement?: boolean }[] = [];
		if (kind !== 'select' && (target.type === 'table' || target.type === 'view')) {
			try {
				const details = await dbClientStore.getObjectDetails(conn.id, { name: target.name, type: target.type, database: target.database });
				const all = details.columns ?? [];
				columns = all.map((c) => ({ name: c.name, isPrimary: c.isPrimary, autoIncrement: looksGenerated(c, all) }));
			} catch (e) {
				debug.warn('db-client', 'template columns unavailable:', e);
			}
		}
		const template = buildQueryTemplate(conn.driver, kind, { table: target.name, columns });
		if (!template) return;
		dbClientStore.openQueryTab(conn.id, {
			text: template.text,
			cursor: template.cursor,
			title: `${TEMPLATE_META[kind].title} ${target.name}`
		});
		closeDrawerOnMobile();
	}

	function templateActions(target: ObjectTarget): RowAction[] {
		if (!activeConnection) return [];
		const kinds = templateKinds(activeConnection.driver).filter((kind) => target.type !== 'view' || kind === 'select');
		return kinds.map((kind) => ({
			id: `template-${kind}`,
			label: TEMPLATE_META[kind].label,
			icon: TEMPLATE_META[kind].icon,
			run: () => void openTemplate(kind, target)
		}));
	}

	// ── Row actions ──────────────────────────────────────────────────────

	function open(target: ObjectTarget, viewName: DbClientView): void {
		if (!activeConnection) return;
		dbClientStore.openTable(activeConnection.id, { name: target.name, type: target.type, database: target.database }, viewName);
		closeDrawerOnMobile();
	}

	function openDatabase(name: string): void {
		if (!activeConnection) return;
		dbClientStore.setOpenedDatabase(activeConnection.id, name);
		dbClientStore.setActiveObject(activeConnection.id, null);
	}

	/** The one list of actions for a sidebar row: ⋯, right-click and long-press all open it. */
	function actionsFor(node: DbClientSchemaNode, database?: string): RowActionEntry[] {
		const target: ObjectTarget = { name: node.name, type: node.type, database: node.type === 'database' ? undefined : database };
		const copyName: RowAction = { id: 'copy-name', label: 'Copy name', icon: 'lucide:copy', menuOnly: true, run: () => void copy(node.name, 'Name') };
		const copyCreate: RowAction = {
			id: 'copy-create',
			label: 'Copy CREATE statement',
			icon: 'lucide:code',
			menuOnly: true,
			run: () =>
				void attempt('Could not read the CREATE statement', async () => {
					if (!activeConnection) return;
					const statement = await dbClientStore.getCreateStatement(activeConnection.id, node.name, node.type, { database });
					await copy(statement, 'CREATE statement');
				})
		};
		const sep = { separator: true } as const;

		switch (node.type) {
			case 'database': {
				const items: RowActionEntry[] = [
					{ id: 'open-db', label: 'Open', icon: 'lucide:folder-open', menuOnly: true, run: () => openDatabase(node.name) },
					sep,
					{ id: 'new-table', label: 'New table…', icon: 'lucide:table', menuOnly: true, run: () => startCreate('table', node.name) }
				];
				if (isSql) items.push({ id: 'new-view', label: 'New view…', icon: 'lucide:eye', menuOnly: true, run: () => startCreate('view', node.name) });
				items.push(copyName, sep);
				if (canRenameDatabase) {
					items.push({ id: 'rename-database', label: 'Rename database…', icon: 'lucide:pencil', menuOnly: true, run: () => askRenameDatabase(node.name) });
				}
				if (canEmptyDatabase) {
					items.push({ id: 'empty-database', label: 'Empty database…', icon: 'lucide:eraser', danger: true, menuOnly: true, run: () => askEmptyDatabase(node.name) });
				}
				if (canDropDatabase) {
					items.push({ id: 'drop-database', label: 'Drop database…', icon: 'lucide:trash-2', danger: true, menuOnly: true, run: () => askDropDatabase(node.name) });
				}
				return items;
			}
			case 'table':
			case 'collection': {
				const items: RowActionEntry[] = [
					{ id: 'open-data', label: 'Open data', icon: 'lucide:table', menuOnly: true, run: () => open(target, 'data') },
					{ id: 'open-structure', label: 'Open structure', icon: 'lucide:layout-list', menuOnly: true, run: () => open(target, 'structure') }
				];
				const templates = templateActions(target);
				if (templates.length > 0) {
					items.push({ id: 'query', label: 'Write a query', icon: 'lucide:code', menuOnly: true, run: () => {}, children: templates });
				}
				items.push(sep, copyName);
				if (canCopyCreate) items.push(copyCreate);
				items.push({
					id: 'export',
					label: 'Export…',
					icon: 'lucide:download',
					menuOnly: true,
					run: () => {
						exportPreselect = [node.name];
						exportOpen = true;
					}
				});
				if (canDuplicateTable) {
					items.push({ id: 'duplicate', label: 'Duplicate…', icon: 'lucide:copy-plus', menuOnly: true, run: () => askDuplicate(target) });
				}
				items.push(sep, { id: 'rename', label: 'Rename…', icon: 'lucide:pencil', menuOnly: true, run: () => askRename(target) });
				items.push({ id: 'truncate', label: 'Empty table…', icon: 'lucide:eraser', danger: true, menuOnly: true, run: () => askObject(target, 'truncate') });
				if (canResetTable) {
					items.push({ id: 'reset', label: 'Empty and reset IDs…', icon: 'lucide:rotate-ccw', danger: true, menuOnly: true, run: () => askObject(target, 'reset') });
				}
				items.push({ id: 'drop', label: node.type === 'collection' ? 'Drop collection…' : 'Drop table…', icon: 'lucide:trash-2', danger: true, menuOnly: true, run: () => askObject(target, 'drop') });
				return items;
			}
			case 'view': {
				const items: RowActionEntry[] = [
					{ id: 'open-data', label: 'Open data', icon: 'lucide:table', menuOnly: true, run: () => open(target, 'data') },
					...templateActions(target).map((action) => ({ ...action, menuOnly: true })),
					sep,
					copyName
				];
				if (canCopyCreate) items.push(copyCreate);
				items.push(sep, { id: 'drop', label: 'Drop view…', icon: 'lucide:trash-2', danger: true, menuOnly: true, run: () => askObject(target, 'drop') });
				return items;
			}
			case 'function':
			case 'procedure':
				return [
					{ id: 'open-structure', label: 'Open definition', icon: 'lucide:code', menuOnly: true, run: () => open(target, 'structure') },
					copyName
				];
			default:
				return [
					{ id: 'open-data', label: 'Open', icon: 'lucide:table', menuOnly: true, run: () => open(target, 'data') },
					copyName
				];
		}
	}

	/** Actions on the open database as a whole — the sidebar header's ⋯. */
	function scopeActions(): RowActionEntry[] {
		const items: RowActionEntry[] = [];
		if (driver !== 'redis') {
			items.push({ id: 'new-table', label: driver === 'mongodb' ? 'New collection…' : 'New table…', icon: 'lucide:table', run: () => startCreate('table', scopeDb) });
		}
		if (isSql) items.push({ id: 'new-view', label: 'New view…', icon: 'lucide:eye', run: () => startCreate('view', scopeDb) });
		if (isSql && driver !== 'sqlite') {
			items.push(
				{ id: 'new-function', label: 'New function…', icon: 'lucide:code', run: () => startCreate('function', scopeDb) },
				{ id: 'new-procedure', label: 'New procedure…', icon: 'lucide:terminal', run: () => startCreate('procedure', scopeDb) }
			);
		}
		items.push(
			{ separator: true },
			{ id: 'import', label: 'Import…', icon: 'lucide:upload', run: () => (importOpen = true) },
			{ id: 'export', label: 'Export…', icon: 'lucide:download', run: () => { exportPreselect = []; exportOpen = true; } },
			{ separator: true }
		);
		if (canRenameDatabase && scopeDb && useDatabaseTree) {
			const db = scopeDb;
			items.push({ id: 'rename-scope', label: 'Rename database…', icon: 'lucide:pencil', run: () => askRenameDatabase(db) });
		}
		if (canEmptyDatabase && scopeDb) {
			const db = scopeDb;
			items.push({ id: 'empty-scope', label: 'Empty database…', icon: 'lucide:eraser', danger: true, run: () => askEmptyDatabase(db) });
		}
		if (canFlushDatabase && activeConnection) {
			const name = activeConnection.name;
			items.push({
				id: 'flush-scope',
				label: 'Delete every key (FLUSHDB)…',
				icon: 'lucide:eraser',
				danger: true,
				run: () => {
					dbActionTarget = { name, scope: scopeDb };
					confirmFlushDatabase = true;
				}
			});
		}
		if (canDropDatabase && scopeDb && useDatabaseTree) {
			const db = scopeDb;
			items.push({ id: 'drop-scope', label: 'Drop database…', icon: 'lucide:trash-2', danger: true, run: () => askDropDatabase(db) });
		}
		return items;
	}

	function askRename(target: ObjectTarget): void {
		renameTarget = target;
		renameValue = target.name;
		renameOpen = true;
	}

	function askDuplicate(target: ObjectTarget): void {
		duplicateSource = target;
		duplicateName = `${target.name}_copy`;
		duplicateWithData = true;
		duplicateOpen = true;
	}

	function askObject(target: ObjectTarget, action: 'truncate' | 'reset' | 'drop'): void {
		objectTarget = target;
		if (action === 'truncate') confirmTruncate = true;
		else if (action === 'reset') confirmReset = true;
		else confirmDrop = true;
	}

	function askRenameDatabase(name: string): void {
		renameDbTarget = name;
		renameDbValue = name;
		renameDbOpen = true;
	}

	function askEmptyDatabase(name: string): void {
		dbActionTarget = { name, scope: name };
		confirmEmptyDatabase = true;
	}

	function askDropDatabase(name: string): void {
		dbActionTarget = { name, scope: name };
		confirmDropDatabase = true;
	}

	function isActive(target: ObjectTarget): boolean {
		return !!activeObject && activeObject.name === target.name && (activeObject.database ?? undefined) === (target.database ?? undefined);
	}

	function kindName(target: ObjectTarget | null): string {
		if (!target) return 'table';
		return target.type === 'collection' ? 'collection' : target.type === 'view' ? 'view' : 'table';
	}

	async function doRename(): Promise<void> {
		const conn = activeConnection;
		const target = renameTarget;
		const next = renameValue.trim();
		if (!conn || !target || !next || next === target.name) return;
		const ok = await attempt('Could not rename', async () => {
			await dbClientStore.renameTable(conn.id, target.name, next, { database: target.database });
		}, ['Renamed', `"${target.name}" is now "${next}".`]);
		if (ok) {
			if (activeObject && isActive(target)) dbClientStore.setActiveObject(conn.id, { ...activeObject, name: next });
			dbClientStore.requestSchemaReload();
		}
		renameTarget = null;
	}

	async function doTruncate(): Promise<void> {
		const conn = activeConnection;
		const target = objectTarget;
		if (!conn || !target) return;
		const ok = await attempt('Could not empty the table', async () => {
			await dbClientStore.truncateTable(conn.id, target.name, { database: target.database });
		}, ['Table emptied', `Every row of "${target.name}" was removed.`]);
		if (ok) dbClientStore.touchData();
	}

	async function doDrop(): Promise<void> {
		const conn = activeConnection;
		const target = objectTarget;
		if (!conn || !target) return;
		const ok = await attempt(`Could not drop the ${kindName(target)}`, async () => {
			// A view is not a table: DROP TABLE on one fails on every database.
			if (target.type === 'view') await dbClientStore.dropView(conn.id, target.name, { database: target.database });
			else await dbClientStore.dropTable(conn.id, target.name, { database: target.database });
		}, ['Dropped', `"${target.name}" was dropped.`]);
		if (ok) {
			const index = view?.openTables.findIndex((t) => t.name === target.name && (t.database ?? undefined) === (target.database ?? undefined)) ?? -1;
			if (index !== -1) dbClientStore.closeTable(conn.id, index);
			else if (isActive(target)) dbClientStore.setActiveObject(conn.id, null);
			dbClientStore.requestSchemaReload();
		}
	}

	async function doReset(): Promise<void> {
		const conn = activeConnection;
		const target = objectTarget;
		if (!conn || !target) return;
		const ok = await attempt('Could not reset the table', async () => {
			await dbClientStore.resetTable(conn.id, target.name, { database: target.database });
		}, ['Table reset', `"${target.name}" is empty and its IDs start again from 1.`]);
		if (ok) dbClientStore.touchData();
	}

	async function doDuplicate(): Promise<void> {
		const conn = activeConnection;
		const source = duplicateSource;
		const name = duplicateName.trim();
		if (!conn || !source || !name) return;
		const ok = await attempt('Could not duplicate', async () => {
			await dbClientStore.duplicateTable(conn.id, source.name, name, { database: source.database, withData: duplicateWithData });
		}, ['Duplicated', `"${source.name}" was copied to "${name}".`]);
		if (ok) {
			dbClientStore.requestSchemaReload();
			duplicateOpen = false;
			duplicateSource = null;
		}
	}

	async function doDropDatabase(): Promise<void> {
		const conn = activeConnection;
		const target = dbActionTarget;
		if (!conn || !target) return;
		const dropped = target.name;
		const ok = await attempt('Could not drop the database', async () => {
			await dbClientStore.dropDatabase(conn.id, dropped);
		}, ['Database dropped', `"${dropped}" was dropped.`]);
		if (ok) {
			if (activeObject?.database === dropped) dbClientStore.setActiveObject(conn.id, null);
			// If we dropped the database we were browsing, step back to the
			// database list so we don't query a database that no longer exists.
			if (dbClientStore.openedDatabase[conn.id] === dropped) dbClientStore.setOpenedDatabase(conn.id, null);
			dbClientStore.requestSchemaReload();
		}
		dbActionTarget = null;
	}

	async function doEmptyDatabase(): Promise<void> {
		const conn = activeConnection;
		const target = dbActionTarget;
		if (!conn || !target) return;
		const ok = await attempt('Could not empty the database', async () => {
			await dbClientStore.resetDatabase(conn.id, { database: target.scope });
		}, ['Database emptied', `Every table in "${target.name}" is now empty.`]);
		if (ok) {
			dbClientStore.requestSchemaReload();
			dbClientStore.touchData();
		}
		dbActionTarget = null;
	}

	async function doFlushDatabase(): Promise<void> {
		const conn = activeConnection;
		if (!conn || !dbActionTarget) return;
		const ok = await attempt('Could not flush the database', async () => {
			await dbClientStore.flushDatabase(conn.id);
		}, ['Database flushed', 'Every key was deleted.']);
		if (ok) {
			dbClientStore.requestSchemaReload();
			dbClientStore.touchData();
		}
		dbActionTarget = null;
	}

	async function doRenameDatabase(): Promise<void> {
		const conn = activeConnection;
		const oldName = renameDbTarget;
		const newName = renameDbValue.trim();
		if (!conn || !oldName || !newName || newName === oldName) return;
		const ok = await attempt('Could not rename the database', async () => {
			await dbClientStore.renameDatabase(conn.id, oldName, newName);
		}, ['Database renamed', `"${oldName}" is now "${newName}".`]);
		if (ok) {
			if (activeObject?.database === oldName) dbClientStore.setActiveObject(conn.id, null);
			// Follow the rename: if we were browsing it, open the new name so its
			// (preserved) data stays visible instead of the now-missing old name.
			if (dbClientStore.openedDatabase[conn.id] === oldName) dbClientStore.setOpenedDatabase(conn.id, newName);
			dbClientStore.requestSchemaReload();
		}
		renameDbTarget = null;
	}

	async function doCreateTable(payload: { name: string; columns: { name: string; type: string; nullable: boolean; default: string; primary: boolean; unique: boolean; autoIncrement: boolean }[] }): Promise<void> {
		const conn = activeConnection;
		if (!conn) return;
		// Thrown on to the designer, which keeps itself open and shows the error.
		await dbClientStore.createTable(conn.id, {
			name: payload.name,
			columns: payload.columns.map((c) => ({
				name: c.name,
				type: c.type,
				nullable: c.nullable,
				default: c.default || null,
				primary: c.primary,
				unique: c.unique,
				autoIncrement: c.autoIncrement
			}))
		}, { database: createTableDb });
		showSuccess('Table created', `"${payload.name}" is ready.`);
		dbClientStore.requestSchemaReload();
	}

	async function doCreateView(): Promise<void> {
		const conn = activeConnection;
		const name = createViewName.trim();
		if (!conn || !name || !createViewQuery.trim()) return;
		createViewSaving = true;
		createViewError = null;
		try {
			await dbClientStore.createView(conn.id, name, createViewQuery, { database: createViewDb });
			showSuccess('View created', `"${name}" is ready.`);
			dbClientStore.requestSchemaReload();
			createViewOpen = false;
		} catch (e) {
			// The dialog stays open with the error, so the query is not lost.
			createViewError = errorText(e);
		} finally {
			createViewSaving = false;
		}
	}

	async function doCreateRoutine(): Promise<void> {
		const conn = activeConnection;
		if (!conn || !createRoutineQuery.trim()) return;
		createRoutineSaving = true;
		createRoutineError = null;
		try {
			await dbClientStore.executeWrite(conn.id, createRoutineQuery, { database: createRoutineDb });
			showSuccess(createRoutineType === 'function' ? 'Function created' : 'Procedure created', 'It is listed in the sidebar.');
			dbClientStore.requestSchemaReload();
			createRoutineOpen = false;
		} catch (e) {
			createRoutineError = errorText(e);
			debug.error('db-client', `create ${createRoutineType} failed:`, e);
		} finally {
			createRoutineSaving = false;
		}
	}

	function pickView(v: DbClientView): void {
		if (!activeConnection) return;
		dbClientStore.setView(activeConnection.id, v);
	}

	function isTableScopedView(v: DbClientView): boolean {
		return v === 'data' || v === 'structure' || v === 'er';
	}

	function showOverview(): void {
		if (!activeConnection) return;
		dbClientStore.setView(activeConnection.id, 'overview');
		dbClientStore.setActiveObject(activeConnection.id, null);
	}

	/** The shortcuts beside SELECT, which has a button of its own. */
	function openTemplateMenu(event: MouseEvent, object: DbClientActiveObject): void {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		const actions = templateActions(object).filter((action) => action.id !== 'template-select');
		openRowMenu(actions, object.name, rect.left, rect.bottom + 4);
	}

	function closeTab(index: number): void {
		if (activeConnection) dbClientStore.closeTable(activeConnection.id, index);
	}

	function closeAllTabs(): void {
		if (!activeConnection || !view) return;
		const indices = scopedTables.map((t) => view.openTables.indexOf(t)).filter((i) => i !== -1).sort((a, b) => b - a);
		for (const i of indices) dbClientStore.closeTable(activeConnection.id, i);
	}

	function objectIcon(type: DbClientSchemaNodeType): IconName {
		if (type === 'procedure') return 'lucide:terminal';
		if (type === 'function') return 'lucide:code';
		if (type === 'view') return 'lucide:eye';
		if (type === 'key') return 'lucide:key-round';
		return 'lucide:table';
	}

	const showSchemaTree = $derived(!!activeConnection && !isFormOpen);

	const scopedTables = $derived(
		view
			? scopeDb
				? view.openTables.filter((t) => (t.database ?? activeConnection?.database ?? null) === scopeDb)
				: view.openTables.filter((t) => !t.database && !activeConnection?.database)
			: []
	);

	/**
	 * The mobile header, one line per level: what is in view, and under it what
	 * that belongs to. The sidebar button beside it names what the sidebar
	 * lists at the same level — connections, databases, or tables.
	 */
	const mobileHeader = $derived.by(() => {
		if (!activeConnection) return { title: 'DB Client', parent: null, sidebar: 'Connections' };
		if (atConnectionScope) return { title: activeConnection.name, parent: DRIVER_LABELS[activeConnection.driver], sidebar: 'Databases' };
		const sidebar = objectsLabel(activeConnection.driver);
		// A SQLite "database" is a file path; the connection's name says more.
		const database = activeConnection.driver === 'sqlite' ? undefined : scopeDb;
		if (activeObject) return { title: activeObject.name, parent: database ?? activeConnection.name, sidebar };
		return database
			? { title: database, parent: activeConnection.name, sidebar }
			: { title: activeConnection.name, parent: DRIVER_LABELS[activeConnection.driver], sidebar };
	});

	$effect(() => {
		if (!activeObject) return;
		void activeObject.name;
		void activeObject.database;
		requestAnimationFrame(() => {
			const el = document.querySelector(`[data-active-tab="true"]`);
			el?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
		});
	});

	const iconButton =
		'relative flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0';
</script>

<svelte:window onresize={handleResize} />

<!-- One look for every view switch in this panel (Overview, Query, Data, …). -->
{#snippet viewTab(active: boolean, icon: IconName, label: string, onclick: () => void, provider?: string)}
	<button
		type="button"
		title={label}
		class="flex items-center gap-1.5 px-2.5 sm:px-3 h-7 pointer-coarse:h-9 rounded-md text-xs font-semibold transition-colors cursor-pointer shrink-0
			{active
			? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
			: 'text-slate-500 dark:text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:text-slate-100 dark:hover:bg-slate-800'}"
		aria-pressed={active}
		{onclick}
	>
		{#if provider}
			<ProviderMark {provider} size="w-3.5 h-3.5" fallback="lucide:database" />
		{:else}
			<Icon name={icon} class="w-3.5 h-3.5" />
		{/if}
		<span>{label}</span>
	</button>
{/snippet}

<Modal
	bind:isOpen
	{onClose}
	bare
	mobileFullscreen
	ariaLabelledBy="db-client-title"
	className="flex flex-col w-full max-w-[90vw] h-[85dvh] max-h-[900px] bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)] dark:shadow-[0_25px_50px_-12px_rgba(0,0,0,0.5)]"
>
	{#snippet children()}
		{#if isMobile}
			<!-- Equal outer columns keep the title in the middle of the screen,
			     whatever the button on the left is called. -->
			<header class="grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 h-12 px-2 bg-slate-100 dark:bg-slate-900/95 border-b border-slate-200 dark:border-slate-800 shrink-0">
				<button
					type="button"
					class="justify-self-start flex items-center gap-1.5 h-9 px-2 rounded-lg text-xs font-medium transition-colors {isMobileMenuOpen
						? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
						: 'text-slate-600 dark:text-slate-300 hover:bg-violet-500/10'}"
					onclick={() => (isMobileMenuOpen = !isMobileMenuOpen)}
					aria-expanded={isMobileMenuOpen}
				>
					<Icon name="lucide:panel-left" class="w-4 h-4 shrink-0" />
					<span>{mobileHeader.sidebar}</span>
				</button>
				<div class="min-w-0 text-center leading-tight">
					<h2 id="db-client-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate m-0">{mobileHeader.title}</h2>
					{#if mobileHeader.parent}
						<p class="text-2xs text-slate-500 dark:text-slate-400 truncate m-0">{mobileHeader.parent}</p>
					{/if}
				</div>
				<button
					type="button"
					class="justify-self-end flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
					onclick={onClose}
					title="Close DB Client"
					aria-label="Close DB Client"
				>
					<Icon name="lucide:x" class="w-5 h-5" />
				</button>
			</header>
		{/if}

		<div class="flex flex-1 min-h-0 relative">
			<aside
				class="flex flex-col w-72 shrink-0 bg-white dark:bg-slate-900/98 border-r border-slate-200 dark:border-slate-800
					{isMobile
					? 'absolute left-0 top-0 bottom-0 z-30 w-[min(20rem,88vw)] bg-white dark:bg-slate-900 shadow-[4px_0_20px_rgba(0,0,0,0.15)] dark:shadow-[4px_0_20px_rgba(0,0,0,0.3)] transition-transform duration-250 ease-out'
					: ''}
					{isMobile && !isMobileMenuOpen ? '-translate-x-full' : 'translate-x-0'}"
			>
				{#if !isMobile}
					<header class="flex items-center justify-between py-1.5 px-4 pl-5 border-b border-slate-200 dark:border-slate-800 shrink-0">
						<h2 id="db-client-title" class="text-base font-bold text-slate-900 dark:text-slate-100 m-0">DB Client</h2>
						<button
							type="button"
							class="flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
							onclick={onClose}
							title="Close DB Client"
							aria-label="Close DB Client"
						>
							<Icon name="lucide:x" class="w-5 h-5" />
						</button>
					</header>
				{/if}

				<div class="flex flex-col min-h-0 flex-1">
					{#if showSchemaTree && activeConnection}
						<div class="flex flex-col min-h-0 flex-1">
							<SchemaTree
								connectionId={activeConnection.id}
								{actionsFor}
								{scopeActions}
								onBackToConnections={backToConnections}
								onCreate={startCreate}
								onOpened={closeDrawerOnMobile}
							/>
						</div>
						<div class="flex items-center gap-1 px-2 py-1.5 border-t border-slate-200 dark:border-slate-800 shrink-0">
							<button
								type="button"
								class="flex-1 flex items-center justify-center gap-2 px-3 py-1.5 pointer-coarse:py-2.5 rounded-md text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors"
								onclick={() => (importOpen = true)}
							>
								<Icon name="lucide:upload" class="w-4 h-4" />
								<span>Import</span>
							</button>
							<button
								type="button"
								class="flex-1 flex items-center justify-center gap-2 px-3 py-1.5 pointer-coarse:py-2.5 rounded-md text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors"
								onclick={() => {
									exportPreselect = [];
									exportOpen = true;
								}}
							>
								<Icon name="lucide:download" class="w-4 h-4" />
								<span>Export</span>
							</button>
						</div>
					{:else}
						<div class="flex-1 min-h-0">
							<!-- The drawer stays open on a phone: the tables are the next step. -->
							<ConnectionList />
						</div>
					{/if}
				</div>
			</aside>

			{#if isMobile && isMobileMenuOpen}
				<button
					type="button"
					class="absolute inset-0 z-[25] bg-black/40 border-none p-0 cursor-default"
					onclick={() => (isMobileMenuOpen = false)}
					aria-label="Close the sidebar"
				></button>
			{/if}

			<main class="flex-1 flex flex-col min-w-0 overflow-hidden bg-slate-50 dark:bg-slate-950">
				{#if activeConnection}
					<div class="flex-1 min-h-0 p-2 md:p-3 flex flex-col gap-2">
						<!-- Navigation and view choice; the open tables share the row on a
						     wide screen and get one of their own on a narrow one. -->
						<div class="flex flex-col md:flex-row md:items-center gap-2 shrink-0 min-w-0">
							<div class="flex items-center gap-1 shrink-0 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-1 min-w-0 overflow-x-auto no-scrollbar">
								<button type="button" class={iconButton} onclick={() => activeConnection && dbClientStore.navBack(activeConnection.id)} disabled={!canNavBack} title="Back to the previous view" aria-label="Back to the previous view">
									<Icon name="lucide:arrow-left" class="w-4 h-4" />
								</button>
								<button type="button" class={iconButton} onclick={() => activeConnection && dbClientStore.navForward(activeConnection.id)} disabled={!canNavForward} title="Forward" aria-label="Forward">
									<Icon name="lucide:arrow-right" class="w-4 h-4" />
								</button>
								<div class="w-px h-4 bg-slate-200 dark:bg-slate-800 shrink-0 mx-0.5"></div>
								{@render viewTab(activeView === 'overview', 'lucide:info', 'Overview', showOverview)}
								{@render viewTab(activeView === 'query', 'lucide:code', 'Query Editor', () => dbClientStore.setQueryView(activeConnection.id))}
								<!-- One entry, not six. The six Supabase tabs live inside the
								     panel: this row already shares its width with the open-table
								     tabs and breaks at dock width if more is added to it. -->
								{#if supabaseContext}
									{@render viewTab(activeView === 'supabase', 'lucide:database', 'Supabase', () => dbClientStore.setView(activeConnection.id, 'supabase'), 'supabase')}
								{/if}
							</div>
							{#if view && scopedTables.length > 0}
								<div class="flex items-center gap-1 flex-1 min-w-0 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-1">
									<div class="flex-1 flex items-center overflow-x-auto overflow-y-hidden select-none no-scrollbar min-w-0">
										{#each scopedTables as tab (`${activeConnection.id}::${tab.database ?? ''}::${tab.schema ?? ''}::${tab.name}`)}
											{@const tabActive = isTableScopedView(activeView) && !!activeObject && activeObject.name === tab.name && (activeObject.database ?? null) === (tab.database ?? null)}
											<div data-active-tab={tabActive ? 'true' : undefined} class="flex items-center h-7 pointer-coarse:h-9 pl-2.5 pr-1 gap-1 rounded-md shrink-0 transition-colors {tabActive ? 'bg-violet-500/10' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}">
												<button
													type="button"
													class="flex-1 min-w-0 flex items-center gap-1.5 h-full text-xs font-semibold transition-colors cursor-pointer {tabActive ? 'text-violet-700 dark:text-violet-300' : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'}"
													onclick={() => dbClientStore.openTable(activeConnection.id, tab, 'data', { remember: true })}
												>
													<Icon name={objectIcon(tab.type)} class="w-3.5 h-3.5 text-slate-400 shrink-0" />
													<span class="truncate max-w-[120px] md:max-w-[160px]">{tab.name}</span>
												</button>
												<button
													type="button"
													class="relative flex items-center justify-center w-5 h-5 pointer-coarse:w-7 pointer-coarse:h-7 rounded text-slate-400 hover:text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer shrink-0"
													onclick={(e) => {
														e.stopPropagation();
														const globalIdx = view.openTables.findIndex((t) => t === tab);
														if (globalIdx !== -1) closeTab(globalIdx);
													}}
													title="Close {tab.name}"
													aria-label="Close {tab.name}"
												>
													<Icon name="lucide:x" class="w-3 h-3" />
												</button>
											</div>
										{/each}
									</div>
									<div class="w-px h-4 bg-slate-200 dark:bg-slate-800 shrink-0"></div>
									<button
										type="button"
										class="flex items-center gap-1 px-2 h-7 pointer-coarse:h-9 rounded text-2xs text-slate-500 hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0 cursor-pointer font-medium"
										onclick={closeAllTabs}
										title="Close all tabs"
									>
										<Icon name="lucide:x" class="w-3.5 h-3.5" />
										<span class="hidden sm:inline">Close all</span>
									</button>
								</div>
							{/if}
						</div>

						<!-- The open object: how to look at it, a query to start from, and where it lives. -->
						{#if activeObject}
							{@const isRoutine = activeObject.type === 'function' || activeObject.type === 'procedure'}
							<div class="flex items-center justify-between gap-2 p-1 pr-2.5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shrink-0 min-w-0">
								<div class="flex items-center gap-1 min-w-0 md:shrink-0 overflow-x-auto no-scrollbar">
									{#if !isRoutine}
										{@render viewTab(activeView === 'data', 'lucide:table', 'Data', () => pickView('data'))}
									{/if}
									{@render viewTab(activeView === 'structure', 'lucide:layout-list', isRoutine ? 'Definition' : 'Structure', () => pickView('structure'))}
									{#if !isRoutine && canErd}
										{@render viewTab(activeView === 'er', 'lucide:network', 'ERD', () => pickView('er'))}
									{/if}
									{#if !isRoutine && templateKinds(activeConnection.driver).length > 0}
										<div class="w-px h-4 bg-slate-200 dark:bg-slate-800 shrink-0 mx-0.5"></div>
										<!-- The word is the statement it writes, not another "Query". -->
										<div class="flex items-center shrink-0 text-xs font-semibold text-violet-700 dark:text-violet-300">
											<button
												type="button"
												class="flex items-center gap-1.5 px-2.5 h-7 pointer-coarse:h-9 rounded-md hover:bg-violet-500/10 transition-colors"
												onclick={() => void openTemplate('select', activeObject)}
												title="Write a query for {activeObject.name}, starting at its condition"
											>
												<Icon name="lucide:square-pen" class="w-3.5 h-3.5" />
												<span>{activeConnection.driver === 'mongodb' ? 'Find' : 'SELECT'}</span>
											</button>
											{#if templateActions(activeObject).length > 1}
												<button
													type="button"
													class="flex items-center justify-center w-6 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md hover:bg-violet-500/10 transition-colors"
													onclick={(e) => openTemplateMenu(e, activeObject)}
													aria-haspopup="menu"
													aria-label="UPDATE, DELETE or INSERT for {activeObject.name}"
													title="UPDATE, DELETE, INSERT"
												>
													<Icon name="lucide:chevron-down" class="w-3 h-3" />
												</button>
											{/if}
										</div>
									{/if}
								</div>
								<!-- Not on a phone: its header already says this. -->
								<nav class="hidden md:flex items-center justify-end gap-1 min-w-0 overflow-hidden text-xs text-slate-500 dark:text-slate-400" aria-label="Location">
									<button
										type="button"
										class="flex items-center gap-1.5 min-w-0 hover:text-violet-600 dark:hover:text-violet-400 transition-colors"
										onclick={showOverview}
										title="Overview of {activeObject.database || scopeDb || activeConnection.name}"
									>
										<Icon name="lucide:database" class="w-3.5 h-3.5 text-slate-400 shrink-0" />
										<span class="truncate max-w-[140px]">{activeObject.database || scopeDb || activeConnection.name}</span>
									</button>
									{#if activeObject.schema}
										<Icon name="lucide:chevron-right" class="w-3 h-3 text-slate-300 dark:text-slate-600 shrink-0" />
										<span class="truncate max-w-[120px]">{activeObject.schema}</span>
									{/if}
									<Icon name="lucide:chevron-right" class="w-3 h-3 text-slate-300 dark:text-slate-600 shrink-0" />
									<Icon name={objectIcon(activeObject.type)} class="w-3.5 h-3.5 text-slate-400 shrink-0" />
									<span class="truncate max-w-[160px] font-semibold text-slate-700 dark:text-slate-200">{activeObject.name}</span>
								</nav>
							</div>
						{/if}

						<div class="flex-1 min-h-0 flex flex-col bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
							{#if activeView === 'overview'}
								{#if atConnectionScope}
									<ConnectionOverview connection={activeConnection} onOpenDatabase={openDatabase} />
								{:else}
									<!-- Env vars only inside a DATABASE: a URL built for a server
									     with none chosen would connect to the wrong place rather
									     than fail. -->
									<DatabaseOverview
										connection={activeConnection}
										database={scopeDb}
										onShowEnv={scopeDb ? () => openEnv(activeConnection.id, scopeDb) : undefined}
									/>
								{/if}
							{:else if activeView === 'query'}
								<QueryEditor
									connectionId={activeConnection.id}
									driver={activeConnection.driver}
									database={scopeDb}
								/>
							{:else if activeView === 'data' && activeObject}
								<DataGrid
									connectionId={activeConnection.id}
									driver={activeConnection.driver}
									objectName={activeObject.name}
									objectType={activeObject.type}
									database={activeObject.database}
									schema={activeObject.schema}
									filter={activeObject.filter ?? null}
								/>
							{:else if activeView === 'structure' && activeObject}
								<StructureManager
									connectionId={activeConnection.id}
									driver={activeConnection.driver}
									objectName={activeObject.name}
									database={activeObject.database}
									schema={activeObject.schema}
								/>
							{:else if activeView === 'er' && activeObject}
								<ErDiagram
									connectionId={activeConnection.id}
									database={scopeDb}
									tableName={activeObject.name}
								/>
							{:else if activeView === 'supabase'}
								<SupabasePanel connectionId={activeConnection.id} />
							{:else}
								<div class="flex-1 flex items-center justify-center text-slate-400 dark:text-slate-600">
									<div class="flex flex-col items-center gap-3 text-center px-6">
										<Icon name="lucide:table" class="w-10 h-10 opacity-40" />
										<div class="text-sm font-medium text-slate-500 dark:text-slate-400">Pick a table in the sidebar to see its rows.</div>
										{#if isMobile}
											<Button variant="outline" size="sm" onclick={() => (isMobileMenuOpen = true)}>Show {mobileHeader.sidebar.toLowerCase()}</Button>
										{/if}
									</div>
								</div>
							{/if}
						</div>

						<!--
							Whose database this is, and what the third party still allows.

							The same footer the Issues and Deployments surfaces carry, and for
							the same reason: once a panel is showing data that lives in someone
							else's service, "which account am I looking through" and "how much
							budget is left" stop being obvious from anything on screen. It sits
							on the MODAL rather than inside the Supabase tab, because the
							question is just as live while browsing a table — which is most of
							the time — and because a later provider gets it without a panel of
							its own. A hand-typed connection shows nothing: there is no third
							party to report.
						-->
						{#if thirdPartyFooter}
							<footer class="flex items-center gap-2 px-3 py-1.5 text-[0.7rem] text-slate-500 dark:text-slate-500 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0 min-w-0">
								<span class="flex items-center gap-1.5 shrink-0 min-w-0">
									<ProviderMark provider={thirdPartyFooter.provider} size="w-3.5 h-3.5" fallback="lucide:database" />
									{thirdPartyFooter.providerName}
									{#if thirdPartyFooter.owner}
										<span class="text-slate-400 dark:text-slate-600 truncate">· {thirdPartyFooter.owner}</span>
									{/if}
								</span>

								<span class="flex-1"></span>

								{#if thirdPartyFooter.rateLimit}
									<span class="flex items-center gap-1.5 min-w-0 truncate">
										<Icon name="lucide:gauge" class="w-3 h-3 shrink-0" />
										{thirdPartyFooter.rateLimit.remaining} of {thirdPartyFooter.rateLimit.limit} API requests left
										{#if thirdPartyFooter.rateLimit.resetAt}
											<span class="hidden sm:inline">· resets {new Date(thirdPartyFooter.rateLimit.resetAt).toLocaleTimeString()}</span>
										{/if}
									</span>
								{:else if thirdPartyFooter.note}
									<span class="truncate">{thirdPartyFooter.note}</span>
								{/if}
							</footer>
						{/if}
					</div>
				{:else}
					<div class="flex-1 min-h-0 p-3 flex flex-col">
						<div class="flex-1 flex items-center justify-center bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 text-slate-400 dark:text-slate-600">
							<div class="flex flex-col items-center gap-3 text-center px-6">
								<Icon name="lucide:database" class="w-10 h-10 opacity-40" />
								<div class="text-sm font-medium text-slate-500 dark:text-slate-400">Pick a connection to begin, or add one.</div>
								{#if isMobile}
									<Button variant="outline" size="sm" onclick={() => (isMobileMenuOpen = true)}>Show connections</Button>
								{/if}
							</div>
						</div>
					</div>
				{/if}
			</main>
		</div>
	{/snippet}
</Modal>

<Dialog
	bind:isOpen={renameOpen}
	onClose={() => (renameOpen = false)}
	title="Rename {kindName(renameTarget)}"
	type="info"
	bind:inputValue={renameValue}
	confirmText="Rename"
	onConfirm={doRename}
/>

<ConfirmDestructive
	bind:isOpen={confirmTruncate}
	title="Empty this {kindName(objectTarget)}?"
	message={`Remove every row from "${objectTarget?.name ?? ''}"? The ${kindName(objectTarget)} itself stays. This cannot be undone.`}
	confirmText="Empty"
	onConfirm={doTruncate}
	onClose={() => (confirmTruncate = false)}
/>

<ConfirmDestructive
	bind:isOpen={confirmDrop}
	title="Drop this {kindName(objectTarget)}?"
	message={`Permanently drop "${objectTarget?.name ?? ''}"${objectTarget?.type === 'view' ? '' : ' and every row in it'}? This cannot be undone.`}
	confirmText="Drop"
	onConfirm={doDrop}
	onClose={() => (confirmDrop = false)}
/>

<ConfirmDestructive
	bind:isOpen={confirmReset}
	title="Empty and reset IDs?"
	message={`Remove every row from "${objectTarget?.name ?? ''}" and start its auto-increment IDs again from 1? This cannot be undone.`}
	confirmText="Empty and reset"
	onConfirm={doReset}
	onClose={() => (confirmReset = false)}
/>

<ConfirmDestructive
	bind:isOpen={confirmFlushDatabase}
	title="Delete every key?"
	message={`Delete every key in this Redis database (FLUSHDB)? This cannot be undone.`}
	confirmText="Delete every key"
	onConfirm={doFlushDatabase}
	onClose={() => (confirmFlushDatabase = false)}
/>

<ConfirmTyped
	bind:isOpen={confirmEmptyDatabase}
	title="Empty database?"
	message={`This deletes all rows from every table in "${dbActionTarget?.name ?? ''}". The schema is kept, but the data cannot be recovered.`}
	expected={dbActionTarget?.name ?? ''}
	confirmText="Empty database"
	onConfirm={doEmptyDatabase}
	onClose={() => (confirmEmptyDatabase = false)}
/>

<ConfirmTyped
	bind:isOpen={confirmDropDatabase}
	title="Drop database?"
	message={`This permanently drops the database "${dbActionTarget?.name ?? ''}" and everything in it. This cannot be undone.`}
	expected={dbActionTarget?.name ?? ''}
	confirmText="Drop database"
	onConfirm={doDropDatabase}
	onClose={() => (confirmDropDatabase = false)}
/>

<Dialog
	bind:isOpen={renameDbOpen}
	onClose={() => (renameDbOpen = false)}
	title="Rename database"
	type="info"
	bind:inputValue={renameDbValue}
	confirmText="Rename"
	onConfirm={doRenameDatabase}
/>

{#if activeConnection}
	<Modal
		bind:isOpen={duplicateOpen}
		onClose={() => (duplicateOpen = false)}
		title="Duplicate {duplicateSource?.name ?? ''}"
		size="md"
	>
		{#snippet children()}
			<div class="space-y-3">
				<div>
					<label for="dup-name" class="text-xs font-medium text-slate-700 dark:text-slate-300">New name</label>
					<input
						id="dup-name"
						type="text"
						class="w-full mt-1 px-2 py-1.5 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded focus:outline-none focus:border-violet-500"
						bind:value={duplicateName}
					/>
				</div>
				<label class="inline-flex items-center gap-1.5 text-sm cursor-pointer">
					<Checkbox bind:checked={duplicateWithData} ariaLabel="Copy the rows too" /> Copy the rows too
				</label>
			</div>
		{/snippet}
		{#snippet footer()}
			<Button variant="outline" size="sm" onclick={() => (duplicateOpen = false)}>Cancel</Button>
			<Button variant="primary" size="sm" onclick={doDuplicate} disabled={!duplicateName.trim()}>Duplicate</Button>
		{/snippet}
	</Modal>
{/if}

{#if activeConnection}
	<TableDesigner
		bind:isOpen={createTableOpen}
		driver={activeConnection.driver}
		mode="create-table"
		onSubmit={doCreateTable}
		onClose={() => (createTableOpen = false)}
	/>
	<ExportModal
		bind:isOpen={exportOpen}
		connectionId={activeConnection.id}
		driver={activeConnection.driver}
		database={scopeDb}
		initialSelection={exportPreselect}
		onClose={() => (exportOpen = false)}
	/>
	<ImportModal
		bind:isOpen={importOpen}
		connectionId={activeConnection.id}
		driver={activeConnection.driver}
		database={scopeDb}
		onClose={() => (importOpen = false)}
		onImported={() => {
			dbClientStore.requestSchemaReload();
			dbClientStore.touchData();
		}}
	/>
{/if}

<Modal
	bind:isOpen={createViewOpen}
	onClose={() => (createViewOpen = false)}
	title="Create view"
	size="lg"
>
	{#snippet children()}
		<div class="space-y-3 flex flex-col h-[min(500px,70dvh)]">
			<div class="shrink-0">
				<label for="view-name" class="text-xs font-medium text-slate-700 dark:text-slate-300">View name</label>
				<input
					id="view-name"
					type="text"
					placeholder="active_users"
					class="w-full mt-1 px-2 py-1.5 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded focus:outline-none focus:border-violet-500"
					bind:value={createViewName}
				/>
			</div>
			<div class="flex-1 flex flex-col min-h-0">
				<span class="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">SELECT that defines the view</span>
				<div class="flex-1 min-h-0 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
					<MonacoCodeEditor bind:value={createViewQuery} language="sql" />
				</div>
			</div>
			{#if createViewError}
				<div class="text-xs text-red-600 dark:text-red-400 max-h-24 overflow-y-auto bg-red-500/10 p-2 rounded border border-red-500/20">{createViewError}</div>
			{/if}
		</div>
	{/snippet}
	{#snippet footer()}
		<Button variant="outline" size="sm" onclick={() => (createViewOpen = false)}>Cancel</Button>
		<Button variant="primary" size="sm" onclick={doCreateView} disabled={!createViewName.trim() || !createViewQuery.trim() || createViewSaving}>
			{createViewSaving ? 'Creating…' : 'Create'}
		</Button>
	{/snippet}
</Modal>

{#if activeConnection}
	<Modal
		bind:isOpen={createRoutineOpen}
		onClose={() => (createRoutineOpen = false)}
		title={createRoutineType === 'function' ? 'Create function' : 'Create procedure'}
		size="lg"
	>
		{#snippet children()}
			<div class="space-y-3 flex flex-col h-[min(500px,70dvh)]">
				<div class="flex-1 flex flex-col min-h-0">
					<span class="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">Definition</span>
					<div class="flex-1 min-h-0 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
						<MonacoCodeEditor bind:value={createRoutineQuery} language="sql" />
					</div>
				</div>
				{#if createRoutineError}
					<div class="text-xs text-red-600 dark:text-red-400 max-h-24 overflow-y-auto bg-red-500/10 p-2 rounded border border-red-500/20">{createRoutineError}</div>
				{/if}
			</div>
		{/snippet}
		{#snippet footer()}
			<Button variant="outline" size="sm" onclick={() => (createRoutineOpen = false)}>Cancel</Button>
			<Button variant="primary" size="sm" onclick={doCreateRoutine} disabled={!createRoutineQuery.trim() || createRoutineSaving}>
				{#if createRoutineSaving}
					<Icon name="lucide:loader" class="w-4 h-4 animate-spin mr-1.5" />
					Saving…
				{:else}
					Create
				{/if}
			</Button>
		{/snippet}
	</Modal>
{/if}

<EnvVarsModal
	bind:isOpen={envOpen}
	connectionId={envConnectionId}
	database={envDatabase}
	onClose={() => {
		envOpen = false;
		envConnectionId = null;
		envDatabase = null;
	}}
/>
