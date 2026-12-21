/**
 * Loading and formatting shared by the two overviews: a whole connection and
 * one database in it.
 */

import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
import { debug } from '$shared/utils/logger';
import type { DbClientOverview } from '$shared/types/db-client';

/**
 * Load the overview of what `scope` names, again whenever it changes. Call it
 * while the component is being set up. An answer for a scope already left is
 * dropped, so one database's figures never show under another's name.
 */
export function useOverview(scope: () => { connectionId: string; database?: string }) {
	let data = $state<DbClientOverview | null>(null);
	let loading = $state(false);
	let error = $state<string | null>(null);
	let request = 0;

	async function load(connectionId: string, database?: string): Promise<void> {
		const current = ++request;
		loading = true;
		error = null;
		try {
			const result = await dbClientStore.overview(connectionId, { database });
			if (current === request) data = result;
		} catch (e) {
			if (current !== request) return;
			error = e instanceof Error ? e.message : String(e);
			debug.error('db-client', 'overview failed:', e);
		} finally {
			if (current === request) loading = false;
		}
	}

	// Strings compare by value, so a new connection object for the same scope
	// (the list reloads often) does not load again.
	const connectionId = $derived(scope().connectionId);
	const database = $derived(scope().database);
	const schemaNonce = $derived(dbClientStore.schemaNonce);

	let shownScope = '';
	$effect(() => {
		void schemaNonce;
		const key = `${connectionId}::${database ?? ''}`;
		if (key !== shownScope) data = null;
		shownScope = key;
		void load(connectionId, database);
	});

	return {
		get data() {
			return data;
		},
		get loading() {
			return loading;
		},
		get error() {
			return error;
		},
		refresh: () => void load(connectionId, database)
	};
}

export function formatBytes(n: number | null | undefined): string {
	if (n === null || n === undefined || !Number.isFinite(n)) return '—';
	if (n <= 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
	return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatCount(n: number | null | undefined): string {
	return n === null || n === undefined ? '—' : n.toLocaleString();
}

export function formatLatency(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return '—';
	// Rounded by the server; a local database answers faster than it can show.
	return ms < 1 ? '< 1 ms' : `${ms} ms`;
}

/** Just the number: PostgreSQL answers with its compiler and platform too. */
export function shortVersion(version: string | null | undefined): string {
	if (!version) return '—';
	return /\d+(?:\.\d+)+/.exec(version)?.[0] ?? version;
}
