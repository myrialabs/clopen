/**
 * Clopen's ports. One setting, CLOPEN_PORT: the port the browser opens.
 *
 * In production that is the server itself. `bun run dev` serves the page from
 * Vite instead, with the backend behind it DEV_BACKEND_OFFSET ports up — a
 * port nobody opens, so nobody has to set it.
 */

/** `bun run dev` — beside an installed Clopen on 9141, not on it. */
export const DEFAULT_DEV_PORT = 9151;

export const DEV_BACKEND_OFFSET = 10;
