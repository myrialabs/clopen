import { beforeEach, describe, expect, mock, test } from 'bun:test';

/**
 * Behavior-based tests for audit logging in session-creation paths.
 * 
 * These tests verify that auditLogQueries.logEvent is called with the correct
 * parameters for each session-creation handler, rather than checking source code strings.
 */

// Mock data
const mockUser = {
	id: 'user-123',
	name: 'Test User',
	color: '#FF5733',
	avatar: 'avatar-url',
	createdAt: new Date().toISOString()
};

const mockSessionToken = 'session-token-abc123';
const mockExpiresAt = new Date(Date.now() + 86400000).toISOString();
const mockTokenHash = 'hash-abc123';
const mockIpAddress = '192.168.1.100';

// Track logEvent calls
let logEventCalls: any[] = [];
const mockLogEvent = mock((entry: any) => {
	logEventCalls.push(entry);
	return true;
});

// Mock auth-service functions
const mockCreateOwner = mock(async (_password: string, _meta?: unknown) => ({
	user: mockUser,
	sessionToken: mockSessionToken,
	expiresAt: mockExpiresAt,
	tokenHash: mockTokenHash
}));

const mockCreateOrGetNoAuthOwner = mock(() => ({
	user: mockUser,
	sessionToken: mockSessionToken,
	expiresAt: mockExpiresAt
}));

const mockNeedsSetup = mock(() => true);
const mockGetAuthMode = mock(() => 'none');
let isLocal = true;
let setupCodeValid = true;
let tunnelRunning = false;
let twoFactorOn = false;
let passkeyVerifiedUser = true;
const mockIssueSession = mock(() => ({ user: mockUser, sessionToken: mockSessionToken, expiresAt: mockExpiresAt, tokenHash: mockTokenHash }));
const mockRecordSignIn = mock(() => {});
const mockRecordFailedCodes = mock(() => {});
const mockAlertPasswordChange = mock(() => {});
const mockSetPassword = mock(async (_userId: string, _password: string, _options: { confirmed?: boolean }) => {});
const mockConfirmWithPasskey = mock(async () => {});
const mockRequireCode = mock((_userId: string, code: string) => { if (code !== '123456') throw new Error('That code is not right'); });
const mockMarkOnboardingPending = mock(() => {});
const mockWriteSystemSettings = mock((patch: Record<string, unknown>) => patch);

// Mock settings
let mockSettings: any = { value: JSON.stringify({ authMode: 'required' }) };
const mockSettingsGet = mock((key: string) => mockSettings);
const mockSettingsSet = mock((key: string, value: string) => {
	mockSettings = { key, value, updated_at: new Date().toISOString() };
});

// Mock ws utilities
const mockRawSocket = { remoteAddress: mockIpAddress };
const mockConnection = { raw: mockRawSocket };
const mockSetAuth = mock(() => {});
const mockClearAuth = mock(() => {});
const mockGetRemoteAddress = mock((conn: any) => mockIpAddress);
const mockEmitGlobal = mock(() => {});

// Mock token utilities
const mockHashToken = mock((token: string) => mockTokenHash);

// Setup mocks
mock.module('$backend/database/queries', () => ({
	auditLogQueries: {
		logEvent: mockLogEvent
	},
	authQueries: {
		deleteSessionsExcept: () => 0
	},
	settingsQueries: {
		get: mockSettingsGet,
		set: mockSettingsSet
	}
}));

mock.module('$backend/settings/system-settings', () => ({
	getAuthMode: mockGetAuthMode,
	writeSystemSettings: mockWriteSystemSettings
}));

mock.module('$backend/auth/auth-service', () => ({
	createOwner: mockCreateOwner,
	createOrGetNoAuthOwner: mockCreateOrGetNoAuthOwner,
	needsSetup: mockNeedsSetup,
	markOnboardingPending: mockMarkOnboardingPending,
	loginWithToken: mock(() => ({})),
	checkOwnerPassword: mock(async () => mockUser.id),
	logout: mock(() => {}),
	logoutAllSessions: mock(() => 0),
	logoutOtherSessions: mock(() => 0),
	ownerHasPassword: mock(() => true),
	setPassword: mockSetPassword,
	issueSession: mockIssueSession
}));

class MockTicketEndedError extends Error {
	constructor(message: string, readonly guessedOut: unknown = null) { super(message); }
}

mock.module('$backend/auth/two-factor', () => ({
	isTwoFactorOn: () => twoFactorOn,
	issueTicket: (_userId: string, source: string) => `ticket-${source}`,
	redeemTicket: (_ticket: string, code: string) => {
		if (code === 'last-wrong') throw new MockTicketEndedError('Too many wrong codes. Sign in again.', { userId: mockUser.id });
		if (code !== '123456') throw new Error('That code is not right');
		return { userId: mockUser.id, source: 'password', usedBackupCode: false };
	},
	requireCode: mockRequireCode,
	TicketEndedError: MockTicketEndedError
}));

mock.module('$backend/auth/sign-in-alerts', () => ({
	recordSignIn: mockRecordSignIn,
	recordFailedCodes: mockRecordFailedCodes,
	alertPasskeyAdded: mock(() => {}),
	hasSignedInFrom: () => false,
	alertPasswordChange: mockAlertPasswordChange
}));

mock.module('$backend/auth/setup-code', () => ({
	isSetupCodeValid: mock(() => setupCodeValid),
	clearSetupCode: mock(() => {})
}));

mock.module('$backend/auth/passkeys', () => ({
	confirmOptions: mock(() => ({})),
	confirmWithPasskey: mockConfirmWithPasskey,
	deletePasskey: mock(() => true),
	listPasskeys: mock(() => []),
	loginOptions: mock(() => ({})),
	registerPasskey: mock(async () => ({})),
	registrationOptions: mock(() => ({})),
	verifyPasskeyLogin: mock(async () => ({ userId: mockUser.id, userVerified: passkeyVerifiedUser }))
}));

mock.module('$backend/tunnel/guard', () => ({
	clopenTunnelRunning: mock(() => tunnelRunning)
}));

mock.module('$backend/utils/ws', () => ({
	ws: {
		setAuth: mockSetAuth,
		clearAuth: mockClearAuth,
		getRemoteAddress: mockGetRemoteAddress,
		isLocal: () => isLocal,
		getUserId: () => mockUser.id,
		getSessionTokenHash: () => mockTokenHash,
		invalidateAllExcept: () => 0,
		clearAllAuth: () => 0,
		emit: {
			global: mockEmitGlobal
		}
	}
}));

mock.module('$backend/utils/client-ip', () => ({
	clientIpFromConnection: () => mockIpAddress
}));

mock.module('$backend/auth/tokens', () => ({
	hashToken: mockHashToken,
	getTokenType: mock(() => 'session')
}));

mock.module('$backend/auth/rate-limiter', () => ({
	authRateLimiter: {
		run: async (_ids: string[], _route: string, attempt: () => unknown) => await attempt(),
		check: mock(() => null),
		recordSuccess: mock(() => {}),
		recordFailure: mock(() => {})
	}
}));

// Import the handler after mocks are set up
const { loginHandler } = await import('./login');

describe('Session creation audit logging', () => {
	beforeEach(() => {
		// Clear all mock call history
		logEventCalls = [];
		mockLogEvent.mockClear();
		mockCreateOwner.mockClear();
		mockCreateOrGetNoAuthOwner.mockClear();
		mockSetAuth.mockClear();
		mockGetRemoteAddress.mockClear();
		mockEmitGlobal.mockClear();
		mockHashToken.mockClear();
		
		// Reset settings
		mockSettings = { value: JSON.stringify({ authMode: 'required' }) };
		mockGetAuthMode.mockImplementation(() => 'none');
		isLocal = true;
		setupCodeValid = true;
		tunnelRunning = false;
	});

	test('logs auth:setup event with IP address', async () => {
		// Call the handler
		const handler = (loginHandler as any).httpRoutes.get('auth:setup');
		await handler.handler({
			data: { password: 'correct horse' },
			conn: mockConnection
		});

		// Verify createOwner was called with the chosen password
		expect(mockCreateOwner).toHaveBeenCalledWith('correct horse', expect.anything());

		// Verify logEvent was called with correct parameters
		expect(mockLogEvent).toHaveBeenCalledTimes(1);
		expect(logEventCalls[0]).toMatchObject({
			userId: mockUser.id,
			actorUserId: mockUser.id,
			eventType: 'auth:setup',
			ipAddress: mockIpAddress
		});

		// Verify setAuth was called
		expect(mockSetAuth).toHaveBeenCalled();
	});

	test('logs auth:setup-no-auth event with IP address', async () => {
		// Call the handler
		const handler = (loginHandler as any).httpRoutes.get('auth:setup-no-auth');
		await handler.handler({
			data: {},
			conn: mockConnection
		});

		// Verify createOrGetNoAuthOwner was called
		expect(mockCreateOrGetNoAuthOwner).toHaveBeenCalled();

		// Verify logEvent was called with correct parameters
		expect(mockLogEvent).toHaveBeenCalledTimes(1);
		expect(logEventCalls[0]).toMatchObject({
			userId: mockUser.id,
			actorUserId: mockUser.id,
			eventType: 'auth:setup-no-auth',
			ipAddress: mockIpAddress
		});

		// Verify setAuth was called
		expect(mockSetAuth).toHaveBeenCalled();
	});

	test('logs auth:auto-login-no-auth event with IP address', async () => {
		// Call the handler
		const handler = (loginHandler as any).httpRoutes.get('auth:auto-login-no-auth');
		await handler.handler({
			data: {},
			conn: mockConnection
		});

		// Verify createOrGetNoAuthOwner was called
		expect(mockCreateOrGetNoAuthOwner).toHaveBeenCalled();

		// Verify logEvent was called with correct parameters
		expect(mockLogEvent).toHaveBeenCalledTimes(1);
		expect(logEventCalls[0]).toMatchObject({
			userId: mockUser.id,
			actorUserId: mockUser.id,
			eventType: 'auth:auto-login-no-auth',
			ipAddress: mockIpAddress
		});

		// Verify setAuth was called
		expect(mockSetAuth).toHaveBeenCalled();
	});

	test('auth flow ignores audit log failure result', async () => {
		// logEvent signals a failed write with a falsy return (it never throws —
		// the insert is wrapped internally). The handler must ignore that result.
		mockLogEvent.mockImplementation(() => false);

		// Call the auth:setup handler
		const handler = (loginHandler as any).httpRoutes.get('auth:setup');
		const result = await handler.handler({
			data: { password: 'correct horse' },
			conn: mockConnection
		});

		// Verify the handler completed successfully despite audit log failure
		expect(result).toBeDefined();
		expect(result.user).toEqual(mockUser);
		expect(result.sessionToken).toBe(mockSessionToken);

		// Verify setAuth was still called (auth flow continued)
		expect(mockSetAuth).toHaveBeenCalled();
	});
});

describe('Who may do what from where', () => {
	const route = (name: string) => (loginHandler as any).httpRoutes.get(name).handler;

	beforeEach(() => {
		mockCreateOwner.mockClear();
		mockCreateOrGetNoAuthOwner.mockClear();
		mockWriteSystemSettings.mockClear();
		mockLogEvent.mockImplementation((entry: any) => { logEventCalls.push(entry); return true; });
		mockGetAuthMode.mockImplementation(() => 'none');
		isLocal = true;
		setupCodeValid = true;
		tunnelRunning = false;
	});

	test('setting up from another device needs the setup code', async () => {
		isLocal = false;
		setupCodeValid = false;
		await expect(route('auth:setup')({ data: { password: 'correct horse', setupCode: 'WRONG' }, conn: mockConnection })).rejects.toThrow(/setup code/i);
		expect(mockCreateOwner).not.toHaveBeenCalled();
		setupCodeValid = true;
		await route('auth:setup')({ data: { password: 'correct horse', setupCode: 'GOOD-CODE' }, conn: mockConnection });
		expect(mockCreateOwner).toHaveBeenCalled();
	});

	test('setting up on this machine needs no code', async () => {
		setupCodeValid = false;
		await route('auth:setup')({ data: { password: 'correct horse' }, conn: mockConnection });
		expect(mockCreateOwner).toHaveBeenCalled();
	});

	test('No Login can only be chosen, and auto-login only used, on this machine', async () => {
		isLocal = false;
		await expect(route('auth:setup-no-auth')({ data: {}, conn: mockConnection })).rejects.toThrow(/computer Clopen runs on/);
		await expect(route('auth:auto-login-no-auth')({ data: {}, conn: mockConnection })).rejects.toThrow(/only opens on the computer/);
		expect(mockCreateOrGetNoAuthOwner).not.toHaveBeenCalled();
	});

	test('with sign-in off, another device cannot sign in at all', async () => {
		isLocal = false;
		await expect(route('auth:login-password')({ data: { password: 'x' }, conn: mockConnection })).rejects.toThrow(/only opens on the computer/);
	});

	test('sign-in can only be turned off on this machine, and not while a tunnel exposes Clopen', async () => {
		mockGetAuthMode.mockImplementation(() => 'required');
		isLocal = false;
		await expect(route('auth:set-mode')({ data: { mode: 'none' }, conn: mockConnection })).rejects.toThrow(/Only possible on the computer/);
		isLocal = true;
		tunnelRunning = true;
		await expect(route('auth:set-mode')({ data: { mode: 'none' }, conn: mockConnection })).rejects.toThrow(/tunnel/);
		tunnelRunning = false;
		expect(await route('auth:set-mode')({ data: { mode: 'none' }, conn: mockConnection })).toEqual({ mode: 'none', signedOut: 0 });
		expect(mockWriteSystemSettings).toHaveBeenCalledWith({ authMode: 'none' });
	});
});

describe('Two-step sign-in', () => {
	const call = (name: string, data: Record<string, unknown>) =>
		(loginHandler as any).httpRoutes.get(name).handler({ data, conn: mockConnection });

	beforeEach(() => {
		mockIssueSession.mockClear();
		mockRecordSignIn.mockClear();
		mockRecordFailedCodes.mockClear();
		mockSetAuth.mockClear();
		mockGetAuthMode.mockImplementation(() => 'required');
		twoFactorOn = true;
		passkeyVerifiedUser = true;
	});

	test('the password alone makes no session', async () => {
		expect(await call('auth:login-password', { password: 'x' })).toEqual({ twoFactorTicket: 'ticket-password' });
		expect(mockIssueSession).not.toHaveBeenCalled();
		expect(mockSetAuth).not.toHaveBeenCalled();
	});

	test('the password is enough while it is off', async () => {
		twoFactorOn = false;
		expect((await call('auth:login-password', { password: 'x' })).sessionToken).toBe(mockSessionToken);
		expect(mockRecordSignIn).toHaveBeenCalledTimes(1);
	});

	test('a right code signs in; a wrong one does not', async () => {
		await expect(call('auth:login-two-factor', { ticket: 't', code: '000000' })).rejects.toThrow(/not right/);
		expect(mockSetAuth).not.toHaveBeenCalled();
		expect((await call('auth:login-two-factor', { ticket: 't', code: '123456' })).sessionToken).toBe(mockSessionToken);
		expect(mockSetAuth).toHaveBeenCalledTimes(1);
	});

	test('running out of codes is reported to the owner', async () => {
		await expect(call('auth:login-two-factor', { ticket: 't', code: 'last-wrong' })).rejects.toThrow(/Sign in again/);
		expect(mockRecordFailedCodes).toHaveBeenCalledTimes(1);
	});

	test('a passkey needs a code only when it did not check who was there', async () => {
		expect((await call('auth:passkey-login', {})).sessionToken).toBe(mockSessionToken);
		passkeyVerifiedUser = false;
		expect(await call('auth:passkey-login', {})).toEqual({ twoFactorTicket: 'ticket-passkey' });
	});
});

describe('Changing a forgotten password', () => {
	const change = (data: Record<string, unknown>) =>
		(loginHandler as any).httpRoutes.get('auth:set-password').handler({ data: { newPassword: 'battery staple', ...data }, conn: mockConnection });

	beforeEach(() => {
		for (const fn of [mockSetPassword, mockConfirmWithPasskey, mockRequireCode, mockAlertPasswordChange]) fn.mockClear();
	});

	test('a password alone is never taken as confirmed', async () => {
		await change({ currentPassword: 'x' });
		await change({});
		expect(mockSetPassword.mock.calls.map((call) => call[2].confirmed)).toEqual([false, false]);
	});

	test('a right code stands in for it and the other devices are told; a wrong one changes nothing', async () => {
		await expect(change({ code: '000000' })).rejects.toThrow(/not right/);
		expect(mockSetPassword).not.toHaveBeenCalled();
		expect(mockAlertPasswordChange).not.toHaveBeenCalled();
		await change({ code: '123456' });
		expect(mockSetPassword.mock.calls[0][2].confirmed).toBe(true);
		expect(mockAlertPasswordChange).toHaveBeenCalledTimes(1);
	});

	test('a passkey that is refused changes nothing', async () => {
		mockConfirmWithPasskey.mockImplementationOnce(async () => { throw new Error('did not check'); });
		await expect(change({ passkey: {} })).rejects.toThrow(/did not check/);
		expect(mockSetPassword).not.toHaveBeenCalled();
	});

	test('a code is not spent on a password that cannot be used', async () => {
		await expect(change({ newPassword: 'short', code: '123456' })).rejects.toThrow(/8 characters/);
		expect(mockRequireCode).not.toHaveBeenCalled();
	});
});
