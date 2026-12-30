import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { seal } from './envelope';
import { auditSecretColumns } from './secret-columns';

function auditOf(...env: (string | null)[]) {
	const db = new Database(':memory:');
	db.run(`CREATE TABLE mcp_servers (env TEXT DEFAULT '{}', headers TEXT DEFAULT '{}', oauth TEXT)`);
	for (const value of env) db.query('INSERT INTO mcp_servers (env) VALUES (?)').run(value);
	const audit = auditSecretColumns(db as unknown as DatabaseConnection);
	db.close();
	return Object.fromEntries(audit.map(({ column, unsealed, sealed }) => [column, { unsealed, sealed }]));
}

test('an empty JSON column holds no secret', () => {
	// The built-in servers are stored with the defaults of the schema.
	const audit = auditOf('{}', '[]', '', null);
	expect(audit.env).toEqual({ unsealed: 0, sealed: 0 });
	expect(audit.headers).toEqual({ unsealed: 0, sealed: 0 });
});

test('a secret in plain text is still reported', () => {
	const audit = auditOf('{"API_KEY":"abc"}', seal('{"API_KEY":"abc"}'), '{}');
	expect(audit.env).toEqual({ unsealed: 1, sealed: 1 });
});
