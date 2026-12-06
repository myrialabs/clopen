/**
 * Claude Account Management Handlers
 *
 * CRUD operations use .http() (instant DB queries).
 * Sign-in uses .on() + .emit(): start → the browser URL, submit → the code
 * Claude shows after sign-in is exchanged for tokens (see
 * engine/adapters/claude/oauth.ts for why this replaced `claude setup-token`).
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';
import { engineQueries } from '../../../database/queries';
import { resetEnvironment } from '../../../engine/adapters/claude/environment';
import {
	createClaudeAuthorization,
	exchangeClaudeCode,
	serializeClaudeCredential,
	type ClaudeOAuthCredential
} from '../../../engine/adapters/claude/oauth';
import { usageService } from '../../../usage/service';
import { debug } from '$shared/utils/logger';
import { requireSetupSession } from '../access';

// ── Sign-in sessions ──

interface SetupProcess {
	userId: string;
	verifier: string;
	timer: ReturnType<typeof setTimeout>;
	disposed: boolean;
}

/**
 * Save a fresh sign-in — updating an existing account in place (sign in
 * again) or creating a new one. Resets the Claude environment so the next
 * stream reads the new credential.
 */
function persistClaudeAccount(
	credential: ClaudeOAuthCredential,
	name: string,
	reauthAccountId: number | null
): { ok: true; accountId: number } | { ok: false; error: string } {
	const provider = engineQueries.getProviderBySlug('claude-code', 'anthropic');
	if (!provider) return { ok: false, error: 'Anthropic provider not found in DB' };
	const serialized = serializeClaudeCredential(credential);

	if (reauthAccountId != null) {
		const existing = engineQueries.getAccount(reauthAccountId);
		if (!existing) return { ok: false, error: 'Account to re-authenticate not found' };
		engineQueries.updateAccountCredential(reauthAccountId, serialized);
		if (name) engineQueries.renameAccount(reauthAccountId, name);
		resetEnvironment();
		return { ok: true, accountId: reauthAccountId };
	}

	const account = engineQueries.createAccount(provider.id, name, serialized);
	resetEnvironment();
	return { ok: true, accountId: account.id };
}

const setupProcesses = new Map<string, SetupProcess>();
const userSetups = new Map<string, string>();

/** Matches the code's lifetime on Anthropic's side, as shown in the UI. */
const SETUP_TIMEOUT_MS = 15 * 60 * 1000;

function cleanupSetup(setupId: string): void {
	const entry = setupProcesses.get(setupId);
	if (!entry || entry.disposed) return;
	entry.disposed = true;
	clearTimeout(entry.timer);
	if (userSetups.get(entry.userId) === setupId) userSetups.delete(entry.userId);
	setupProcesses.delete(setupId);
}

// ── Handlers ──

export const accountsHandler = createRouter()

	// ═══════════════════════════════════════
	// CRUD — instant DB operations (.http)
	// ═══════════════════════════════════════

	.http('engine:claude-accounts-list', {
		data: t.Object({}),
		response: t.Object({
			accounts: t.Array(t.Object({
				id: t.Number(),
				name: t.String(),
				isActive: t.Boolean(),
				createdAt: t.String()
			}))
		})
	}, async () => {
		const provider = engineQueries.getProviderBySlug('claude-code', 'anthropic');
		if (!provider) return { accounts: [] };
		const accounts = engineQueries.getAccountsByProvider(provider.id);
		return {
			accounts: accounts.map(a => ({
				id: a.id,
				name: a.name,
				isActive: a.is_active === 1,
				createdAt: a.created_at
			}))
		};
	})

	.http('engine:claude-accounts-switch', {
		data: t.Object({ id: t.Number() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.switchAccount(data.id);
		resetEnvironment();
		return { success: true };
	})

	.http('engine:claude-accounts-delete', {
		data: t.Object({ id: t.Number() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		const active = engineQueries.getActiveAccountForEngine('claude-code');
		engineQueries.deleteAccount(data.id);
		if (active?.id === data.id) resetEnvironment();
		return { success: true };
	})

	.http('engine:claude-accounts-rename', {
		data: t.Object({ id: t.Number(), name: t.String({ minLength: 1 }) }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.renameAccount(data.id, data.name);
		return { success: true };
	})

	// ═══════════════════════════════════════
	// Sign-in flow — event-driven (.on + .emit)
	// ═══════════════════════════════════════

	// Client → Server: start sign-in → the URL to open
	.on('engine:claude-account-setup-start', {
		data: t.Object({})
	}, async ({ conn }) => {
		const userId = ws.getUserId(conn);
		const setupId = crypto.randomUUID();

		const existingSetupId = userSetups.get(userId);
		if (existingSetupId) cleanupSetup(existingSetupId);

		const authorization = await createClaudeAuthorization();
		const timer = setTimeout(() => {
			ws.emit.user(userId, 'engine:claude-account-setup-error', {
				setupId,
				message: 'Sign-in timed out after 15 minutes'
			});
			cleanupSetup(setupId);
		}, SETUP_TIMEOUT_MS);

		setupProcesses.set(setupId, { userId, verifier: authorization.verifier, timer, disposed: false });
		userSetups.set(userId, setupId);
		debug.log('engine', `[${setupId}] Claude sign-in started`);

		ws.emit.user(userId, 'engine:claude-account-setup-url', {
			setupId,
			authUrl: authorization.url
		});
	})

	// Client → Server: submit the code Claude showed after sign-in
	.on('engine:claude-account-setup-submit', {
		data: t.Object({
			setupId: t.String(),
			code: t.String(),
			name: t.String({ minLength: 1 }),
			reauthAccountId: t.Optional(t.Number())
		})
	}, async ({ data, conn }) => {
		const userId = ws.getUserId(conn);
		let entry: SetupProcess;
		try {
			entry = requireSetupSession(data.setupId, setupProcesses);
		} catch {
			ws.emit.user(userId, 'engine:claude-account-setup-error', {
				setupId: data.setupId,
				message: 'Setup session not found or expired'
			});
			return;
		}

		let credential: ClaudeOAuthCredential;
		try {
			credential = await exchangeClaudeCode(data.code, entry.verifier);
		} catch (error) {
			// The session stays open: a mistyped code can be pasted again.
			ws.emit.user(userId, 'engine:claude-account-setup-error', {
				setupId: data.setupId,
				message: error instanceof Error ? error.message : 'Sign-in failed'
			});
			return;
		}

		const result = persistClaudeAccount(credential, data.name, data.reauthAccountId ?? null);
		if (!result.ok) {
			ws.emit.user(userId, 'engine:claude-account-setup-error', { setupId: data.setupId, message: result.error });
			cleanupSetup(data.setupId);
			return;
		}

		debug.log('engine', `[${data.setupId}] Claude sign-in complete (account ${result.accountId})`);
		ws.emit.user(userId, 'engine:claude-account-setup-complete', {
			setupId: data.setupId,
			accountId: result.accountId
		});
		cleanupSetup(data.setupId);
		// The new token can read usage limits; show them without waiting for a poll.
		void usageService.refreshAccount('claude-code', result.accountId);
	})

	// Client → Server: cancel setup
	.on('engine:claude-account-setup-cancel', {
		data: t.Object({
			setupId: t.String()
		})
	}, async ({ data }) => {
		try {
			requireSetupSession(data.setupId, setupProcesses);
		} catch {
			return;
		}
		debug.log('engine', `[${data.setupId}] Setup cancelled by user`);
		cleanupSetup(data.setupId);
	})

	// ═══════════════════════════════════════
	// Event declarations (Server → Client)
	// ═══════════════════════════════════════

	.emit('engine:claude-account-setup-url', t.Object({
		setupId: t.String(),
		authUrl: t.String()
	}))

	.emit('engine:claude-account-setup-complete', t.Object({
		setupId: t.String(),
		accountId: t.Number()
	}))

	.emit('engine:claude-account-setup-error', t.Object({
		setupId: t.String(),
		message: t.String()
	}));
