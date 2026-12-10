// Terminal output detection and ANSI code processing utilities

// Detect ANSI SGR escape sequences (color/style codes) anywhere in the text.
export function hasAnsiCodes(text: string): boolean {
	return /\u001b\[[\d;]*m/.test(text);
}

// Check if content looks like terminal output
export function isTerminalOutput(text: string): boolean {
	// Exclude git diff output - should not be treated as terminal
	if (/^diff --git /m.test(text) || /^@@\s+-\d+.*\+\d+.*@@/m.test(text)) {
		return false;
	}

	// Strong indicators - any of these alone means it's terminal output

	// 1. ANSI escape codes - definitive terminal indicator
	if (/\u001b\[[\d;]*m/.test(text)) {
		return true;
	}

	// 2. Shell prompt at the beginning of a line. Note: '#' is intentionally excluded — it
	// collides with markdown ATX headings ('# Heading'), which would otherwise misclassify a
	// whole markdown message as terminal output.
	if (/^[\s]*[$>%]\s+/m.test(text)) {
		return true;
	}

	// 3. Command execution pattern ($ command or > command)
	if (/^[\s]*[$>]\s+\S+/m.test(text)) {
		return true;
	}

	// Weak indicators - need multiple to be considered terminal
	let weakIndicators = 0;

	// Terminal-specific formatting
	if (/^[\s]*[│├└─┬┴┤┌┐]+/m.test(text)) weakIndicators++; // Box drawing
	if (/^\s*\d+\s*│/m.test(text)) weakIndicators++; // Line numbers with pipe
	if (/^[\s]*\[[\d:]+\]/m.test(text)) weakIndicators++; // [timestamp] format
	if (/^[\s]*(?:✓|✔|✗|✖|⚠|➜|→|▶|•)\s+/m.test(text)) weakIndicators++; // Terminal symbols at line start

	// Terminal-specific output patterns
	if (/^(?:error|ERROR|warn|WARN|info|INFO|debug|DEBUG):/m.test(text)) weakIndicators++;
	if (/^\s*at\s+\S+\s+\([^)]+:\d+:\d+\)/m.test(text)) weakIndicators++; // Stack traces
	if (/^[\s]*\+\s+\d+ms/m.test(text)) weakIndicators++; // Timing info

	// Need at least 3 weak indicators for terminal detection
	// This prevents normal text about packages from being detected as terminal
	return weakIndicators >= 3;
}

// Foreground colours (30–37, 90–97) as CSS classes, readable in both modes.
const FOREGROUND: Record<number, string> = {
	30: 'text-slate-800 dark:text-slate-200', // black - improved contrast
	31: 'text-red-600 dark:text-red-400', // red
	32: 'text-green-600 dark:text-green-400', // green
	33: 'text-yellow-700 dark:text-yellow-300', // yellow - better visibility
	34: 'text-blue-600 dark:text-blue-400', // blue
	35: 'text-purple-600 dark:text-purple-400', // magenta
	36: 'text-cyan-600 dark:text-cyan-400', // cyan
	37: 'text-slate-600 dark:text-slate-200', // white - improved contrast
	90: 'text-slate-500 dark:text-slate-500', // bright black (gray)
	91: 'text-red-500 dark:text-red-300', // bright red
	92: 'text-green-500 dark:text-green-300', // bright green
	93: 'text-yellow-600 dark:text-yellow-200', // bright yellow
	94: 'text-blue-500 dark:text-blue-300', // bright blue
	95: 'text-purple-500 dark:text-purple-300', // bright magenta
	96: 'text-cyan-500 dark:text-cyan-300', // bright cyan
	97: 'text-slate-900 dark:text-slate-100' // bright white
};

/** The 256-colour palette's first 16 entries are the classic colours. */
const PALETTE_16 = [30, 31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96, 97];

interface SgrState {
	bold: boolean;
	dim: boolean;
	italic: boolean;
	underline: boolean;
	colorClass: string;
	rgb: string;
}

const PLAIN: SgrState = { bold: false, dim: false, italic: false, underline: false, colorClass: '', rgb: '' };

/**
 * Apply one SGR sequence's parameters. Extended colours (`38;5;n`,
 * `38;2;r;g;b`, and their background `48;…` forms) carry their own numbers,
 * which must be consumed with them — read one by one, the `2` of a truecolour
 * sequence would be taken for "dim".
 */
function applySgr(state: SgrState, params: number[]): SgrState {
	const next = { ...state };
	for (let i = 0; i < params.length; i++) {
		const code = params[i];
		if (code === 0) Object.assign(next, PLAIN);
		else if (code === 1) next.bold = true;
		else if (code === 2) next.dim = true;
		else if (code === 3) next.italic = true;
		else if (code === 4) next.underline = true;
		else if (code === 22) { next.bold = false; next.dim = false; }
		else if (code === 23) next.italic = false;
		else if (code === 24) next.underline = false;
		else if (code === 39) { next.colorClass = ''; next.rgb = ''; }
		else if (FOREGROUND[code]) { next.colorClass = FOREGROUND[code]; next.rgb = ''; }
		else if (code === 38 || code === 48) {
			const mode = params[i + 1];
			if (mode === 5) {
				const index = params[i + 2];
				if (code === 38 && index !== undefined && index < 16) { next.colorClass = FOREGROUND[PALETTE_16[index]]; next.rgb = ''; }
				i += 2;
			} else if (mode === 2) {
				const [r, g, b] = params.slice(i + 2, i + 5);
				if (code === 38 && [r, g, b].every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
					next.rgb = `rgb(${r}, ${g}, ${b})`;
					next.colorClass = '';
				}
				i += 4;
			}
		}
		// Backgrounds and anything else are left out: the panel keeps its own.
	}
	return next;
}

function openSpan(state: SgrState): string {
	const classes = [
		state.bold && 'font-bold',
		state.dim && 'opacity-60',
		state.italic && 'italic',
		state.underline && 'underline',
		state.colorClass
	].filter(Boolean).join(' ');
	if (!classes && !state.rgb) return '';
	return `<span${classes ? ` class="${classes}"` : ''}${state.rgb ? ` style="color: ${state.rgb}"` : ''}>`;
}

/**
 * Render ANSI colours and styles as HTML. One span at a time: every change of
 * style closes the previous one, so a log that switches colour per character
 * (a gradient banner) stays one flat run of spans, not thousands nested ones
 * whose dim opacity multiplies into invisible text.
 */
export function processAnsiCodes(text: string): string {
	// Escape HTML first to prevent content (e.g. HTML tags in diffs) from being
	// rendered as actual DOM elements when using {@html}. The escape character
	// itself is not affected.
	const escaped = escapeHtml(text);
	let state = PLAIN;
	let open = false;
	const html = escaped.replace(/\u001b\[([0-9;]*)m/g, (_match, codes: string) => {
		const params = codes === '' ? [0] : codes.split(';').map((code) => (code === '' ? 0 : Number(code)));
		state = applySgr(state, params);
		const close = open ? '</span>' : '';
		const span = openSpan(state);
		open = span !== '';
		return close + span;
	});
	return open ? `${html}</span>` : html;
}

/**
 * Command output as plain lines: a carriage return rewrites its line (progress
 * bars), and escape sequences other than colours are dropped — colours are
 * rendered by processAnsiCodes.
 */
export function cleanTerminalOutput(text: string): string {
	return text
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
		.replace(/\u001b\[[0-9;?<=>]*[ -/]*[A-Za-ln-z@`{|}~]/g, '')
		// Two-character escapes: reset (ESC c), save/restore cursor, charset picks.
		.replace(/\u001b(?:[()*+][0-9A-Za-z]|[78=>cDEHMNOZ])/g, '')
		.split('\n')
		.map((line) => {
			const parts = line.replace(/\r$/, '').split('\r');
			return parts[parts.length - 1];
		})
		.join('\n');
}

// Format terminal output with proper styling
export function formatTerminalOutput(text: string): string {
	const processedAnsi = processAnsiCodes(text);
	return `<div class="font-mono text-sm whitespace-pre-wrap terminal-output bg-slate-100 dark:bg-slate-900 text-slate-900 dark:text-slate-100 p-4 rounded-lg overflow-x-auto border border-slate-300 dark:border-slate-700">${processedAnsi}</div>`;
}

// Escape HTML entities for security
export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}