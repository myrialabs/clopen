import { describe, expect, test, afterEach } from 'bun:test';
import { PUBLIC_ROUTES, checkRouteAccess } from './permissions';
import { initializeDatabase } from '$backend/database';
import { writeSystemSettings } from '$backend/settings/system-settings';

await initializeDatabase();
afterEach(() => writeSystemSettings({ authMode: 'required' }));

describe('checkRouteAccess — sign-in required', () => {
	test('lets anyone reach the sign-in routes', () => {
		for (const action of PUBLIC_ROUTES) {
			expect(checkRouteAccess(action, { authenticated: false, local: false })).toEqual({ allowed: true });
		}
	});

	test('requires a signed-in connection for everything else, local or not', () => {
		expect(checkRouteAccess('auth:logout-all', { authenticated: false, local: true }).allowed).toBe(false);
		expect(checkRouteAccess('auth:logout-all', { authenticated: false, local: false }).allowed).toBe(false);
	});

	test('lets a signed-in connection reach any route', () => {
		expect(checkRouteAccess('system:clear-data', { authenticated: true, local: false })).toEqual({ allowed: true });
	});
});

describe('checkRouteAccess — No Login', () => {
	test('lets the own browser on this machine in without signing in', () => {
		writeSystemSettings({ authMode: 'none' });
		expect(checkRouteAccess('system:clear-data', { authenticated: false, local: true }).allowed).toBe(true);
	});

	test('keeps everything else out, even with a session it got earlier', () => {
		writeSystemSettings({ authMode: 'none' });
		expect(checkRouteAccess('system:clear-data', { authenticated: false, local: false }).allowed).toBe(false);
		expect(checkRouteAccess('system:clear-data', { authenticated: true, local: false }).allowed).toBe(false);
	});

	test('still lets a paired chat app (a virtual connection) through', () => {
		writeSystemSettings({ authMode: 'none' });
		expect(checkRouteAccess('system:clear-data', { authenticated: true, local: false, virtual: true }).allowed).toBe(true);
	});
});
