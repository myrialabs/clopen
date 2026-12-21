/** What each database engine, and the things inside it, are called in the UI. */

import type { DbDriver } from '$shared/types/db-client';

export const DRIVER_LABELS: Record<DbDriver, string> = {
	mysql: 'MySQL',
	postgres: 'PostgreSQL',
	sqlite: 'SQLite',
	mongodb: 'MongoDB',
	redis: 'Redis',
	mssql: 'SQL Server'
};

/** The plural of what a database holds: tables, collections or keys. */
export function objectsLabel(driver: DbDriver | undefined): string {
	if (driver === 'mongodb') return 'Collections';
	if (driver === 'redis') return 'Keys';
	return 'Tables';
}
