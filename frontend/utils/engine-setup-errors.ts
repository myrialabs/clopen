/**
 * Engine errors name the page that fixes them, and the interface turns that name
 * into a button. The text comes from `backend/engine/engine-setup.ts`.
 */

/** Chats saved before the page was called Agents name it Stack (installs) or Engines (accounts). */
const INSTALL_PATHS = ['Settings → Agents → Install', 'Settings → Stack'];
const ACCOUNT_PATHS = ['Settings → Agents', 'Settings → Engines'];

/** The agent is missing or outdated: installing it is the fix. */
export function isInstallError(text: string | undefined): boolean {
	return Boolean(text && INSTALL_PATHS.some((path) => text.includes(path)));
}

/** Any error Settings → Agents can fix: an install, or an account to connect. */
export function isEngineSetupError(text: string | undefined): boolean {
	return isInstallError(text) || Boolean(text && ACCOUNT_PATHS.some((path) => text.includes(path)));
}
