/**
 * Show `clopen-detach` by name.
 *
 * Engines call it by its full path (backend/agent-processes/launcher.ts) —
 * `~/.clopen/detach/clopen-detach npm run dev`, or on Windows
 * `& "C:\…\clopen-detach.cmd" npm run dev`. The path is what makes the call
 * work in every shell; to a reader it is noise. Only what is displayed is
 * shortened: the command an engine ran is kept as it was.
 */

// A quoted path may hold spaces; a bare one may not. PowerShell's call operator goes with it.
const DETACH_CALL = /(?:(?<!&)&\s+)?(?:(["'])[^"'\n]*?[\\/]clopen-detach(?:\.cmd)?\1|(?:[^\s"']*[\\/])?clopen-detach(?:\.cmd)?)(?=\s|$)/g;

export function shortenDetachCommand(command: string): string {
	return command.replace(DETACH_CALL, 'clopen-detach');
}
