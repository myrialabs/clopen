import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { needsSetup, getUserById, isOnboardingComplete, markOnboardingComplete, ownerHasPassword } from '$backend/auth/auth-service';
import { hasPasskeys } from '$backend/auth/passkeys';
import { getAuthMode } from '$backend/settings/system-settings';
import { blockedAddress } from '$backend/auth/ip-allowlist';
import { clientIpFromConnection } from '$backend/utils/client-ip';
import { ws } from '$backend/utils/ws';

export const statusHandler = createRouter()
	.http('auth:status', {
		data: t.Object({}),
		response: t.Object({
			needsSetup: t.Boolean(),
			onboardingComplete: t.Boolean(),
			authenticated: t.Boolean(),
			authMode: t.Union([t.Literal('none'), t.Literal('required')]),
			/** This browser runs on the machine Clopen runs on (backend/auth/access.ts). */
			local: t.Boolean(),
			/** The owner has a password (an older install may only have an access token). */
			hasPassword: t.Boolean(),
			/** At least one passkey exists, so the sign-in screen offers one. */
			hasPasskeys: t.Boolean(),
			/** Setting up from here needs the code in the server log. */
			setupCodeRequired: t.Boolean(),
			/** This device's address, when it is not on the allowed list; nothing else works then. */
			blockedIp: t.Union([t.String(), t.Null()]),
			user: t.Optional(t.Object({
				id: t.String(),
				name: t.String(),
				color: t.String(),
				avatar: t.String(),
				createdAt: t.String()
			}))
		})
	}, async ({ conn }) => {
		const setup = needsSetup();
		// Deliberately NOT wrapped in a try/catch: if onboarding state cannot be
		// read, this request must fail so the client keeps its current screen.
		// Reporting "not onboarded" on a read error is what used to drop working
		// installs into the setup wizard.
		const onboardingDone = isOnboardingComplete();
		const authMode = getAuthMode();
		const authenticated = ws.isAuthenticated(conn);

		let user = undefined;
		if (authenticated) {
			const state = ws.getConnectionState(conn);
			if (state?.userId) {
				const dbUser = getUserById(state.userId);
				if (dbUser) {
					user = dbUser;
				}
			}
		}

		const local = ws.isLocal(conn);
		return {
			needsSetup: setup,
			onboardingComplete: onboardingDone,
			authenticated,
			authMode,
			local,
			hasPassword: !setup && ownerHasPassword(),
			hasPasskeys: !setup && hasPasskeys(),
			setupCodeRequired: setup && !local,
			blockedIp: blockedAddress({ local, clientIp: clientIpFromConnection(conn) }),
			user
		};
	})

	// Mark the setup wizard as finished.
	//
	// The server owns this marker rather than letting the client write the raw
	// settings key: the wizard may only be dismissed once persistence is
	// confirmed, otherwise a failed write drops the user straight back into it on
	// the next refresh — silently, because the old client-side write was
	// fire-and-forget. The response echoes the stored state so the client can
	// verify instead of assume.
	.http('auth:complete-onboarding', {
		data: t.Object({}),
		response: t.Object({
			onboardingComplete: t.Boolean()
		})
	}, async () => {
		markOnboardingComplete();
		return { onboardingComplete: isOnboardingComplete() };
	});
