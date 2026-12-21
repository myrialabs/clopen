/**
 * Ready-made queries for one table: SELECT, UPDATE, DELETE and INSERT.
 *
 * Each template stops where the user has something to decide and says where
 * the cursor goes, so "SELECT from users" leaves them typing right after
 * `WHERE`. An UPDATE or DELETE is left unfinished on purpose: run as it is, it
 * is a syntax error rather than a statement that changes every row.
 */

import type { DbDriver } from '$shared/types/db-client';

export type QueryTemplateKind = 'select' | 'update' | 'delete' | 'insert';

export interface QueryTemplate {
	text: string;
	/** Offset into `text` where typing should continue. */
	cursor: number;
}

export interface TemplateColumn {
	name: string;
	isPrimary?: boolean;
	autoIncrement?: boolean;
}

/**
 * Whether the database fills this column in by itself — an auto-increment or
 * serial key. The column details do not say so directly, so it is read from
 * what they do say: the only key column, of an integer type, or a default
 * that draws from a sequence.
 */
export function looksGenerated(
	column: { name: string; type?: string; isPrimary?: boolean; default?: string | null },
	columns: { isPrimary?: boolean }[]
): boolean {
	const fromSequence = /nextval\(|identity|autoincrement|auto_increment/i.test(column.default ?? '');
	if (fromSequence) return true;
	const singleKey = !!column.isPrimary && columns.filter((c) => c.isPrimary).length === 1;
	return singleKey && /int|serial/i.test(column.type ?? '');
}

export const SQL_DRIVERS: readonly DbDriver[] = ['mysql', 'postgres', 'sqlite', 'mssql'];

export function quoteIdent(driver: DbDriver, name: string): string {
	switch (driver) {
		case 'mysql':
			return '`' + name.replace(/`/g, '``') + '`';
		case 'postgres':
		case 'sqlite':
			return '"' + name.replace(/"/g, '""') + '"';
		case 'mssql':
			return '[' + name.replace(/\]/g, ']]') + ']';
		default:
			return name;
	}
}

export function qualifiedName(driver: DbDriver, table: string, schema?: string): string {
	return schema ? `${quoteIdent(driver, schema)}.${quoteIdent(driver, table)}` : quoteIdent(driver, table);
}

/** Which templates a driver can offer; Redis keys have no rows to template. */
export function templateKinds(driver: DbDriver): QueryTemplateKind[] {
	if (driver === 'redis') return [];
	return ['select', 'update', 'delete', 'insert'];
}

/** `text` up to a marker, with the cursor placed where the marker was. */
function withCursor(text: string): QueryTemplate {
	const MARK = '\u0000';
	const cursor = text.indexOf(MARK);
	return { text: text.replace(MARK, ''), cursor: cursor === -1 ? text.length : cursor };
}

function mongoTemplate(kind: QueryTemplateKind, collection: string): QueryTemplate {
	const name = JSON.stringify(collection);
	switch (kind) {
		case 'select':
			return withCursor(`{\n  "collection": ${name},\n  "op": "find",\n  "args": [{ \u0000 }]\n}`);
		case 'update':
			return withCursor(`{\n  "collection": ${name},\n  "op": "updateMany",\n  "args": [{ \u0000 }, { "$set": {} }]\n}`);
		case 'delete':
			return withCursor(`{\n  "collection": ${name},\n  "op": "deleteMany",\n  "args": [{ \u0000 }]\n}`);
		case 'insert':
			return withCursor(`{\n  "collection": ${name},\n  "op": "insertOne",\n  "args": [{ \u0000 }]\n}`);
	}
}

export function buildQueryTemplate(
	driver: DbDriver,
	kind: QueryTemplateKind,
	opts: { table: string; schema?: string; columns?: TemplateColumn[] }
): QueryTemplate | null {
	if (driver === 'mongodb') return mongoTemplate(kind, opts.table);
	if (!SQL_DRIVERS.includes(driver)) return null;

	const q = (name: string) => quoteIdent(driver, name);
	const table = qualifiedName(driver, opts.table, opts.schema);
	const columns = opts.columns ?? [];
	const pk = columns.filter((c) => c.isPrimary);
	// One key column is a ready-made row filter; a composite key or none is
	// left for the user to write.
	const whereStart = pk.length === 1 ? `WHERE ${q(pk[0].name)} = ` : 'WHERE ';

	switch (kind) {
		case 'select': {
			const head = driver === 'mssql' ? 'SELECT TOP 100 *' : 'SELECT *';
			return withCursor(`${head}\nFROM ${table}\nWHERE \u0000`);
		}
		case 'update': {
			const target = columns.find((c) => !c.isPrimary && !c.autoIncrement) ?? columns.find((c) => !c.isPrimary);
			const set = `SET ${target ? q(target.name) : 'column'} = `;
			return withCursor(`UPDATE ${table}\n${set}\u0000\n${whereStart}`);
		}
		case 'delete':
			return withCursor(`DELETE FROM ${table}\n${whereStart}\u0000`);
		case 'insert': {
			const writable = columns.filter((c) => !c.autoIncrement);
			if (writable.length === 0) return withCursor(`INSERT INTO ${table} (\u0000)\nVALUES ()`);
			const names = writable.map((c) => q(c.name)).join(', ');
			return withCursor(`INSERT INTO ${table} (${names})\nVALUES (\u0000)`);
		}
	}
}

/** Strip comments and string literals so keywords inside them are not seen. */
function codeOnly(sql: string): string {
	return sql
		.replace(/--[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'(?:[^']|'')*'/g, "''")
		.replace(/"(?:[^"]|"")*"/g, '""')
		.replace(/`(?:[^`]|``)*`/g, '``');
}

/**
 * True for an UPDATE or DELETE with no WHERE: it changes every row in the
 * table, which is rarely what was meant and deserves its own warning.
 */
export function changesEveryRow(sql: string): boolean {
	const code = codeOnly(sql).trim();
	if (!/^(UPDATE|DELETE)\b/i.test(code)) return false;
	return !/\bWHERE\b/i.test(code);
}
