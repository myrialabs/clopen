/**
 * Auth Store — Svelte 5 Runes
 *
 * Manages authentication state: setup, sign-in (password, passkey, or an
 * access token), device pairing and recovery links, and session persistence.
 * Clopen has one account — the owner — signed in on any number of devices.
 * The session token is stored in localStorage for cross-refresh persistence
 * and validated against the server on each app load.
 *
 * No Login (sign-in off) means "this computer only": the server lets the
 * user's own browser on the machine Clopen runs on straight in, and nothing
 * else (backend/auth/access.ts). `local` from auth:status says which this is.
 */

import ws from '$frontend/utils/ws';
import {
	hydrateSettings,
	resetSettingsHydration,
	systemSettings
} from '$frontend/stores/features/settings.svelte';
import { currentRpId, usePasskey } from '$frontend/utils/passkeys';
import { debug } from '$shared/utils/logger';
import type { AuthMode } from '$shared/types/stores/settings';

const SESSION_TOKEN_KEY = 'clopen-session-token';

/**
 * - `set-password`: signed in through a recovery link, and must choose a new
 *   password before anything else.
 */
export type AuthState = 'loading' | 'setup' | 'login' | 'device' | 'set-password' | 'ready';

export interface AuthUser {
	id: string;
	name: string;
	color: string;
	avatar: string;
	createdAt: string;
}

interface SignedIn {
	user: AuthUser;
	sessionToken: string;
}

// Reactive state
let authState = $state<AuthState>('loading');
let currentUser = $state<AuthUser | null>(null);
let sessionToken = $state<string | null>(null);
let authMode = $state<AuthMode>('required');
let local = $state(false);
let hasPassword = $state(true);
let hasPasskeys = $state(false);
let setupCodeRequired = $state(false);

/**
 * Load the saved settings before showing any screen that can write them
 * back. The setup wizard edits settings too, so hydration cannot wait for the
 * workspace to mount — an un-hydrated store persists defaults over the user's
 * real settings. Never throws: a failed load simply leaves saving disabled.
 */
async function hydrateSession(): Promise<void> {
	try {
		if (!(await hydrateSettings())) {
			debug.warn('auth', 'User settings could not be loaded — they will not be saved until a successful reload');
		}
	} catch (err) {
		debug.error('auth', 'User settings hydration failed:', err);
	}
}

/** Clear session-scoped client state shared by every sign-out path. */
function clearSessionState(): void {
	currentUser = null;
	sessionToken = null;
	localStorage.removeItem(SESSION_TOKEN_KEY);
	ws.setSessionToken(null);
	resetSettingsHydration();
}

/** Fetch auth:status and keep what the screens need from it. */
async function refreshStatus() {
	const status = await ws.http('auth:status', {});
	authMode = status.authMode;
	local = status.local;
	hasPassword = status.hasPassword;
	hasPasskeys = status.hasPasskeys;
	setupCodeRequired = status.setupCodeRequired;
	return status;
}

/** Keep a fresh session and move on — to the wizard if setup is unfinished. */
async function enter(result: SignedIn): Promise<void> {
	currentUser = result.user;
	sessionToken = result.sessionToken;
	localStorage.setItem(SESSION_TOKEN_KEY, result.sessionToken);
	ws.setSessionToken(result.sessionToken);
	const status = await refreshStatus();
	await hydrateSession();
	authState = status.onboardingComplete ? 'ready' : 'setup';
	debug.log('auth', `Signed in: ${result.user.name}${status.onboardingComplete ? '' : ' (onboarding pending)'}`);
}

// Listen for server-side force-logout (sign-in turned on, signed out everywhere)
ws.on('auth:force-logout', (payload) => {
	debug.log('auth', `Force logout received: ${payload.reason}`);
	clearSessionState();
	authMode = 'required';
	authState = 'login';
});

// Listen for targeted force-logout (this device was signed out)
ws.on('auth:force-logout-user', (payload) => {
	debug.log('auth', `Device force-logout received: ${payload.reason}`);
	clearSessionState();
	void refreshStatus().catch(() => {});
	authState = 'login';
});

export const authStore = {
	get authState() { return authState; },
	get currentUser() { return currentUser; },
	get sessionToken() { return sessionToken; },
	/** Current auth mode from server */
	get authMode() { return authMode; },
	/** This browser runs on the machine Clopen runs on. */
	get local() { return local; },
	/** The owner has a password (an older install may only have an access token). */
	get hasPassword() { return hasPassword; },
	/** At least one passkey exists. */
	get hasPasskeys() { return hasPasskeys; },
	/** Setting up from here needs the code in the server log. */
	get setupCodeRequired() { return setupCodeRequired; },

	get isAuthenticated() { return authState === 'ready' && currentUser !== null; },
	get isNoAuth() { return authMode === 'none'; },

	/**
	 * Initialize auth — called on app mount.
	 * Determines which page to show: setup, login, device pairing, or main app.
	 */
	async initialize() {
		authState = 'loading';

		try {
			// Wait for WebSocket connection
			await ws.waitUntilConnected(10000);

			// A pairing or recovery link wins over anything stored: it is what the
			// person just opened.
			if (window.location.hash.startsWith('#device/') || window.location.hash.startsWith('#recover/')) {
				await refreshStatus();
				authState = 'device';
				return;
			}

			const storedToken = localStorage.getItem(SESSION_TOKEN_KEY);
			if (storedToken) {
				try {
					await enter(await ws.http('auth:login', { token: storedToken, userAgent: navigator.userAgent }));
					return;
				} catch {
					// Token invalid or expired — clear and continue
					localStorage.removeItem(SESSION_TOKEN_KEY);
					sessionToken = null;
					debug.log('auth', 'Stored session token invalid, clearing');
				}
			}

			const status = await refreshStatus();

			if (status.needsSetup) {
				authState = 'setup';
			} else if (authMode === 'none' && local) {
				// Sign-in off and this is the machine Clopen runs on: straight in.
				await this.autoLoginNoAuth();
				if (!status.onboardingComplete) authState = 'setup';
			} else {
				// Sign-in on — or off, but this is another device: the login page
				// explains which.
				authState = 'login';
			}
		} catch (error) {
			debug.error('auth', 'Auth initialization failed:', error);
			try {
				const status = await refreshStatus();
				authState = status.needsSetup ? 'setup' : 'login';
			} catch {
				authState = 'login';
			}
		}
	},

	/** Auto-login with sign-in off (this machine only). */
	async autoLoginNoAuth() {
		const result = await ws.http('auth:auto-login-no-auth', {});
		currentUser = result.user;
		sessionToken = result.sessionToken;
		localStorage.setItem(SESSION_TOKEN_KEY, result.sessionToken);
		ws.setSessionToken(result.sessionToken);
		await hydrateSession();
		authState = 'ready';
		debug.log('auth', `No-auth auto-login: ${result.user.name}`);
	},

	/** Setup — create the owner with a password. `setupCode` only from another device. */
	async setup(password: string, setupCode?: string) {
		const result = await ws.http('auth:setup', { password, setupCode, userAgent: navigator.userAgent });
		currentUser = result.user;
		sessionToken = result.sessionToken;
		localStorage.setItem(SESSION_TOKEN_KEY, result.sessionToken);
		ws.setSessionToken(result.sessionToken);
		authMode = 'required';
		hasPassword = true;
		await hydrateSession();
		// The wizard continues to its next step.
		debug.log('auth', 'Owner setup complete');
	},

	/** Setup without sign-in — only possible on this machine. */
	async setupNoAuth() {
		const result = await ws.http('auth:setup-no-auth', {});
		currentUser = result.user;
		sessionToken = result.sessionToken;
		localStorage.setItem(SESSION_TOKEN_KEY, result.sessionToken);
		ws.setSessionToken(result.sessionToken);
		authMode = 'none';
		await hydrateSession();
		debug.log('auth', `No-auth setup complete: ${result.user.name}`);
	},

	/**
	 * Turn sign-in on: sets the password first when there is none yet. This
	 * device stays signed in; every other one signs in again.
	 */
	async turnOnSignIn(password?: string) {
		if (password) await ws.http('auth:set-password', { newPassword: password });
		hasPassword = true;
		await ws.http('auth:set-mode', { mode: 'required' });
		authMode = 'required';
		systemSettings.authMode = 'required';
		debug.log('auth', 'Sign-in turned on');
	},

	/** Turn sign-in off — the server allows it only from this machine. */
	async turnOffSignIn() {
		await ws.http('auth:set-mode', { mode: 'none' });
		authMode = 'none';
		systemSettings.authMode = 'none';
		debug.log('auth', 'Sign-in turned off');
	},

	/**
	 * Complete setup — transition to ready state after the wizard is done.
	 *
	 * The wizard is only dismissed once the server confirms it recorded the
	 * completion. Persisting this best-effort is what let a failed write send the
	 * user silently back through setup on the next refresh; now the failure is
	 * raised so the wizard can show it and let them retry.
	 */
	async completeSetup() {
		const result = await ws.http('auth:complete-onboarding', {});
		if (!result?.onboardingComplete) {
			throw new Error('Setup could not be saved. Please try again.');
		}
		authState = 'ready';
		debug.log('auth', 'Onboarding recorded as complete');
	},

	/** Sign in with the password. */
	async loginWithPassword(password: string) {
		await enter(await ws.http('auth:login-password', { password, userAgent: navigator.userAgent }));
	},

	/** Sign in with an access token (for installs without a password yet). */
	async login(token: string) {
		await enter(await ws.http('auth:login', { token, userAgent: navigator.userAgent }));
	},

	/** Sign in with a passkey this browser holds for this address. */
	async loginWithPasskey() {
		const options = await ws.http('auth:passkey-login-options', { rpId: currentRpId() });
		const assertion = await usePasskey(options);
		await enter(await ws.http('auth:passkey-login', { ...assertion, userAgent: navigator.userAgent }));
	},

	/**
	 * Claim a pairing or recovery link (from the URL hash). A recovery link
	 * signs this browser in and then asks for a new password.
	 */
	async claimDeviceCode(deviceCode: string) {
		const result = await ws.http('auth:claim-device-code', { deviceCode, userAgent: navigator.userAgent });
		// Clear the code from the URL so a refresh doesn't re-claim.
		history.replaceState(null, '', window.location.pathname + window.location.search);
		if (result.purpose === 'recovery') {
			currentUser = result.user;
			sessionToken = result.sessionToken;
			localStorage.setItem(SESSION_TOKEN_KEY, result.sessionToken);
			ws.setSessionToken(result.sessionToken);
			await refreshStatus();
			await hydrateSession();
			authState = 'set-password';
			return;
		}
		await enter(result);
	},

	/** Set or change the password. `currentPassword` is not needed right after recovery. */
	async setPassword(newPassword: string, currentPassword?: string) {
		await ws.http('auth:set-password', { newPassword, currentPassword });
		hasPassword = true;
	},

	/** Leave the set-password screen once a new password is saved. */
	async finishRecovery() {
		const status = await refreshStatus();
		authState = status.onboardingComplete ? 'ready' : 'setup';
	},

	/** Logout — clear session. */
	async logout() {
		try {
			await ws.http('auth:logout', {});
		} catch {
			// Ignore errors during logout
		}
		clearSessionState();
		await refreshStatus().catch(() => {});
		authState = authMode === 'none' && local ? 'loading' : 'login';
		if (authState === 'loading') await this.initialize();
		debug.log('auth', 'Logged out');
	},

	/** Sign out every device. */
	async logoutAll() {
		try {
			await ws.http('auth:logout-all', {});
		} catch {
			// Ignore errors
		}
		clearSessionState();
		authState = 'login';
		debug.log('auth', 'All sessions logged out');
	},

	/** Create a new access token (for scripts and other programs). */
	async regeneratePAT(): Promise<string> {
		const result = await ws.http('auth:regenerate-pat', {});
		return result.personalAccessToken;
	}
};
