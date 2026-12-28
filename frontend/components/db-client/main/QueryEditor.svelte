<!--
  The query editor of one connection: tabs of queries, the result of the one
  in front, and the history and saved queries beside them.

  Anything that brings a query in — a shortcut from a table, a past query, a
  saved one — opens in a tab of its own, so the query being written is never
  replaced. Each tab keeps its own editor model, and with it its own undo.
-->
<script lang="ts">
	import type { editor as MonacoEditor } from 'monaco-editor';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import MonacoCodeEditor from '$frontend/components/common/editor/MonacoCodeEditor.svelte';
	import ConfirmDestructive from '$frontend/components/common/overlay/ConfirmDestructive.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import ResultPanel from './ResultPanel.svelte';
	import QueryLibrary from './QueryLibrary.svelte';
	import { dbClientStore, type DbClientQueryTab } from '$frontend/stores/features/db-client.svelte';
	import { openRowMenu, rowContextMenu, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
	import { showError, showSuccess } from '$frontend/stores/ui/notification.svelte';
	import { debug } from '$shared/utils/logger';
	import { classifyQuery, languageForDriver, type QueryClass } from './classify';
	import { changesEveryRow, SQL_DRIVERS } from './query-templates';
	import { splitSqlStatements } from '$shared/utils/db-client/split-sql';
	import type { DbDriver } from '$shared/types/db-client';

	interface Props {
		connectionId: string;
		driver: DbDriver;
		database?: string;
	}

	const { connectionId, driver, database }: Props = $props();

	const LIBRARY_KEY = 'clopen::db-client::library-open';

	const view = $derived(dbClientStore.getView(connectionId));
	const tabs = $derived(view.queryTabs);
	const tab = $derived<DbClientQueryTab>(dbClientStore.getActiveQueryTab(connectionId));
	const queryText = $derived(tab.text);

	let confirmOpen = $state(false);
	let pendingClass = $state<QueryClass>('unknown');
	let pendingBatch = $state(false);
	let pendingEveryRow = $state(false);
	let confirmClearOpen = $state(false);
	let queryToExecute = $state('');
	let pendingStatementsCount = $state(0);
	let pendingTabId = $state('');
	let editorComponent = $state<{ getEditor: () => MonacoEditor.IStandaloneCodeEditor | undefined } | null>(null);

	let saveOpen = $state(false);
	let saveName = $state('');
	let saveAsNew = $state(false);
	let renameOpen = $state(false);
	let renameValue = $state('');
	let renameTabId = $state('');

	let libraryOpen = $state(readLibraryOpen());

	let editorRatio = $state(0.4);
	let containerEl = $state<HTMLDivElement | null>(null);
	let isDragging = $state(false);

	const language = $derived(languageForDriver(driver));
	const isSqlDriver = $derived(SQL_DRIVERS.includes(driver));
	const canExplain = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite');

	function readLibraryOpen(): boolean {
		try {
			return localStorage.getItem(LIBRARY_KEY) === '1';
		} catch {
			return false;
		}
	}

	function toggleLibrary(): void {
		libraryOpen = !libraryOpen;
		try {
			localStorage.setItem(LIBRARY_KEY, libraryOpen ? '1' : '0');
		} catch {
			// Not remembered; harmless.
		}
	}

	function errorText(e: unknown): string {
		return e instanceof Error ? e.message : String(e);
	}

	function onChange(value: string): void {
		dbClientStore.setQueryText(connectionId, value, tab.id);
	}

	/** Put the cursor where a freshly opened template asked for it, and focus. */
	function onEditorMount(editor: MonacoEditor.IStandaloneCodeEditor): void {
		const offset = dbClientStore.takePendingCursor(tab.id);
		if (offset === undefined) return;
		const model = editor.getModel();
		if (!model) return;
		const position = model.getPositionAt(offset);
		editor.setPosition(position);
		editor.revealPositionInCenterIfOutsideViewport(position);
		editor.focus();
	}

	/** The selection when there is one, else the whole tab. */
	function targetQuery(): string {
		const editor = editorComponent?.getEditor();
		const selection = editor?.getSelection();
		if (editor && selection) {
			const selected = editor.getModel()?.getValueInRange(selection);
			if (selected && selected.trim()) return selected;
		}
		return queryText;
	}

	async function execute(tabId: string, kind: 'read' | 'write' | 'batch', query: string): Promise<void> {
		const q = query.trim();
		if (!q) return;
		dbClientStore.setQueryOutcome(connectionId, tabId, { running: true, error: null, explained: false });
		try {
			const out =
				kind === 'read'
					? await dbClientStore.executeRead(connectionId, q, { database })
					: kind === 'write'
						? await dbClientStore.executeWrite(connectionId, q, { database })
						: await dbClientStore.executeBatch(connectionId, q, { database });
			dbClientStore.setQueryOutcome(connectionId, tabId, { result: out, error: null });
			// A write may have changed what an open grid or the sidebar shows.
			if (kind !== 'read') {
				dbClientStore.touchData();
				if (classifyQuery(driver, q) === 'ddl' || kind === 'batch') dbClientStore.requestSchemaReload();
			}
		} catch (e) {
			dbClientStore.setQueryOutcome(connectionId, tabId, { result: null, error: errorText(e) });
		} finally {
			dbClientStore.setQueryOutcome(connectionId, tabId, { running: false });
		}
	}

	function run(): void {
		if (tab.running) return;
		const query = targetQuery();
		const trimmed = query.trim();
		if (!trimmed) return;

		const statements = isSqlDriver
			? splitSqlStatements(query, { splitOnBlankLine: driver === 'mssql' })
			: [trimmed];
		const isMulti = statements.length > 1;
		const classes = statements.map((s) => classifyQuery(driver, s));
		const destructive = classes.some((c) => c === 'write' || c === 'ddl');

		pendingTabId = tab.id;
		pendingBatch = isMulti;
		pendingStatementsCount = statements.length;
		pendingEveryRow = isSqlDriver && statements.some((s) => changesEveryRow(s));
		pendingClass = isMulti ? (classes.includes('ddl') ? 'ddl' : 'write') : classifyQuery(driver, query);
		queryToExecute = query;

		if (destructive) {
			confirmOpen = true;
			return;
		}
		void execute(tab.id, isMulti ? 'batch' : 'read', query);
	}

	function confirmRun(): void {
		if (pendingBatch) void execute(pendingTabId, 'batch', queryToExecute);
		else void execute(pendingTabId, pendingClass === 'read' ? 'read' : 'write', queryToExecute);
	}

	async function explain(): Promise<void> {
		if (!canExplain || tab.running) return;
		const query = targetQuery().trim();
		if (!query) return;
		const statements = splitSqlStatements(query, { splitOnBlankLine: false });
		if (statements.length > 1) {
			showError('Explain one statement at a time', 'Select the statement to explain, then press Explain.');
			return;
		}
		const tabId = tab.id;
		dbClientStore.setQueryOutcome(connectionId, tabId, { running: true, error: null });
		try {
			const plan = await dbClientStore.explain(connectionId, statements[0] ?? query, { database });
			dbClientStore.setQueryOutcome(connectionId, tabId, { result: plan, error: null, explained: true });
		} catch (e) {
			dbClientStore.setQueryOutcome(connectionId, tabId, { result: null, error: errorText(e), explained: false });
		} finally {
			dbClientStore.setQueryOutcome(connectionId, tabId, { running: false });
		}
	}

	async function cancel(): Promise<void> {
		try {
			await dbClientStore.cancel(connectionId);
		} catch (e) {
			debug.warn('db-client', 'cancel failed:', e);
		}
		dbClientStore.setQueryOutcome(connectionId, tab.id, { running: false });
	}

	function clearEditor(): void {
		dbClientStore.setQueryText(connectionId, '', tab.id);
		dbClientStore.setQueryOutcome(connectionId, tab.id, { result: null, error: null, explained: false });
	}

	function requestClear(): void {
		if (queryText.trim()) confirmClearOpen = true;
		else clearEditor();
	}

	// ── Tabs ─────────────────────────────────────────────────────────────

	function newTab(): void {
		dbClientStore.openQueryTab(connectionId, { cursor: 0 });
	}

	function openFromLibrary(query: string, title?: string, savedId?: string): void {
		// The saved query already open stays a single tab.
		const existing = savedId ? tabs.find((t) => t.savedId === savedId) : undefined;
		if (existing) {
			dbClientStore.setActiveQueryTab(connectionId, existing.id);
		} else {
			dbClientStore.openQueryTab(connectionId, { text: query, title, cursor: query.length, savedId: savedId ?? null });
		}
		// On a phone the library covers the editor; opening something closes it.
		if (window.matchMedia('(max-width: 767px)').matches) libraryOpen = false;
	}

	function tabActions(target: DbClientQueryTab): RowActionEntry[] {
		return [
			{
				id: 'rename',
				label: 'Rename tab…',
				icon: 'lucide:pencil',
				run: () => {
					renameTabId = target.id;
					renameValue = target.title;
					renameOpen = true;
				}
			},
			{ id: 'duplicate', label: 'Duplicate tab', icon: 'lucide:copy-plus', run: () => dbClientStore.openQueryTab(connectionId, { text: target.text, title: `${target.title} copy` }) },
			{ separator: true },
			{ id: 'close', label: 'Close tab', icon: 'lucide:x', run: () => dbClientStore.closeQueryTab(connectionId, target.id) },
			{ id: 'close-others', label: 'Close other tabs', icon: 'lucide:x', disabled: tabs.length < 2, run: () => dbClientStore.closeOtherQueryTabs(connectionId, target.id) }
		];
	}

	function doRenameTab(): void {
		const target = tabs.find((t) => t.id === renameTabId);
		const name = renameValue.trim();
		if (!target || !name) return;
		dbClientStore.renameQueryTab(connectionId, target.id, name);
		// A tab that IS a saved query renames the saved query with it.
		if (target.savedId) {
			void dbClientStore.updateSavedQuery(connectionId, target.savedId, { name }).catch((e) => showError('Could not rename the saved query', errorText(e)));
		}
	}

	// ── Saving ───────────────────────────────────────────────────────────

	async function save(asNew = false): Promise<void> {
		if (!queryText.trim()) return;
		if (tab.savedId && !asNew) {
			try {
				await dbClientStore.updateSavedQuery(connectionId, tab.savedId, { query: queryText });
				showSuccess('Saved', `"${tab.title}" was updated.`);
			} catch (e) {
				showError('Could not save', errorText(e));
			}
			return;
		}
		saveAsNew = asNew;
		saveName = /^Query \d+$/.test(tab.title) ? '' : tab.title;
		saveOpen = true;
	}

	async function doSave(): Promise<void> {
		const name = saveName.trim();
		if (!name) return;
		try {
			const saved = await dbClientStore.createSavedQuery(connectionId, name, queryText);
			dbClientStore.linkQueryTab(connectionId, tab.id, saved.id, saved.name);
			showSuccess('Saved', `"${saved.name}" is in Saved queries.`);
		} catch (e) {
			showError('Could not save', errorText(e));
		}
	}

	function openSaveMenu(event: MouseEvent): void {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(
			[
				{ id: 'save', label: tab.savedId ? `Update "${tab.title}"` : 'Save…', icon: 'lucide:save', run: () => void save() },
				{ id: 'save-as', label: 'Save as a new query…', icon: 'lucide:bookmark-plus', disabled: !tab.savedId, run: () => void save(true) }
			],
			'Save query',
			rect.left,
			rect.bottom + 4
		);
	}

	function handleKeydown(e: KeyboardEvent): void {
		const meta = e.metaKey || e.ctrlKey;
		if (meta && e.key === 'Enter') {
			e.preventDefault();
			run();
		} else if (e.key === 'Escape' && tab.running) {
			e.preventDefault();
			void cancel();
		} else if (meta && (e.key === 's' || e.key === 'S')) {
			e.preventDefault();
			void save();
		}
	}

	// ── Resizing editor / result ─────────────────────────────────────────

	function startResize(e: PointerEvent): void {
		if (!containerEl) return;
		isDragging = true;
		(e.target as HTMLElement).setPointerCapture(e.pointerId);
		e.preventDefault();
	}

	function moveResize(e: PointerEvent): void {
		if (!isDragging || !containerEl) return;
		const rect = containerEl.getBoundingClientRect();
		editorRatio = Math.min(0.85, Math.max(0.15, (e.clientY - rect.top) / rect.height));
	}

	function endResize(e: PointerEvent): void {
		if (!isDragging) return;
		isDragging = false;
		(e.target as HTMLElement).releasePointerCapture(e.pointerId);
	}

	function resizeKey(e: KeyboardEvent): void {
		if (e.key === 'ArrowUp') {
			e.preventDefault();
			editorRatio = Math.max(0.15, editorRatio - 0.05);
		} else if (e.key === 'ArrowDown') {
			e.preventDefault();
			editorRatio = Math.min(0.85, editorRatio + 0.05);
		}
	}

	const toolButton =
		'flex items-center gap-1.5 h-7 pointer-coarse:h-9 px-2.5 rounded-md text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0';
	const plainTool = `${toolButton} text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800`;
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="relative flex h-full min-h-0">
	<div class="flex-1 min-w-0 flex flex-col">
		<!-- Query tabs -->
		<div class="flex items-center gap-1 px-1.5 pt-1.5 border-b border-slate-200 dark:border-slate-800 shrink-0 min-w-0">
			<div class="flex-1 flex items-end gap-0.5 overflow-x-auto no-scrollbar min-w-0" role="tablist" aria-label="Query tabs">
				{#each tabs as item (item.id)}
					{@const active = item.id === tab.id}
					<div
						class="group flex items-center h-8 pointer-coarse:h-10 pl-2.5 pr-1 gap-1 rounded-t-md border border-b-0 shrink-0 max-w-[200px] transition-colors {active
							? 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-violet-700 dark:text-violet-300'
							: 'bg-transparent border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
						role="presentation"
						oncontextmenu={(e) => rowContextMenu(e, tabActions(item), item.title)}
					>
						<button
							type="button"
							role="tab"
							aria-selected={active}
							class="flex items-center gap-1.5 min-w-0 text-xs font-semibold bg-transparent border-none cursor-pointer"
							onclick={() => dbClientStore.setActiveQueryTab(connectionId, item.id)}
							ondblclick={() => {
								renameTabId = item.id;
								renameValue = item.title;
								renameOpen = true;
							}}
							title={item.savedId ? `${item.title} (saved query)` : item.title}
						>
							{#if item.running}
								<Icon name="lucide:loader" class="w-3 h-3 animate-spin shrink-0" />
							{:else if item.savedId}
								<Icon name="lucide:bookmark" class="w-3 h-3 shrink-0 text-violet-500" />
							{/if}
							<span class="truncate">{item.title}</span>
						</button>
						<button
							type="button"
							class="relative flex items-center justify-center w-5 h-5 pointer-coarse:w-7 pointer-coarse:h-7 rounded text-slate-400 hover:text-red-500 hover:bg-red-500/10 shrink-0"
							onclick={() => dbClientStore.closeQueryTab(connectionId, item.id)}
							aria-label="Close {item.title}"
							title="Close tab"
						>
							<Icon name="lucide:x" class="w-3 h-3" />
						</button>
					</div>
				{/each}
			</div>
			<button
				type="button"
				class="relative flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-500 hover:text-violet-600 hover:bg-violet-500/10 shrink-0 mb-0.5"
				onclick={newTab}
				aria-label="New query tab"
				title="New query tab"
			>
				<Icon name="lucide:plus" class="w-4 h-4" />
			</button>
		</div>

		<!-- What can be done with the query in front -->
		<div class="flex items-center gap-1 px-2 py-1.5 border-b border-slate-200 dark:border-slate-800 shrink-0 flex-wrap">
			{#if tab.running}
				<button type="button" class="{toolButton} bg-red-600 hover:bg-red-700 text-white font-semibold" onclick={cancel} title="Stop (Esc)">
					<Icon name="lucide:square" class="w-3.5 h-3.5" /> Stop
				</button>
			{:else}
				<button
					type="button"
					class="{toolButton} bg-violet-600 hover:bg-violet-700 text-white font-semibold"
					onclick={run}
					disabled={!queryText.trim()}
					title="Run the query, or just the selected part (Ctrl/Cmd+Enter)"
				>
					<Icon name="lucide:play" class="w-3.5 h-3.5" /> Run
				</button>
			{/if}
			{#if canExplain}
				<button
					type="button"
					class={plainTool}
					onclick={explain}
					disabled={!queryText.trim() || tab.running}
					title="Show how the database would run this query, without running it"
				>
					<Icon name="lucide:route" class="w-3.5 h-3.5" /> Explain
				</button>
			{/if}
			<div class="flex items-center">
				<button
					type="button"
					class="{plainTool} rounded-r-none pr-1.5"
					onclick={() => void save()}
					disabled={!queryText.trim()}
					title={tab.savedId ? `Update the saved query "${tab.title}" (Ctrl/Cmd+S)` : 'Keep this query under a name (Ctrl/Cmd+S)'}
				>
					<Icon name="lucide:save" class="w-3.5 h-3.5" /> Save
				</button>
				<button
					type="button"
					class="{plainTool} rounded-l-none px-1"
					onclick={openSaveMenu}
					disabled={!queryText.trim()}
					title="More ways to save"
					aria-label="More ways to save"
					aria-haspopup="menu"
				>
					<Icon name="lucide:chevron-down" class="w-3 h-3" />
				</button>
			</div>
			<button type="button" class={plainTool} onclick={requestClear} disabled={!queryText.trim() && !tab.result && !tab.error} title="Empty this tab">
				<Icon name="lucide:eraser" class="w-3.5 h-3.5" /> <span class="hidden sm:inline">Clear</span>
			</button>
			<div class="flex-1"></div>
			<button
				type="button"
				class="{plainTool} {libraryOpen ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300' : ''}"
				onclick={toggleLibrary}
				aria-pressed={libraryOpen}
				title="Past and saved queries"
			>
				<Icon name="lucide:history" class="w-3.5 h-3.5" />
				<span>History</span>
			</button>
		</div>

		<div bind:this={containerEl} class="flex-1 min-h-0 flex flex-col {isDragging ? 'select-none cursor-row-resize' : ''}">
			<div class="min-h-[80px] overflow-hidden flex flex-col" style="flex: {editorRatio} 1 0;">
				{#key tab.id}
					<MonacoCodeEditor
						bind:this={editorComponent}
						value={queryText}
						{language}
						path={`db-client/queries/${connectionId}/${tab.id}`}
						disableMouseWheelZoom={true}
						{onChange}
						{onEditorMount}
					/>
				{/key}
			</div>
			<button
				type="button"
				aria-label="Resize editor and result"
				tabindex="0"
				class="shrink-0 relative z-10 flex items-center justify-center h-3 pointer-coarse:h-5 w-full cursor-row-resize transition-colors duration-150 focus:outline-none touch-none {isDragging ? 'bg-violet-500/10' : 'hover:bg-violet-500/5'}"
				onpointerdown={startResize}
				onpointermove={moveResize}
				onpointerup={endResize}
				onpointercancel={endResize}
				onkeydown={resizeKey}
			>
				<div class="h-0.5 w-12 rounded transition-all duration-150 {isDragging ? 'bg-violet-600 scale-110' : 'bg-violet-500/30'}"></div>
			</button>
			<div class="min-h-[80px] overflow-hidden flex flex-col" style="flex: {1 - editorRatio} 1 0;">
				<ResultPanel
					result={tab.result}
					error={tab.error}
					running={tab.running}
					query={queryText}
					source={[driver, database].filter(Boolean).join(' · ')}
					label={tab.explained ? 'Query plan' : 'Result 1'}
				/>
			</div>
		</div>
	</div>

	{#if libraryOpen}
		<!-- Beside the editor on a wide screen; over it on a phone. -->
		<div class="absolute inset-0 z-20 md:static md:z-auto md:w-72 md:shrink-0 md:border-l border-slate-200 dark:border-slate-800">
			<QueryLibrary {connectionId} onOpen={openFromLibrary} onClose={toggleLibrary} />
		</div>
	{/if}
</div>

<ConfirmDestructive
	bind:isOpen={confirmOpen}
	title={pendingEveryRow
		? 'This changes every row'
		: pendingBatch
			? `Run ${pendingStatementsCount} statements?`
			: pendingClass === 'ddl'
				? 'Change the database structure?'
				: 'Change data?'}
	message={pendingEveryRow
		? 'An UPDATE or DELETE here has no WHERE, so it applies to every row of its table. Add a WHERE to limit it, or run it if that is what you mean. This cannot be undone.'
		: pendingBatch
			? `These ${pendingStatementsCount} statements include ${pendingClass === 'ddl' ? 'structure (DDL)' : 'data'} changes.${isSqlDriver ? ' They run in one transaction where the database supports it, so a failure undoes them all.' : ''}`
			: pendingClass === 'ddl'
				? 'This statement changes tables, columns or other structure. It cannot be undone.'
				: 'This statement writes to the database. It cannot be undone.'}
	confirmText="Run"
	onConfirm={confirmRun}
	onClose={() => (confirmOpen = false)}
/>

<ConfirmDestructive
	bind:isOpen={confirmClearOpen}
	title="Empty this tab?"
	message="Remove the query and its result from this tab. The tab stays open."
	confirmText="Clear"
	onConfirm={() => {
		clearEditor();
		confirmClearOpen = false;
	}}
	onClose={() => (confirmClearOpen = false)}
/>

<Dialog
	bind:isOpen={saveOpen}
	onClose={() => (saveOpen = false)}
	title={saveAsNew ? 'Save as a new query' : 'Save query'}
	message="A name to find it by later, in History → Saved."
	type="info"
	bind:inputValue={saveName}
	inputPlaceholder="e.g. Active users this month"
	confirmText="Save"
	onConfirm={doSave}
/>

<Dialog
	bind:isOpen={renameOpen}
	onClose={() => (renameOpen = false)}
	title="Rename tab"
	type="info"
	bind:inputValue={renameValue}
	confirmText="Rename"
	onConfirm={doRenameTab}
/>
