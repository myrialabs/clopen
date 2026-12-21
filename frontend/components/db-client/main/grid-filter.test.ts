import { describe, expect, test } from 'bun:test';
import { builderWhere, insertStatement, mongoFilter, rawWhere, searchWhere } from './grid-filter';

describe('rawWhere', () => {
	test('wraps one condition and drops a WHERE typed out of habit', () => {
		expect(rawWhere("WHERE status = 'active'").sql).toBe(" WHERE (status = 'active'\n)");
		expect(rawWhere('  ').sql).toBe('');
	});

	test('accepts a semicolon inside a string', () => {
		expect(() => rawWhere("name = 'a;b'")).not.toThrow();
	});

	test('accepts a trailing semicolon', () => {
		expect(rawWhere('id = 1;').sql).toBe(' WHERE (id = 1\n)');
	});

	test('refuses a second statement', () => {
		expect(() => rawWhere('1 = 1); DROP TABLE users; --')).toThrow();
	});

	test('a trailing line comment cannot swallow the closing parenthesis', () => {
		expect(rawWhere('id = 1 -- only this one').sql.endsWith('\n)')).toBe(true);
	});
});

describe('searchWhere', () => {
	test('matches every column as text with its own parameter', () => {
		const where = searchWhere('postgres', ['id', 'email'], 'ann');
		expect(where.sql).toBe(' WHERE ("id"::text ILIKE $1 OR "email"::text ILIKE $2)');
		expect(where.params).toEqual(['%ann%', '%ann%']);
	});

	test('escapes LIKE wildcards and declares the escape where it is not the default', () => {
		const where = searchWhere('sqlite', ['code'], '50%_off');
		expect(where.sql).toBe(` WHERE (CAST("code" AS TEXT) LIKE ? ESCAPE '\\')`);
		expect(where.params).toEqual(['%50\\%\\_off%']);
	});

	test('no term, no filter', () => {
		expect(searchWhere('mysql', ['a'], '  ').sql).toBe('');
	});
});

describe('builderWhere', () => {
	test('binds values and numbers placeholders per driver', () => {
		const where = builderWhere('mssql', [
			{ column: 'age', op: '>', value: '30' },
			{ column: 'city', op: 'IN', value: 'Jakarta, Bandung' },
			{ column: 'deleted_at', op: 'IS NULL', value: '' }
		]);
		expect(where.sql).toBe(' WHERE [age] > @p0 AND [city] IN (@p1, @p2) AND [deleted_at] IS NULL');
		expect(where.params).toEqual(['30', 'Jakarta', 'Bandung']);
	});
});

describe('mongoFilter', () => {
	test('parses an object and treats empty as no filter', () => {
		expect(mongoFilter('{"a": 1}')).toEqual({ a: 1 });
		expect(mongoFilter('')).toEqual({});
	});

	test('refuses anything that is not an object', () => {
		expect(() => mongoFilter('[1]')).toThrow();
		expect(() => mongoFilter('{a: 1}')).toThrow();
	});
});

describe('insertStatement', () => {
	test('quotes strings, keeps numbers and NULLs', () => {
		expect(insertStatement('postgres', 'users', { id: 1, name: "O'Neil", bio: null }, ['id', 'name', 'bio'])).toBe(
			`INSERT INTO "users" ("id", "name", "bio") VALUES (1, 'O''Neil', NULL);`
		);
	});
});
