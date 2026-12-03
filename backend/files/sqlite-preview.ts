/**
 * A look inside a SQLite file for its preview: its tables and views, and the
 * first rows of one. Opened read-only, so previewing never touches the file
 * (no journal, no lock held past the call); editing is the DB Client's job.
 */

import { Database } from 'bun:sqlite';

export interface SqlitePreview {
	objects: { name: string; type: 'table' | 'view' }[];
	/** The object shown, or null when the database has none. */
	object: string | null;
	columns: string[];
	rows: (string | number | null)[][];
	/** Rows in the object, or null when counting would take too long. */
	rowCount: number | null;
}

/** Rows shown per object — a preview, not an export. */
export const SQLITE_PREVIEW_ROWS = 200;

/** Larger objects aren't counted: `count(*)` scans the whole table. */
const COUNT_LIMIT = 1_000_000;

function cell(value: unknown): string | number | null {
	if (value === null || value === undefined) return null;
	if (typeof value === 'number') return value;
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Uint8Array) return `BLOB · ${value.byteLength} bytes`;
	return String(value);
}

function quoteIdentifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

export function readSqlitePreview(filePath: string, requested?: string): SqlitePreview {
	const db = new Database(filePath, { readonly: true });
	try {
		const objects = db
			.query<{ name: string; type: 'table' | 'view' }, []>(
				"select name, type from sqlite_master where type in ('table', 'view') and name not like 'sqlite_%' order by type, name"
			)
			.all();
		const object = objects.find((candidate) => candidate.name === requested)?.name ?? objects[0]?.name ?? null;
		if (!object) return { objects, object: null, columns: [], rows: [], rowCount: 0 };

		const statement = db.query(`select * from ${quoteIdentifier(object)} limit ${SQLITE_PREVIEW_ROWS}`);
		const columns = statement.columnNames;
		const rows = (statement.values() as unknown[][]).map((row) => row.map(cell));
		let rowCount: number | null = rows.length;
		if (rows.length === SQLITE_PREVIEW_ROWS) {
			const capped = db
				.query<{ n: number }, []>(`select count(*) as n from (select 1 from ${quoteIdentifier(object)} limit ${COUNT_LIMIT + 1})`)
				.get();
			rowCount = capped && capped.n <= COUNT_LIMIT ? capped.n : null;
		}
		return { objects, object, columns, rows, rowCount };
	} finally {
		db.close();
	}
}
