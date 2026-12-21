/**
 * The data grid's filters, turned into a WHERE clause.
 *
 * Three ways in, for three kinds of user:
 *
 *  - SEARCH: one box, matched against every column — for someone who knows a
 *    value is in there somewhere and does not want to write SQL.
 *  - WHERE: the condition as SQL, after a fixed `WHERE` — for someone who
 *    does, and wants nothing else in the way.
 *  - BUILDER: column / operator / value rows, the original filter.
 *
 * Values from Search and Builder are always bound as parameters. A WHERE
 * condition is the user's own SQL against their own database, but it is still
 * held to one condition: anything that would end the statement and start
 * another is refused before it is sent.
 */

import type { DbDriver } from '$shared/types/db-client';
import { splitSqlStatements } from '$shared/utils/db-client/split-sql';
import { quoteIdent } from './query-templates';

export type FilterMode = 'search' | 'where' | 'builder';

export type Operator =
	| '=' | '!=' | '<' | '<=' | '>' | '>='
	| 'CONTAINS' | 'STARTS WITH' | 'ENDS WITH'
	| 'LIKE' | 'NOT LIKE' | 'ILIKE'
	| 'IN' | 'NOT IN'
	| 'IS NULL' | 'IS NOT NULL';

export interface FilterCondition {
	column: string;
	op: Operator;
	value: string;
}

const OPS_BASE: Operator[] = [
	'=', '!=', '<', '<=', '>', '>=',
	'CONTAINS', 'STARTS WITH', 'ENDS WITH',
	'LIKE', 'NOT LIKE',
	'IN', 'NOT IN',
	'IS NULL', 'IS NOT NULL'
];

export const VALUELESS_OPS = new Set<Operator>(['IS NULL', 'IS NOT NULL']);
export const LIST_OPS = new Set<Operator>(['IN', 'NOT IN']);
const PRESET_LIKE_OPS = new Set<Operator>(['CONTAINS', 'STARTS WITH', 'ENDS WITH']);

export function operatorsFor(driver: DbDriver): Operator[] {
	if (driver !== 'postgres') return OPS_BASE;
	const ops = [...OPS_BASE];
	ops.splice(ops.indexOf('NOT LIKE') + 1, 0, 'ILIKE');
	return ops;
}

export function placeholder(driver: DbDriver, index: number): string {
	if (driver === 'postgres') return `$${index + 1}`;
	if (driver === 'mssql') return `@p${index}`;
	return '?';
}

export function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * The ESCAPE clause a backslash-escaped LIKE pattern needs. MySQL and
 * Postgres treat backslash as the escape already; SQLite has no default and
 * SQL Server uses brackets, so for them a `_` in the search would otherwise
 * match any character.
 */
function likeEscape(driver: DbDriver): string {
	return driver === 'sqlite' || driver === 'mssql' ? " ESCAPE '\\'" : '';
}

/** A column as text, so a search can match numbers and dates too. */
function asText(driver: DbDriver, column: string): string {
	const col = quoteIdent(driver, column);
	switch (driver) {
		case 'postgres':
			return `${col}::text`;
		case 'mysql':
			return `CAST(${col} AS CHAR)`;
		case 'mssql':
			return `CAST(${col} AS NVARCHAR(MAX))`;
		default:
			return `CAST(${col} AS TEXT)`;
	}
}

export interface WhereClause {
	/** Starts with ` WHERE `, or is empty for no filter. */
	sql: string;
	params: unknown[];
}

export const NO_FILTER: WhereClause = { sql: '', params: [] };

export function builderWhere(driver: DbDriver, conditions: FilterCondition[]): WhereClause {
	const params: unknown[] = [];
	const parts: string[] = [];
	for (const c of conditions) {
		if (!c.column || !c.op) continue;
		const col = quoteIdent(driver, c.column);
		if (VALUELESS_OPS.has(c.op)) {
			parts.push(`${col} ${c.op}`);
		} else if (LIST_OPS.has(c.op)) {
			const items = c.value.split(',').map((v) => v.trim()).filter((v) => v.length > 0);
			if (items.length === 0) continue;
			const holders = items.map((item) => {
				params.push(item);
				return placeholder(driver, params.length - 1);
			});
			parts.push(`${col} ${c.op} (${holders.join(', ')})`);
		} else if (PRESET_LIKE_OPS.has(c.op)) {
			const escaped = escapeLike(c.value);
			const pattern = c.op === 'CONTAINS' ? `%${escaped}%` : c.op === 'STARTS WITH' ? `${escaped}%` : `%${escaped}`;
			params.push(pattern);
			parts.push(`${col} LIKE ${placeholder(driver, params.length - 1)}${likeEscape(driver)}`);
		} else {
			params.push(c.value);
			parts.push(`${col} ${c.op} ${placeholder(driver, params.length - 1)}`);
		}
	}
	return { sql: parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

/** `term` anywhere in any of `columns`, case-insensitively where the database allows. */
export function searchWhere(driver: DbDriver, columns: string[], term: string): WhereClause {
	const needle = term.trim();
	if (!needle || columns.length === 0) return NO_FILTER;
	const like = driver === 'postgres' ? 'ILIKE' : 'LIKE';
	const pattern = `%${escapeLike(needle)}%`;
	// One parameter per column: positional `?` cannot be reused, and repeating
	// the value keeps all four drivers on the same code path.
	const params: unknown[] = [];
	const parts = columns.map((column) => {
		params.push(pattern);
		return `${asText(driver, column)} ${like} ${placeholder(driver, params.length - 1)}${likeEscape(driver)}`;
	});
	return { sql: ` WHERE (${parts.join(' OR ')})`, params };
}

/** The condition with a leading `WHERE` the user may have typed out of habit removed. */
export function normalizeCondition(condition: string): string {
	return condition.trim().replace(/^where\b\s*/i, '').replace(/;\s*$/, '').trim();
}

/**
 * A typed WHERE condition, checked to be exactly one condition.
 *
 * Throws with a message for the user when it is not — when it would close the
 * statement and start another.
 */
export function rawWhere(condition: string): WhereClause {
	const cleaned = normalizeCondition(condition);
	if (!cleaned) return NO_FILTER;
	// The newline ends a trailing `-- comment` before the closing parenthesis,
	// which would otherwise swallow it and whatever the grid appends.
	const probe = `SELECT 1 FROM t WHERE (${cleaned}\n)`;
	if (splitSqlStatements(probe, { splitOnBlankLine: false }).length > 1) {
		throw new Error('Write one condition only — a ";" would start another statement.');
	}
	return { sql: ` WHERE (${cleaned}\n)`, params: [] };
}

/** A Mongo filter document typed by the user, parsed and checked to be an object. */
export function mongoFilter(text: string): Record<string, unknown> {
	const trimmed = text.trim();
	if (!trimmed) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new Error('The filter must be JSON, e.g. { "status": "active" }');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('The filter must be a JSON object, e.g. { "status": "active" }');
	}
	return parsed as Record<string, unknown>;
}

/** A SQL literal for `value`, for the "copy row as INSERT" text a user pastes elsewhere. */
export function sqlLiteral(value: unknown): string {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'number' || typeof value === 'bigint') return String(value);
	if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
	const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
	return `'${text.replace(/'/g, "''")}'`;
}

export function insertStatement(driver: DbDriver, table: string, row: Record<string, unknown>, columns: string[]): string {
	const names = columns.map((c) => quoteIdent(driver, c)).join(', ');
	const values = columns.map((c) => sqlLiteral(row[c])).join(', ');
	return `INSERT INTO ${quoteIdent(driver, table)} (${names}) VALUES (${values});`;
}
