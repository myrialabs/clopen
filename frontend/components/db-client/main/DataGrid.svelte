<!--
  The rows of one table, collection or key space.

  Filtering comes three ways (see grid-filter.ts): Search for someone who just
  wants to find a value, WHERE for someone who writes SQL and wants nothing
  but the condition, and Builder for the column / operator / value rows.

  Every cell and row has its actions in the shared row menu — right-click, a
  long-press, or the ⋯ at the start of the row — so nothing here depends on
  hovering. On a touchscreen a tap on a cell opens it in the viewer, where it
  can also be edited; double-click editing stays for the mouse.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ConfirmDestructive from '$frontend/components/common/overlay/ConfirmDestructive.svelte';
	import CellViewer from '../shared/CellViewer.svelte';
	import RowForm from '../shared/RowForm.svelte';
	import Checkbox from '../shared/Checkbox.svelte';
	import NullValue from '../shared/NullValue.svelte';
	import PanelLoader from '../shared/PanelLoader.svelte';
	import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
	import { openRowMenu, rowContextMenu, type RowAction, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
	import { showError, showInfo, showSuccess, showWarning } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { debug } from '$shared/utils/logger';
	import { buildXlsx, downloadFile, toCsv, toTsv } from './export-utils';
	import {
		builderWhere,
		insertStatement,
		LIST_OPS,
		mongoFilter,
		NO_FILTER,
		operatorsFor,
		rawWhere,
		searchWhere,
		sqlLiteral,
		VALUELESS_OPS,
		type FilterCondition,
		type FilterMode,
		type Operator,
		type WhereClause
	} from './grid-filter';
	import { looksGenerated, quoteIdent } from './query-templates';
	import type {
		DbClientObjectColumn,
		DbClientObjectDetails,
		DbClientQueryResult,
		DbClientSchemaNodeType,
		DbDriver
	} from '$shared/types/db-client';

	interface Props {
		connectionId: string;
		driver: DbDriver;
		objectName: string;
		objectType?: DbClientSchemaNodeType;
		database?: string;
		schema?: string;
		/** Pre-applied filter (foreign-key jump / history replay). */
		filter?: { column: string; op: string; value: string } | null;
	}

	const { connectionId, driver, objectName, objectType = 'table', database, schema, filter = null }: Props = $props();

	type SortDir = 'asc' | 'desc' | null;

	/** What the grid is filtered by right now — the inputs may hold an unapplied edit. */
	interface AppliedFilter {
		mode: FilterMode;
		search: string;
		where: string;
		conditions: FilterCondition[];
		/** Mongo filter document / Redis key pattern. */
		text: string;
	}

	const MODE_KEY = 'clopen::db-client::filter-mode';
	const EXPORT_ROW_CAP = 100_000;
	const EXPORT_PAGE = 1000;
	const isTouch = typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;

	function storedMode(): FilterMode {
		try {
			const value = localStorage.getItem(MODE_KEY);
			if (value === 'search' || value === 'where' || value === 'builder') return value;
		} catch {
			// Storage unavailable: the default below.
		}
		return 'where';
	}

	let result = $state<DbClientQueryResult | null>(null);
	let details = $state<DbClientObjectDetails | null>(null);
	let loading = $state(false);
	let error = $state<string | null>(null);
	let filterError = $state<string | null>(null);
	let page = $state(0);
	let totalRows = $state<number | null>(null);
	let countLoading = $state(false);
	const pageSize = 100;

	let editing = $state<{ rowIdx: number; col: string } | null>(null);
	let editValue = $state('');
	let pendingChanges = $state<Map<string, Record<string, unknown>>>(new Map());
	let editInputEl = $state<HTMLTextAreaElement | null>(null);

	let selected = $state<Set<number>>(new Set());
	let confirmDelete = $state(false);

	let rowFormOpen = $state(false);
	let rowFormMode = $state<'insert' | 'duplicate' | 'edit'>('insert');
	let rowFormInitial = $state<Record<string, unknown>>({});
	let rowFormIndex = $state(-1);

	let cellOpen = $state(false);
	let cellColumn = $state('');
	let cellValue = $state<unknown>(null);
	let cellRowIdx = $state(-1);

	let mode = $state<FilterMode>(storedMode());
	let searchText = $state('');
	let whereText = $state('');
	let conditions = $state<FilterCondition[]>([]);
	let filterText = $state('');
	let applied = $state<AppliedFilter>({ mode: 'where', search: '', where: '', conditions: [], text: '' });

	let sortColumn = $state<string | null>(null);
	let sortDir = $state<SortDir>(null);
	let exporting = $state(false);

	const isSqlGrid = $derived(driver === 'mysql' || driver === 'postgres' || driver === 'sqlite' || driver === 'mssql');
	const isTabular = $derived(isSqlGrid);
	const operators = $derived<Operator[]>(operatorsFor(driver));
	const fkMap = $derived(new Map((details?.foreignKeys ?? []).map((fk) => [fk.column, fk])));
	const gridColumns = $derived(
		result && result.columns && result.columns.length > 0
			? result.columns
			: details && details.columns
				? details.columns.map((c) => ({ name: c.name, type: c.type }))
				: []
	);
	const pkColumns = $derived<DbClientObjectColumn[]>((details?.columns ?? []).filter((c) => c.isPrimary));
	const hasPk = $derived(pkColumns.length > 0 && objectType !== 'view');
	const canWrite = $derived(objectType !== 'view');

	const cellFk = $derived(cellColumn ? (fkMap.get(cellColumn) ?? null) : null);
	const cellNullable = $derived((details?.columns ?? []).find((c) => c.name === cellColumn)?.nullable ?? false);

	const rangeStart = $derived(result && (result.rows?.length ?? 0) > 0 ? page * pageSize + 1 : 0);
	const rangeEnd = $derived(result ? page * pageSize + (result.rows?.length ?? 0) : 0);
	const hasNext = $derived(result ? (result.rows?.length ?? 0) === pageSize : false);
	const totalPages = $derived(totalRows !== null ? Math.max(1, Math.ceil(totalRows / pageSize)) : null);

	const isFiltered = $derived(
		isSqlGrid
			? (applied.mode === 'search' && !!applied.search.trim()) ||
				(applied.mode === 'where' && !!applied.where.trim()) ||
				(applied.mode === 'builder' && applied.conditions.length > 0)
			: !!applied.text.trim()
	);

	function errorText(e: unknown): string {
		return e instanceof Error ? e.message : String(e);
	}

	async function copy(text: string, what: string): Promise<void> {
		if (await copyText(text)) showInfo('Copied', `${what} copied to the clipboard.`, 2500);
		else showError('Copy failed', 'The clipboard is not available here.');
	}

	// ── Building the query ───────────────────────────────────────────────

	/** The WHERE for the applied filter. Throws with a message for the user when it cannot be built. */
	function currentWhere(): WhereClause {
		if (!isSqlGrid) return NO_FILTER;
		switch (applied.mode) {
			case 'search':
				return searchWhere(driver, gridColumnNames(), applied.search);
			case 'where':
				return rawWhere(applied.where);
			case 'builder':
				return builderWhere(driver, applied.conditions);
		}
	}

	function gridColumnNames(): string[] {
		return (details?.columns ?? []).map((c) => c.name);
	}

	function qualified(): string {
		return schema ? `${quoteIdent(driver, schema)}.${quoteIdent(driver, objectName)}` : quoteIdent(driver, objectName);
	}

	function buildSelect(pageIndex: number, size: number): { sql: string; params: unknown[] } {
		if (driver === 'mongodb') {
			return {
				sql: JSON.stringify({ collection: objectName, op: 'find', args: [mongoFilter(applied.text), { limit: size, skip: pageIndex * size }] }),
				params: []
			};
		}
		if (driver === 'redis') {
			const pattern = applied.text.trim() || '*';
			return { sql: JSON.stringify(['SCAN', String(pageIndex * size), 'MATCH', pattern, 'COUNT', String(size)]), params: [] };
		}
		const where = currentWhere();
		const offset = pageIndex * size;
		if (driver === 'mssql') {
			if (offset === 0 && !sortColumn) return { sql: `SELECT TOP ${size} * FROM ${qualified()}${where.sql}`, params: where.params };
			const orderBy = sortColumn && sortDir ? ` ORDER BY ${quoteIdent(driver, sortColumn)} ${sortDir.toUpperCase()}` : ' ORDER BY (SELECT NULL)';
			return { sql: `SELECT * FROM ${qualified()}${where.sql}${orderBy} OFFSET ${offset} ROWS FETCH NEXT ${size} ROWS ONLY`, params: where.params };
		}
		const orderBy = sortColumn && sortDir ? ` ORDER BY ${quoteIdent(driver, sortColumn)} ${sortDir.toUpperCase()}` : '';
		return { sql: `SELECT * FROM ${qualified()}${where.sql}${orderBy} LIMIT ${size} OFFSET ${offset}`, params: where.params };
	}

	async function fetchPage(pageIndex: number, size: number): Promise<DbClientQueryResult> {
		const built = buildSelect(pageIndex, size);
		// A page of the grid is not something the user typed: kept out of history.
		return dbClientStore.executeRead(connectionId, built.sql, { database, params: built.params, limit: size, history: false });
	}

	async function load(): Promise<void> {
		loading = true;
		error = null;
		filterError = null;
		try {
			details = await dbClientStore.getObjectDetails(connectionId, {
				name: objectName,
				type: driver === 'mongodb' ? 'collection' : driver === 'redis' ? 'key' : objectType === 'view' ? 'view' : 'table',
				database,
				schema
			});
		} catch (e) {
			error = errorText(e);
			debug.error('db-client', 'object details failed:', e);
			loading = false;
			return;
		}
		try {
			result = await fetchPage(page, pageSize);
			pendingChanges = new Map();
			selected = new Set();
			void loadCount();
		} catch (e) {
			// A filter the database refused is the filter's problem: say so next to
			// it and keep the last rows on screen rather than blanking the grid.
			if (isFiltered) filterError = errorText(e);
			else error = errorText(e);
			debug.error('db-client', 'data load failed:', e);
		} finally {
			loading = false;
		}
	}

	async function loadCount(): Promise<number | null> {
		if (!isTabular) return null;
		countLoading = true;
		try {
			const where = currentWhere();
			const res = await dbClientStore.executeRead(connectionId, `SELECT COUNT(*) AS c FROM ${qualified()}${where.sql}`, {
				database,
				params: where.params,
				history: false
			});
			const row = res.rows[0] ?? {};
			const raw = row.c ?? row.C ?? Object.values(row)[0];
			const n = typeof raw === 'number' ? raw : Number(raw);
			if (!Number.isFinite(n)) return null;
			totalRows = n;
			return n;
		} catch (e) {
			debug.warn('db-client', 'count failed:', e);
			return null;
		} finally {
			countLoading = false;
		}
	}

	$effect(() => {
		// Re-evaluate on object change, explicit (re)selection, and history jumps
		// (navObjectTick). The pre-applied filter is read untracked and consumed,
		// so switching tabs (which remounts the grid) or reloading the same object
		// never re-applies a filter the user has navigated past — while back/forward
		// still replays it, because each history jump bumps the tick and re-seeds
		// the filter from its own snapshot copy.
		const tick = dbClientStore.navObjectTick;
		void `${connectionId}::${objectName}`;
		if (!objectName || !connectionId) return;
		// Apply the relation filter once per navigation. Claimed untracked so it
		// neither re-triggers this effect nor mutates the object history relies on.
		const relation = untrack(() => (filter && dbClientStore.claimFilterApplication(connectionId, tick) ? filter : null));
		untrack(() => {
			page = 0;
			sortColumn = null;
			sortDir = null;
			totalRows = null;
			searchText = '';
			whereText = '';
			filterText = '';
			if (relation) {
				// A jump along a foreign key: a bound builder condition, never SQL text.
				conditions = [{ column: relation.column, op: relation.op as Operator, value: relation.value }];
				mode = 'builder';
			} else {
				conditions = [];
				mode = storedMode();
			}
			snapshotFilter();
		});
		void load();
	});

	// External reload signal (e.g. after truncate/reset on this object).
	let dataSignalReady = false;
	$effect(() => {
		void dbClientStore.dataNonce;
		untrack(() => {
			if (dataSignalReady && objectName && connectionId) {
				totalRows = null;
				void load();
			}
			dataSignalReady = true;
		});
	});

	// ── Filtering ────────────────────────────────────────────────────────

	function snapshotFilter(): void {
		applied = {
			mode,
			search: searchText,
			where: whereText,
			conditions: conditions.map((c) => ({ ...c })),
			text: filterText
		};
	}

	function applyFilter(): void {
		filterError = null;
		try {
			// Checked before anything is sent, so a bad condition is reported here.
			if (isSqlGrid && mode === 'where') rawWhere(whereText);
			if (driver === 'mongodb') mongoFilter(filterText);
		} catch (e) {
			filterError = errorText(e);
			return;
		}
		snapshotFilter();
		page = 0;
		totalRows = null;
		void load();
	}

	function clearFilter(): void {
		searchText = '';
		whereText = '';
		filterText = '';
		conditions = [];
		applyFilter();
	}

	function chooseMode(next: FilterMode): void {
		mode = next;
		filterError = null;
		try {
			localStorage.setItem(MODE_KEY, next);
		} catch {
			// Not remembered; harmless.
		}
		if (next === 'builder' && conditions.length === 0) addCondition();
	}

	function addCondition(column?: string): void {
		const first = column ?? details?.columns?.[0]?.name ?? '';
		conditions = [...conditions, { column: first, op: '=', value: '' }];
	}

	function removeCondition(i: number): void {
		conditions = conditions.filter((_, idx) => idx !== i);
		if (conditions.length === 0 && applied.conditions.length > 0) applyFilter();
	}

	/** Show only rows where `column` is (or is not) `value`, written as a WHERE the user can read and edit. */
	function filterByValue(column: string, value: unknown, negate: boolean): void {
		if (driver === 'mongodb') {
			filterText = JSON.stringify(negate ? { [column]: { $ne: value } } : { [column]: value });
		} else {
			const col = quoteIdent(driver, column);
			const condition =
				value === null || value === undefined
					? `${col} IS ${negate ? 'NOT ' : ''}NULL`
					: `${col} ${negate ? '<>' : '='} ${sqlLiteral(value)}`;
			const existing = mode === 'where' ? whereText.trim() : '';
			whereText = existing ? `${existing} AND ${condition}` : condition;
			chooseMode('where');
		}
		applyFilter();
	}

	/** Start a filter on one column, in whichever mode is in use. */
	function filterColumn(column: string): void {
		if (!isSqlGrid) return;
		if (mode === 'builder') {
			addCondition(column);
			return;
		}
		const col = quoteIdent(driver, column);
		whereText = whereText.trim() ? `${whereText.trim()} AND ${col} = ` : `${col} = `;
		chooseMode('where');
		requestAnimationFrame(() => {
			const input = document.getElementById(`db-grid-where-${connectionId}`) as HTMLInputElement | null;
			input?.focus();
			input?.setSelectionRange(input.value.length, input.value.length);
		});
	}

	// ── Sorting & paging ─────────────────────────────────────────────────

	function setSort(column: string | null, dir: SortDir): void {
		sortColumn = column;
		sortDir = column ? dir : null;
		page = 0;
		void load();
	}

	function toggleSort(colName: string): void {
		if (sortColumn !== colName) setSort(colName, 'asc');
		else if (sortDir === 'asc') setSort(colName, 'desc');
		else setSort(null, null);
	}

	function sortIcon(col: string): 'lucide:chevrons-up-down' | 'lucide:chevron-up' | 'lucide:chevron-down' {
		if (sortColumn !== col) return 'lucide:chevrons-up-down';
		return sortDir === 'asc' ? 'lucide:chevron-up' : 'lucide:chevron-down';
	}

	function nextPage(): void {
		if (!hasNext) return;
		page++;
		void load();
	}
	function prevPage(): void {
		if (page === 0) return;
		page--;
		void load();
	}
	function firstPage(): void {
		if (page === 0) return;
		page = 0;
		void load();
	}
	async function lastPage(): Promise<void> {
		const count = totalRows ?? (await loadCount());
		if (count === null || count === undefined) return;
		const last = Math.max(0, Math.ceil(count / pageSize) - 1);
		if (page === last) return;
		page = last;
		await load();
	}

	// ── Editing ──────────────────────────────────────────────────────────

	function pkOf(rowIdx: number): Record<string, unknown> {
		const row = result?.rows[rowIdx] ?? {};
		const pk: Record<string, unknown> = {};
		for (const c of pkColumns) pk[c.name] = row[c.name];
		return pk;
	}

	function pkKey(rowIdx: number): string {
		return JSON.stringify(pkOf(rowIdx));
	}

	function stage(rowIdx: number, column: string, value: unknown): void {
		const key = pkKey(rowIdx);
		const map = new Map(pendingChanges);
		map.set(key, { ...(map.get(key) ?? {}), [column]: value });
		pendingChanges = map;
	}

	function startEdit(rowIdx: number, col: string, current: unknown): void {
		if (!hasPk) return;
		editing = { rowIdx, col };
		editValue = current === null || current === undefined ? '' : typeof current === 'object' ? JSON.stringify(current) : String(current);
	}

	function cancelEdit(): void {
		editing = null;
		editValue = '';
	}

	function commitEdit(): void {
		if (!editing) return;
		stage(editing.rowIdx, editing.col, editValue);
		cancelEdit();
	}

	function commitEditNull(): void {
		if (!editing) return;
		stage(editing.rowIdx, editing.col, null);
		cancelEdit();
	}

	function discardChanges(): void {
		pendingChanges = new Map();
	}

	function handleWindowKeydown(e: KeyboardEvent): void {
		if (!editing) return;
		if (e.key === 'Escape') {
			e.preventDefault();
			cancelEdit();
		} else if (e.key === 'Enter' && document.activeElement !== editInputEl) {
			e.preventDefault();
			commitEdit();
		}
	}

	function handleWindowMouseDown(e: MouseEvent): void {
		if (!editing) return;
		const target = e.target as Node | null;
		if (editInputEl && target && editInputEl.contains(target)) return;
		commitEdit();
	}

	async function saveChanges(): Promise<void> {
		if (pendingChanges.size === 0) return;
		const count = pendingChanges.size;
		loading = true;
		try {
			for (const [key, changes] of pendingChanges) {
				const pk = JSON.parse(key) as Record<string, unknown>;
				await dbClientStore.updateRow(connectionId, objectName, pk, changes, { database, schema });
			}
			showSuccess('Changes saved', `${count} row${count === 1 ? '' : 's'} updated in "${objectName}".`);
			pendingChanges = new Map();
			await load();
		} catch (e) {
			// The staged edits stay, so nothing typed is lost to a refusal.
			showError('Could not save the changes', errorText(e));
		} finally {
			loading = false;
		}
	}

	function openCell(rowIdx: number, col: string, value: unknown): void {
		cellRowIdx = rowIdx;
		cellColumn = col;
		cellValue = value;
		cellOpen = true;
	}

	// An edit made from the cell viewer is staged like an inline one and
	// written on "Save changes".
	function saveCell(value: unknown): void {
		if (cellRowIdx < 0 || !cellColumn) return;
		stage(cellRowIdx, cellColumn, value);
	}

	function jumpToFk(col: string, value: unknown): void {
		const fk = fkMap.get(col);
		if (!fk || value === null || value === undefined) return;
		// Carry the filter on the active object so back/forward history replays
		// the same filtered view of the referenced table.
		dbClientStore.setActiveObject(connectionId, {
			name: fk.refTable,
			type: 'table',
			database,
			schema,
			filter: { column: fk.refColumn, op: '=', value: String(value) }
		});
		dbClientStore.setView(connectionId, 'data');
	}

	// ── Rows: select, insert, duplicate, edit, delete ────────────────────

	function toggleSelect(idx: number): void {
		const next = new Set(selected);
		if (next.has(idx)) next.delete(idx);
		else next.add(idx);
		selected = next;
	}

	function toggleAll(): void {
		if (!result) return;
		if (selected.size === result.rows.length) selected = new Set();
		else selected = new Set(result.rows.map((_, i) => i));
	}

	function askDelete(rows: number[]): void {
		selected = new Set(rows);
		confirmDelete = true;
	}

	async function doDelete(): Promise<void> {
		if (selected.size === 0) return;
		const count = selected.size;
		const pks = Array.from(selected).map((i) => pkOf(i));
		try {
			await dbClientStore.deleteRows(connectionId, objectName, pks, { database, schema });
			showSuccess('Deleted', `${count} row${count === 1 ? '' : 's'} removed from "${objectName}".`);
			totalRows = null;
			await load();
		} catch (e) {
			showError('Could not delete', errorText(e));
		}
	}

	function openRowForm(formMode: 'insert' | 'duplicate' | 'edit', rowIdx = -1): void {
		rowFormMode = formMode;
		rowFormIndex = rowIdx;
		const row = rowIdx >= 0 ? (result?.rows[rowIdx] ?? {}) : {};
		if (formMode === 'insert') rowFormInitial = {};
		else if (formMode === 'duplicate') {
			// A copy keeps every value except the generated ones, which the
			// database assigns again.
			const columns = details?.columns ?? [];
			const generated = new Set(columns.filter((c) => looksGenerated(c, columns)).map((c) => c.name));
			rowFormInitial = Object.fromEntries(Object.entries(row).filter(([key]) => !generated.has(key)));
		} else rowFormInitial = { ...row };
		rowFormOpen = true;
	}

	async function submitRowForm(row: Record<string, unknown>): Promise<void> {
		// Thrown errors stay in the form, which shows them and keeps its input.
		if (rowFormMode === 'edit') {
			const original = result?.rows[rowFormIndex] ?? {};
			// The form hands back text; compare in the same shape, so a column the
			// user did not touch (a number shown as "1") is not written back.
			const asFormValue = (value: unknown) =>
				value === null || value === undefined ? null : typeof value === 'object' ? JSON.stringify(value) : String(value);
			const changes = Object.fromEntries(
				Object.entries(row).filter(([key, value]) => asFormValue(value) !== asFormValue(original[key]))
			);
			if (Object.keys(changes).length === 0) return;
			await dbClientStore.updateRow(connectionId, objectName, pkOf(rowFormIndex), changes, { database, schema });
			showSuccess('Row updated', `The row in "${objectName}" was saved.`);
		} else {
			await dbClientStore.insertRow(connectionId, objectName, row, { database, schema });
			showSuccess('Row added', `A new row was added to "${objectName}".`);
		}
		totalRows = null;
		await load();
	}

	// ── Export ───────────────────────────────────────────────────────────

	function rowsAsMatrix(rows: Record<string, unknown>[], columns: string[]): unknown[][] {
		return rows.map((row) => columns.map((c) => row[c]));
	}

	function selectedRows(): Record<string, unknown>[] {
		const current = result;
		if (!current) return [];
		return Array.from(selected)
			.sort((a, b) => a - b)
			.map((i) => current.rows[i]);
	}

	async function copyRows(rows: Record<string, unknown>[], format: 'json' | 'csv' | 'tsv' | 'insert'): Promise<void> {
		const columns = gridColumns.map((c) => c.name);
		let text: string;
		if (format === 'json') text = JSON.stringify(rows, null, 2);
		else if (format === 'csv') text = toCsv(columns, rowsAsMatrix(rows, columns));
		else if (format === 'tsv') text = toTsv(columns, rowsAsMatrix(rows, columns));
		else text = rows.map((row) => insertStatement(driver, objectName, row, columns)).join('\n');
		await copy(text, rows.length === 1 ? 'The row' : `${rows.length} rows`);
	}

	/** Every row the filter matches, page by page, up to a cap that keeps the browser alive. */
	async function fetchAllMatching(): Promise<{ rows: Record<string, unknown>[]; capped: boolean }> {
		const rows: Record<string, unknown>[] = [];
		for (let index = 0; rows.length < EXPORT_ROW_CAP; index++) {
			const chunk = await fetchPage(index, EXPORT_PAGE);
			rows.push(...chunk.rows);
			if (chunk.rows.length < EXPORT_PAGE || driver === 'redis') return { rows, capped: false };
		}
		return { rows: rows.slice(0, EXPORT_ROW_CAP), capped: true };
	}

	async function exportRows(scope: 'page' | 'all' | 'selected', format: 'csv' | 'xlsx' | 'json'): Promise<void> {
		exporting = true;
		try {
			let rows: Record<string, unknown>[];
			if (scope === 'selected') rows = selectedRows();
			else if (scope === 'page') rows = result?.rows ?? [];
			else {
				const all = await fetchAllMatching();
				rows = all.rows;
				if (all.capped) showWarning('Export capped', `Only the first ${EXPORT_ROW_CAP.toLocaleString()} rows were exported. Use Export… in the sidebar for the whole table.`);
			}
			const columns = gridColumns.map((c) => c.name);
			const base = `${objectName}${scope === 'selected' ? '_selected' : isFiltered ? '_filtered' : ''}`;
			if (format === 'csv') downloadFile(toCsv(columns, rowsAsMatrix(rows, columns)), `${base}.csv`, 'text/csv;charset=utf-8;');
			else if (format === 'json') downloadFile(JSON.stringify(rows, null, 2), `${base}.json`, 'application/json');
			else downloadFile(await buildXlsx(columns, rowsAsMatrix(rows, columns)), `${base}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
			showSuccess('Exported', `${rows.length.toLocaleString()} row${rows.length === 1 ? '' : 's'} saved as ${format.toUpperCase()}.`);
		} catch (e) {
			showError('Export failed', errorText(e));
		} finally {
			exporting = false;
		}
	}

	function exportEntries(scope: 'page' | 'all' | 'selected'): RowAction[] {
		return (['csv', 'xlsx', 'json'] as const).map((format) => ({
			id: `export-${scope}-${format}`,
			label: format.toUpperCase(),
			icon: format === 'xlsx' ? 'lucide:file-spreadsheet' : format === 'json' ? 'lucide:braces' : 'lucide:file-text',
			run: () => void exportRows(scope, format)
		}));
	}

	function openExportMenu(event: MouseEvent): void {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		const entries: RowActionEntry[] = [
			{ heading: isFiltered ? 'Every row the filter matches' : 'Every row' },
			...exportEntries('all'),
			{ heading: 'This page only' },
			...exportEntries('page')
		];
		openRowMenu(entries, `Export ${objectName}`, rect.left, rect.bottom + 4);
	}

	function openSelectionMenu(event: MouseEvent): void {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		const rows = selectedRows();
		const entries: RowActionEntry[] = [
			{ heading: 'Copy' },
			{ id: 'copy-json', label: 'Copy as JSON', icon: 'lucide:braces', run: () => void copyRows(rows, 'json') },
			{ id: 'copy-tsv', label: 'Copy for a spreadsheet', icon: 'lucide:file-spreadsheet', run: () => void copyRows(rows, 'tsv') },
			{ id: 'copy-csv', label: 'Copy as CSV', icon: 'lucide:file-text', run: () => void copyRows(rows, 'csv') }
		];
		if (isSqlGrid) entries.push({ id: 'copy-insert', label: 'Copy as INSERT statements', icon: 'lucide:code', run: () => void copyRows(rows, 'insert') });
		entries.push({ heading: 'Download' }, ...exportEntries('selected'));
		if (hasPk) {
			entries.push(
				{ separator: true },
				{ id: 'delete', label: `Delete ${rows.length} row${rows.length === 1 ? '' : 's'}…`, icon: 'lucide:trash-2', danger: true, run: () => askDelete(Array.from(selected)) }
			);
		}
		openRowMenu(entries, `${rows.length} selected`, rect.left, rect.bottom + 4);
	}

	// ── Menus for a cell, a row and a column ─────────────────────────────

	function rowEntries(rowIdx: number): RowActionEntry[] {
		const row = result?.rows[rowIdx];
		if (!row) return [];
		const entries: RowActionEntry[] = [{ heading: 'Row' }];
		if (hasPk) entries.push({ id: 'edit-row', label: 'Edit row…', icon: 'lucide:square-pen', run: () => openRowForm('edit', rowIdx) });
		if (canWrite && details?.columns) entries.push({ id: 'duplicate-row', label: 'Duplicate row…', icon: 'lucide:copy-plus', run: () => openRowForm('duplicate', rowIdx) });
		entries.push({ id: 'copy-row-json', label: 'Copy row as JSON', icon: 'lucide:braces', run: () => void copyRows([row], 'json') });
		if (isSqlGrid) entries.push({ id: 'copy-row-insert', label: 'Copy row as INSERT', icon: 'lucide:code', run: () => void copyRows([row], 'insert') });
		if (hasPk) {
			entries.push(
				{ separator: true },
				{ id: 'delete-row', label: 'Delete row…', icon: 'lucide:trash-2', danger: true, run: () => askDelete([rowIdx]) }
			);
		}
		return entries;
	}

	function cellEntries(rowIdx: number, column: string, value: unknown): RowActionEntry[] {
		const nullable = (details?.columns ?? []).find((c) => c.name === column)?.nullable ?? false;
		const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
		const entries: RowActionEntry[] = [
			{ heading: column },
			{ id: 'view-cell', label: hasPk ? 'View or edit value…' : 'View value…', icon: 'lucide:maximize-2', run: () => openCell(rowIdx, column, value) }
		];
		if (hasPk && !isTouch) entries.push({ id: 'edit-cell', label: 'Edit here', icon: 'lucide:pencil', run: () => startEdit(rowIdx, column, value) });
		if (hasPk && nullable && value !== null) entries.push({ id: 'null-cell', label: 'Set to NULL', icon: 'lucide:ban', run: () => stage(rowIdx, column, null) });
		entries.push({ id: 'copy-cell', label: 'Copy value', icon: 'lucide:copy', run: () => void copy(text, 'The value') });
		if (isSqlGrid || driver === 'mongodb') {
			entries.push(
				{ id: 'filter-eq', label: value === null || value === undefined ? 'Show only empty (NULL)' : 'Show only this value', icon: 'lucide:filter', run: () => filterByValue(column, value, false) },
				{ id: 'filter-ne', label: 'Hide this value', icon: 'lucide:filter-x', run: () => filterByValue(column, value, true) }
			);
		}
		const fk = fkMap.get(column);
		if (fk && value !== null && value !== undefined) {
			entries.push({ id: 'open-fk', label: `Open the ${fk.refTable} row`, icon: 'lucide:arrow-up-right', run: () => jumpToFk(column, value) });
		}
		return [...entries, ...rowEntries(rowIdx)];
	}

	function columnEntries(column: string): RowActionEntry[] {
		const entries: RowActionEntry[] = [];
		if (isTabular) {
			entries.push(
				{ id: 'sort-asc', label: 'Sort A → Z, 0 → 9', icon: 'lucide:arrow-up-wide-narrow', run: () => setSort(column, 'asc') },
				{ id: 'sort-desc', label: 'Sort Z → A, 9 → 0', icon: 'lucide:arrow-down-wide-narrow', run: () => setSort(column, 'desc') }
			);
			if (sortColumn === column) entries.push({ id: 'sort-clear', label: 'Remove sorting', icon: 'lucide:x', run: () => setSort(null, null) });
			entries.push({ id: 'filter-column', label: 'Filter by this column…', icon: 'lucide:filter', run: () => filterColumn(column) });
		}
		entries.push({ id: 'copy-column', label: 'Copy column name', icon: 'lucide:copy', run: () => void copy(column, 'Column name') });
		return entries;
	}

	function openMenuAt(event: MouseEvent, entries: RowActionEntry[], title: string): void {
		event.stopPropagation();
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(entries, title, rect.left, rect.bottom + 4);
	}

	function onCellClick(rowIdx: number, column: string, value: unknown): void {
		// A finger has no double-click; a tap opens the value, where it can be edited.
		if (isTouch) openCell(rowIdx, column, value);
	}

	function isNullish(v: unknown): boolean {
		return v === null || v === undefined;
	}

	function fmt(v: unknown): string {
		if (isNullish(v)) return '';
		if (typeof v === 'object') return JSON.stringify(v);
		return String(v);
	}

	const toolButton =
		'flex items-center gap-1.5 h-7 pointer-coarse:h-9 px-2 rounded-md text-xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0';
	const plainTool = `${toolButton} text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800`;
	const pageButton =
		'flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
	const fieldClass =
		'min-w-0 px-2 py-1 pointer-coarse:py-2 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-violet-500';
</script>

<svelte:window onkeydown={handleWindowKeydown} onmousedown={handleWindowMouseDown} />

<div class="flex flex-col h-full min-h-0">
	<!-- Actions on the table -->
	<div class="flex items-center gap-1 px-2 py-1.5 border-b border-slate-200 dark:border-slate-800 shrink-0 flex-wrap">
		<button type="button" class={plainTool} onclick={() => void load()} disabled={loading} title="Reload the rows">
			<Icon name={loading ? 'lucide:loader' : 'lucide:refresh-cw'} class="w-3.5 h-3.5 {loading ? 'animate-spin' : ''}" />
			<span class="hidden sm:inline">Refresh</span>
		</button>
		{#if canWrite}
			<button
				type="button"
				class="{toolButton} text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/10"
				onclick={() => openRowForm('insert')}
				disabled={!details?.columns}
				title="Add a row"
			>
				<Icon name="lucide:plus" class="w-3.5 h-3.5" />
				<span>Add row</span>
			</button>
		{/if}
		<button type="button" class={plainTool} onclick={openExportMenu} disabled={!result || exporting} aria-haspopup="menu" title="Download these rows">
			<Icon name={exporting ? 'lucide:loader' : 'lucide:download'} class="w-3.5 h-3.5 {exporting ? 'animate-spin' : ''}" />
			<span class="hidden sm:inline">Export</span>
			<Icon name="lucide:chevron-down" class="w-3 h-3" />
		</button>
		{#if selected.size > 0}
			<button
				type="button"
				class="{toolButton} bg-violet-500/10 text-violet-700 dark:text-violet-300 hover:bg-violet-500/20 font-semibold"
				onclick={openSelectionMenu}
				aria-haspopup="menu"
			>
				<Icon name="lucide:list-checks" class="w-3.5 h-3.5" />
				<span>{selected.size} selected</span>
				<Icon name="lucide:chevron-down" class="w-3 h-3" />
			</button>
		{/if}
		{#if pendingChanges.size > 0}
			<button
				type="button"
				class="{toolButton} text-white bg-violet-600 hover:bg-violet-700 font-semibold"
				onclick={saveChanges}
				disabled={loading}
				title="Write the edited cells to the database"
			>
				<Icon name="lucide:save" class="w-3.5 h-3.5" />
				<span>Save {pendingChanges.size} change{pendingChanges.size === 1 ? '' : 's'}</span>
			</button>
			<button type="button" class={plainTool} onclick={discardChanges} disabled={loading} title="Forget the edited cells">
				<Icon name="lucide:undo-2" class="w-3.5 h-3.5" />
				<span>Discard</span>
			</button>
		{/if}

		<div class="flex items-center gap-0.5 ml-auto">
			<button type="button" class="hidden sm:flex {pageButton}" onclick={firstPage} disabled={page === 0 || loading} title="First page" aria-label="First page">
				<Icon name="lucide:chevrons-left" class="w-3.5 h-3.5" />
			</button>
			<button type="button" class={pageButton} onclick={prevPage} disabled={page === 0 || loading} title="Previous page" aria-label="Previous page">
				<Icon name="lucide:chevron-left" class="w-3.5 h-3.5" />
			</button>
			<div class="px-1.5 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap text-center tabular-nums">
				{#if result}
					{rangeStart.toLocaleString()}–{rangeEnd.toLocaleString()}
					<span class="text-slate-400">
						{#if totalRows !== null}of {totalRows.toLocaleString()}{:else if countLoading}of …{/if}
					</span>
				{:else}
					—
				{/if}
			</div>
			<button type="button" class={pageButton} onclick={nextPage} disabled={!hasNext || loading} title="Next page" aria-label="Next page">
				<Icon name="lucide:chevron-right" class="w-3.5 h-3.5" />
			</button>
			<button
				type="button"
				class="hidden sm:flex {pageButton}"
				onclick={lastPage}
				disabled={!isTabular || loading || countLoading || (totalRows !== null && page >= (totalPages ?? 1) - 1)}
				title={totalRows === null ? 'Last page (loads the total count)' : 'Last page'}
				aria-label="Last page"
			>
				<Icon name="lucide:chevrons-right" class="w-3.5 h-3.5" />
			</button>
		</div>
	</div>

	<!-- Filter: always in view, in the way the user chose. -->
	<form
		class="px-2 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40 shrink-0 space-y-1.5"
		onsubmit={(e) => {
			e.preventDefault();
			applyFilter();
		}}
	>
		<div class="flex items-center gap-1.5 flex-wrap sm:flex-nowrap">
			{#if isSqlGrid}
				<div class="flex items-center p-0.5 rounded-md bg-slate-200/70 dark:bg-slate-800 shrink-0" role="radiogroup" aria-label="How to filter">
					{#each [['search', 'Search'], ['where', 'WHERE'], ['builder', 'Builder']] as [value, label] (value)}
						<button
							type="button"
							role="radio"
							aria-checked={mode === value}
							class="px-2 h-6 pointer-coarse:h-8 rounded text-2xs font-semibold transition-colors {mode === value
								? 'bg-white dark:bg-slate-700 text-violet-700 dark:text-violet-300 shadow-sm'
								: 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'}"
							onclick={() => chooseMode(value as FilterMode)}
						>
							{label}
						</button>
					{/each}
				</div>
			{/if}

			{#if isSqlGrid && mode === 'search'}
				<div class="flex-1 min-w-[10rem] flex items-center gap-1.5 {fieldClass}">
					<Icon name="lucide:search" class="w-3.5 h-3.5 text-slate-400 shrink-0" />
					<input
						type="search"
						bind:value={searchText}
						placeholder="Find a value in any column…"
						aria-label="Find a value in any column"
						class="flex-1 min-w-0 bg-transparent border-none outline-none p-0 text-sm"
					/>
				</div>
			{:else if isSqlGrid && mode === 'where'}
				<label class="flex-1 min-w-[10rem] flex items-center gap-2 {fieldClass} font-mono">
					<span class="text-2xs font-bold text-violet-600 dark:text-violet-400 shrink-0 select-none">WHERE</span>
					<input
						id="db-grid-where-{connectionId}"
						type="text"
						bind:value={whereText}
						placeholder="status = 'active' AND created_at > '2024-01-01'"
						aria-label="WHERE condition"
						autocomplete="off"
						autocapitalize="off"
						spellcheck="false"
						class="flex-1 min-w-0 bg-transparent border-none outline-none p-0 text-sm"
					/>
				</label>
			{:else if isSqlGrid && mode === 'builder'}
				<span class="flex-1 text-xs text-slate-500">Every condition below must match.</span>
			{:else if driver === 'mongodb'}
				<label class="flex-1 min-w-[10rem] flex items-center gap-2 {fieldClass} font-mono">
					<span class="text-2xs font-bold text-violet-600 dark:text-violet-400 shrink-0 select-none">FILTER</span>
					<input
						type="text"
						bind:value={filterText}
						placeholder={'{ "status": "active" }'}
						aria-label="Filter document"
						autocomplete="off"
						spellcheck="false"
						class="flex-1 min-w-0 bg-transparent border-none outline-none p-0 text-sm"
					/>
				</label>
			{:else if driver === 'redis'}
				<label class="flex-1 min-w-[10rem] flex items-center gap-2 {fieldClass} font-mono">
					<span class="text-2xs font-bold text-violet-600 dark:text-violet-400 shrink-0 select-none">KEYS</span>
					<input
						type="text"
						bind:value={filterText}
						placeholder="user:*"
						aria-label="Key pattern"
						autocomplete="off"
						spellcheck="false"
						class="flex-1 min-w-0 bg-transparent border-none outline-none p-0 text-sm"
					/>
				</label>
			{/if}

			<div class="flex items-center gap-1 shrink-0">
				<button type="submit" class="{toolButton} bg-violet-600 hover:bg-violet-700 text-white font-semibold" disabled={loading}>
					<Icon name="lucide:filter" class="w-3.5 h-3.5" />
					Apply
				</button>
				{#if isFiltered}
					<button type="button" class={plainTool} onclick={clearFilter} title="Show every row again">
						<Icon name="lucide:filter-x" class="w-3.5 h-3.5" />
						Clear
					</button>
				{/if}
			</div>
		</div>

		{#if isSqlGrid && mode === 'builder'}
			<div class="space-y-1.5">
				{#each conditions as cond, i (i)}
					<div class="flex items-center gap-1.5 flex-wrap sm:flex-nowrap">
						<select class="{fieldClass} w-[38%] sm:w-auto sm:min-w-[120px] sm:max-w-[180px]" bind:value={cond.column} aria-label="Column">
							{#each details?.columns ?? [] as col (col.name)}
								<option value={col.name}>{col.name}</option>
							{/each}
						</select>
						<select class="{fieldClass} w-[30%] sm:w-auto" bind:value={cond.op} aria-label="Operator">
							{#each operators as op (op)}
								<option value={op}>{op}</option>
							{/each}
						</select>
						<input
							type="text"
							class="{fieldClass} flex-1 disabled:opacity-50"
							placeholder={LIST_OPS.has(cond.op) ? 'a, b, c' : VALUELESS_OPS.has(cond.op) ? '—' : 'value'}
							aria-label="Value"
							bind:value={cond.value}
							disabled={VALUELESS_OPS.has(cond.op)}
						/>
						<button
							type="button"
							class="relative flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-500 hover:text-red-600 hover:bg-red-500/10 shrink-0"
							onclick={() => removeCondition(i)}
							aria-label="Remove this condition"
							title="Remove this condition"
						>
							<Icon name="lucide:x" class="w-3.5 h-3.5" />
						</button>
					</div>
				{/each}
				<button type="button" class={plainTool} onclick={() => addCondition()}>
					<Icon name="lucide:plus" class="w-3.5 h-3.5" /> Add condition
				</button>
			</div>
		{/if}

		{#if filterError}
			<div class="flex items-start gap-1.5 text-xs text-red-600 dark:text-red-400" role="alert">
				<Icon name="lucide:circle-alert" class="w-3.5 h-3.5 mt-px shrink-0" />
				<span class="whitespace-pre-wrap break-words">{filterError}</span>
			</div>
		{/if}
	</form>

	{#if result && !hasPk && canWrite && isTabular}
		<div class="px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-400 bg-amber-500/10 border-b border-amber-500/20">
			Read-only: this table has no primary key, so a single row cannot be picked out to change or delete.
		</div>
	{/if}

	<div class="flex-1 min-h-0 overflow-auto">
		{#if error}
			<div class="p-3 space-y-2">
				<pre class="text-sm text-red-600 dark:text-red-400 whitespace-pre-wrap">{error}</pre>
				<button type="button" class={plainTool} onclick={() => void load()}>
					<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5" /> Try again
				</button>
			</div>
		{:else if result}
			<table class="w-full text-sm border-collapse bg-slate-50 dark:bg-slate-800/50">
				<thead class="sticky top-0 bg-slate-200 dark:bg-slate-800 z-10">
					<tr>
						<th class="px-2 py-1.5 w-8 border-b border-slate-200 dark:border-slate-800">
							<Checkbox
								disabled={result.rows.length === 0}
								checked={selected.size > 0 && selected.size === result.rows.length}
								indeterminate={selected.size > 0 && selected.size < result.rows.length}
								onchange={toggleAll}
								ariaLabel="Select every row on this page"
							/>
						</th>
						<th class="px-2 py-1.5 text-left font-semibold text-slate-500 border-b border-slate-200 dark:border-slate-800 w-12">#</th>
						{#each gridColumns as col (col.name)}
							<th
								class="px-3 py-1.5 text-left font-semibold text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-800 whitespace-nowrap"
								oncontextmenu={(e) => rowContextMenu(e, columnEntries(col.name), col.name)}
							>
								<div class="flex items-center gap-1">
									<button
										type="button"
										class="flex items-center gap-1 hover:text-violet-600 dark:hover:text-violet-400 disabled:hover:text-slate-700 dark:disabled:hover:text-slate-200"
										onclick={() => isTabular && toggleSort(col.name)}
										disabled={!isTabular}
										title={isTabular ? `Sort by ${col.name}${col.type ? ` · ${col.type}` : ''}` : (col.type ?? '')}
									>
										<span>{col.name}</span>
										{#if fkMap.has(col.name)}
											<Icon name="lucide:link" class="w-3 h-3 text-slate-400" />
										{/if}
										{#if isTabular}
											<Icon name={sortIcon(col.name)} class="w-3 h-3 {sortColumn === col.name ? 'text-violet-600 dark:text-violet-400' : 'text-slate-400'}" />
										{/if}
									</button>
									<button
										type="button"
										class="relative flex items-center justify-center w-5 h-5 pointer-coarse:w-7 pointer-coarse:h-7 rounded text-slate-400 hover:text-violet-600 hover:bg-violet-500/10"
										onclick={(e) => openMenuAt(e, columnEntries(col.name), col.name)}
										title="Options for column {col.name}"
										aria-label="Options for column {col.name}"
										aria-haspopup="menu"
									>
										<Icon name="lucide:ellipsis-vertical" class="w-3 h-3" />
									</button>
								</div>
							</th>
						{/each}
					</tr>
				</thead>
				<tbody>
					{#each result.rows as row, i (i)}
						<tr class="hover:bg-slate-100 dark:hover:bg-slate-800/60 {selected.has(i) ? 'bg-violet-500/5' : ''}">
							<td class="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800">
								<Checkbox checked={selected.has(i)} onchange={() => toggleSelect(i)} ariaLabel="Select row {page * pageSize + i + 1}" />
							</td>
							<td class="px-1 py-0.5 border-b border-slate-100 dark:border-slate-800">
								<button
									type="button"
									class="flex items-center gap-1 h-7 pointer-coarse:h-9 px-1.5 rounded text-xs text-slate-400 hover:text-violet-600 hover:bg-violet-500/10 tabular-nums"
									onclick={(e) => openMenuAt(e, rowEntries(i), `Row ${page * pageSize + i + 1}`)}
									aria-label="Actions for row {page * pageSize + i + 1}"
									aria-haspopup="menu"
								>
									{page * pageSize + i + 1}
									<Icon name="lucide:ellipsis" class="w-3 h-3" />
								</button>
							</td>
							{#each gridColumns as col (col.name)}
								{@const isEditing = editing?.rowIdx === i && editing.col === col.name}
								{@const pendingVal = pendingChanges.get(pkKey(i))?.[col.name]}
								{@const display = pendingVal !== undefined ? pendingVal : row[col.name]}
								<td
									class="relative group px-3 py-1.5 border-b border-slate-100 dark:border-slate-800 text-slate-700 dark:text-slate-300 max-w-[400px] {pendingVal !== undefined ? 'bg-amber-50 dark:bg-amber-900/20' : ''}"
									onclick={() => onCellClick(i, col.name, display)}
									ondblclick={() => startEdit(i, col.name, display)}
									oncontextmenu={(e) => rowContextMenu(e, cellEntries(i, col.name, display), col.name)}
									title={isTouch ? undefined : hasPk ? 'Double-click to edit · right-click for more' : 'Right-click for more'}
								>
									{#if !isEditing && !isTouch}
										<div class="absolute right-1 top-1/2 -translate-y-1/2 hidden group-hover:flex items-center gap-0.5">
											{#if fkMap.has(col.name) && !isNullish(display)}
												<button
													type="button"
													class="flex items-center justify-center w-5 h-5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-violet-600 dark:hover:text-violet-400 shadow-sm"
													title={`Open the ${fkMap.get(col.name)?.refTable} row`}
													onmousedown={(e) => e.stopPropagation()}
													onclick={(e) => { e.stopPropagation(); jumpToFk(col.name, display); }}
												>
													<Icon name="lucide:arrow-up-right" class="w-3 h-3" />
												</button>
											{/if}
											{#if !isNullish(display)}
												<button
													type="button"
													class="flex items-center justify-center w-5 h-5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-violet-600 dark:hover:text-violet-400 shadow-sm"
													title="View value"
													onmousedown={(e) => e.stopPropagation()}
													onclick={(e) => { e.stopPropagation(); openCell(i, col.name, display); }}
												>
													<Icon name="lucide:maximize-2" class="w-3 h-3" />
												</button>
											{/if}
										</div>
									{/if}
									{#if isEditing}
										{@const colMeta = details?.columns?.find((c) => c.name === col.name)}
										<div class="flex items-start gap-1.5">
											<!-- svelte-ignore a11y_autofocus -->
											<textarea
												bind:this={editInputEl}
												rows={Math.min(6, Math.max(1, editValue.split('\n').length))}
												class="flex-1 min-w-0 px-1 py-0.5 bg-white dark:bg-slate-800 border border-violet-500 rounded text-sm resize-y"
												bind:value={editValue}
												autofocus
												onkeydown={(e) => {
													if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(); }
													else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
												}}
											></textarea>
											{#if !colMeta || colMeta.nullable}
												<button
													type="button"
													class="shrink-0 px-2 py-0.5 text-[10px] font-medium rounded border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:border-violet-400 hover:text-violet-600"
													title="Set NULL"
													onclick={(e) => { e.stopPropagation(); commitEditNull(); }}
													onmousedown={(e) => e.stopPropagation()}
												>NULL</button>
											{/if}
										</div>
									{:else if isNullish(display)}
										<NullValue />
									{:else}
										<span class="truncate block">{fmt(display)}</span>
									{/if}
								</td>
							{/each}
						</tr>
					{:else}
						<tr>
							<td colspan={gridColumns.length + 2} class="px-4 py-8 text-center text-sm text-slate-400 dark:text-slate-500 bg-white/50 dark:bg-slate-900/10">
								{#if isFiltered}
									No row matches this filter.
									<button type="button" class="ml-1 underline text-violet-600 dark:text-violet-400" onclick={clearFilter}>Show every row</button>
								{:else}
									No rows yet.
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{:else if loading}
			<PanelLoader />
		{/if}
	</div>
</div>

{#if details?.columns}
	<RowForm
		bind:isOpen={rowFormOpen}
		title={rowFormMode === 'edit' ? `Edit row in ${objectName}` : rowFormMode === 'duplicate' ? `Duplicate row in ${objectName}` : `Add a row to ${objectName}`}
		columns={details.columns}
		initial={rowFormInitial}
		foreignKeys={details.foreignKeys ?? []}
		{connectionId}
		{driver}
		{database}
		{schema}
		onSubmit={submitRowForm}
		onClose={() => (rowFormOpen = false)}
	/>
{/if}

<ConfirmDestructive
	bind:isOpen={confirmDelete}
	title={selected.size === 1 ? 'Delete this row?' : `Delete ${selected.size} rows?`}
	message={`Delete ${selected.size} row${selected.size === 1 ? '' : 's'} from "${objectName}"? This cannot be undone.`}
	confirmText="Delete"
	onConfirm={doDelete}
	onClose={() => (confirmDelete = false)}
/>

<CellViewer
	bind:isOpen={cellOpen}
	column={cellColumn}
	value={cellValue}
	table={objectName}
	editable={hasPk}
	nullable={cellNullable}
	onSave={saveCell}
	fk={cellFk}
	{connectionId}
	{driver}
	{database}
	{schema}
	onClose={() => (cellOpen = false)}
/>
