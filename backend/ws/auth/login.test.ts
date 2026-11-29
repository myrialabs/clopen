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
	loginWithPassword: mock(async () => ({})),
	logout: mock(() => {}),
	logoutAllSessions: mock(() => 0),
	regeneratePAT: mock(() => 'new-pat'),
	ownerHasPassword: mock(() => true),
	setPassword: mock(async () => {}),
	issueSession: mock(() => ({}))
}));

mock.module('$backend/auth/setup-code', () => ({
	isSetupCodeValid: mock(() => setupCodeValid),
	clearSetupCode: mock(() => {})
}));

mock.module('$backend/auth/passkeys', () => ({
	deletePasskey: mock(() => true),
	listPasskeys: mock(() => []),
	loginOptions: mock(() => ({})),
	registerPasskey: mock(async () => ({})),
	registrationOptions: mock(() => ({})),
	verifyPasskeyLogin: mock(async () => mockUser.id)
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
