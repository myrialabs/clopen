/**
 * Git Output Parser
 * Parses git CLI output into structured data
 */

import type {
	GitFileChange,
	GitStatus,
	GitBranch,
	GitBranchInfo,
	GitFileDiff,
	GitDiffHunk,
	GitDiffLine,
	GitCommit,
	GitRemote,
	GitStashEntry,
	GitConflictMarker,
	GitReflogEntry,
	GitPathCommit,
	GitBlame,
	GitBlameCommit
} from '$shared/types/git';

const GIT_ESCAPES: Record<string, string> = {
	a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"'
};

/**
 * Unescape git backslash sequences (octal escapes, \n, \t, \\, \").
 * Used for paths that were inside git quotes.
 *
 * An octal escape is one BYTE of the UTF-8 name, not a character: `é` arrives as
 * `\303\251`. So runs of them are collected and decoded together.
 */
function unescapeGitPath(p: string): string {
	return p.replace(/(?:\\[0-7]{3})+|\\(.)/g, (match, escaped?: string) =>
		escaped !== undefined
			? GIT_ESCAPES[escaped] ?? escaped
			: Buffer.from(match.slice(1).split('\\').map((octal) => parseInt(octal, 8))).toString('utf8')
	);
}

/**
 * Unquote a git path that may be wrapped in double quotes.
 * Git quotes paths containing spaces, non-ASCII chars, etc.
 * e.g. `"public-2/myrialabs (1).jpeg"` → `public-2/myrialabs (1).jpeg`
 */
export function unquoteGitPath(p: string): string {
	if (p.startsWith('"') && p.endsWith('"')) {
		return unescapeGitPath(p.slice(1, -1));
	}
	return p;
}

/**
 * Parse `git status --porcelain=v1 -z` output.
 *
 * `-z` because it is the only form that prints names verbatim. The line-based
 * one quotes them and joins a rename with ` -> `, which a file name may contain.
 */
export function parseStatus(output: string): GitStatus {
	const staged: GitFileChange[] = [];
	const unstaged: GitFileChange[] = [];
	const untracked: GitFileChange[] = [];
	const conflicted: GitFileChange[] = [];

	const records = output.split('\0');

	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (!record) continue;
		const indexStatus = record[0];
		const workingStatus = record[1];
		const path = record.substring(3);
		// A rename or copy is followed by a record holding the old name alone.
		const isRename = /[RC]/.test(indexStatus + workingStatus);
		const oldPath = isRename ? records[++i] : undefined;

		const change: GitFileChange = { path, indexStatus, workingStatus, oldPath };

		// Conflict detection (both modified, etc.)
		if (
			(indexStatus === 'U' || workingStatus === 'U') ||
			(indexStatus === 'A' && workingStatus === 'A') ||
			(indexStatus === 'D' && workingStatus === 'D')
		) {
			conflicted.push(change);
			continue;
		}

		// Untracked
		if (indexStatus === '?' && workingStatus === '?') {
			untracked.push(change);
			continue;
		}

		// Staged changes (index status is not space or ?)
		if (indexStatus !== ' ' && indexStatus !== '?') {
			staged.push(change);
		}

		// Unstaged changes (working tree status is not space)
		if (workingStatus !== ' ' && workingStatus !== '?') {
			unstaged.push(change);
		}
	}

	return { staged, unstaged, untracked, conflicted };
}

/**
 * Parse `git for-each-ref` output for branches into structured info.
 *
 * Expects lines in the custom format produced by `gitService.getBranches`:
 *   - local:  `*|main|abc1234|commit subject|2024-01-15T10:30:00+07:00`
 *              ` |dev |abc1234|another subject|2024-01-14T09:00:00+07:00`
 *   - remote: `origin/main|abc1234|commit subject|2024-01-15T10:30:00+07:00`
 *
 * The date is strict ISO 8601 and never contains `|`, so `lastIndexOf('|')`
 * safely extracts it. The subject (which may itself contain `|`) is kept
 * whole by limiting the head split to 4 / 3 parts.
 */
export function parseBranches(localOutput: string, remoteOutput: string): GitBranchInfo {
	const local: GitBranch[] = [];
	const remote: GitBranch[] = [];
	let current = '';

	// Parse local branches
	const localLines = localOutput.split('\n').filter(Boolean);
	for (const line of localLines) {
		// The upstream is appended after a 0x1F unit separator rather than another
		// `|`, because the subject in the middle of the line can contain `|` and
		// the legacy fields are still split positionally.
		const [legacy, upstreamField = ''] = line.split('\x1f');

		const dateSep = legacy.lastIndexOf('|');
		if (dateSep === -1) continue;
		const lastCommitDate = legacy.substring(dateSep + 1);
		const head = legacy.substring(0, dateSep);

		// head = "<*>|<name>|<hash>|<subject>"
		const parts = head.split('|', 4);
		if (parts.length < 4) continue;
		const isCurrent = parts[0] === '*';
		const name = parts[1];
		const lastCommit = parts[2];
		const lastCommitMessage = parts[3];

		if (isCurrent) current = name;

		const branch: GitBranch = {
			name,
			isCurrent,
			isRemote: false,
			ahead: 0,
			behind: 0,
			lastCommit,
			lastCommitMessage,
			lastCommitDate
		};
		if (upstreamField.trim()) branch.upstream = upstreamField.trim();

		local.push(branch);
	}

	// Parse remote branches
	const remoteLines = remoteOutput.split('\n').filter(Boolean);
	for (const line of remoteLines) {
		const dateSep = line.lastIndexOf('|');
		if (dateSep === -1) continue;
		const lastCommitDate = line.substring(dateSep + 1);
		const head = line.substring(0, dateSep);

		// head = "<name>|<hash>|<subject>"
		const parts = head.split('|', 3);
		if (parts.length < 3) continue;
		const name = parts[0];
		// Skip symbolic HEAD pointers like `origin/HEAD -> origin/main`
		// (these only show up in the old `git branch -r` output, not in
		// `for-each-ref refs/remotes/`, but guard anyway).
		if (name.endsWith('/HEAD')) continue;
		const lastCommit = parts[1];
		const lastCommitMessage = parts[2];

		remote.push({
			name,
			isCurrent: false,
			isRemote: true,
			ahead: 0,
			behind: 0,
			lastCommit,
			lastCommitMessage,
			lastCommitDate
		} as GitBranch);
	}

	return { current, local, remote, ahead: 0, behind: 0 };
}

/**
 * Parse `git rev-list --left-right --count` output for ahead/behind
 */
export function parseAheadBehind(output: string): { ahead: number; behind: number } {
	const trimmed = output.trim();
	if (!trimmed) return { ahead: 0, behind: 0 };

	const parts = trimmed.split(/\s+/);
	return {
		ahead: parseInt(parts[0]) || 0,
		behind: parseInt(parts[1]) || 0
	};
}

/**
 * Parse unified diff output into structured data
 */
export function parseDiff(output: string): GitFileDiff[] {
	const files: GitFileDiff[] = [];
	if (!output.trim()) return files;

	const diffSections = output.split(/^diff --git /m).filter(Boolean);

	for (const section of diffSections) {
		const lines = section.split('\n');
		const headerLine = lines[0]; // a/file b/file (may be quoted)

		// Parse file paths — handle both quoted and unquoted forms
		// Quoted: "a/path with spaces" "b/path with spaces"
		// Unquoted: a/file b/file
		// Each side is quoted on its own: renaming `x.txt` to `café.txt` quotes one.
		let oldPath: string;
		let newPath: string;
		const headerMatch = headerLine.match(/^("a\/(?:[^"\\]|\\.)*"|a\/.+?)\s+("b\/(?:[^"\\]|\\.)*"|b\/.+?)\s*$/);
		if (headerMatch) {
			oldPath = unquoteGitPath(headerMatch[1]).slice(2);
			newPath = unquoteGitPath(headerMatch[2]).slice(2);
		} else {
			const pathMatch = headerLine.match(/a\/(.+?) b\/(.+)/);
			if (!pathMatch) continue;
			oldPath = pathMatch[1];
			newPath = pathMatch[2];
		}

		// Detect binary
		const isBinary = section.includes('Binary files');
		if (isBinary) {
			files.push({ oldPath, newPath, status: 'M', hunks: [], isBinary: true });
			continue;
		}

		// Detect status from diff header
		let status = 'M';
		if (section.includes('new file mode')) status = 'A';
		else if (section.includes('deleted file mode')) status = 'D';
		else if (section.includes('rename from')) status = 'R';

		// Parse hunks
		const hunks: GitDiffHunk[] = [];
		let currentHunk: GitDiffHunk | null = null;
		let oldLineNum = 0;
		let newLineNum = 0;

		for (const line of lines) {
			// Hunk header: @@ -oldStart,oldLines +newStart,newLines @@ optional context
			const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
			if (hunkMatch) {
				if (currentHunk) hunks.push(currentHunk);

				const oldStart = parseInt(hunkMatch[1]);
				const oldLines = parseInt(hunkMatch[2] ?? '1');
				const newStart = parseInt(hunkMatch[3]);
				const newLines = parseInt(hunkMatch[4] ?? '1');
				const header = hunkMatch[5]?.trim() || '';

				currentHunk = { oldStart, oldLines, newStart, newLines, header, lines: [] };
				oldLineNum = oldStart;
				newLineNum = newStart;
				continue;
			}

			if (!currentHunk) continue;

			if (line.startsWith('+')) {
				currentHunk.lines.push({
					type: 'add',
					content: line.substring(1),
					newLineNumber: newLineNum++
				});
			} else if (line.startsWith('-')) {
				currentHunk.lines.push({
					type: 'delete',
					content: line.substring(1),
					oldLineNumber: oldLineNum++
				});
			} else if (line.startsWith(' ') || line === '') {
				currentHunk.lines.push({
					type: 'context',
					content: line.substring(1),
					oldLineNumber: oldLineNum++,
					newLineNumber: newLineNum++
				});
			} else if (line.startsWith('\\')) {
				// "\ No newline at end of file"
				currentHunk.lines.push({
					type: 'header',
					content: line
				});
			}
		}

		if (currentHunk) hunks.push(currentHunk);

		files.push({ oldPath, newPath, status, hunks, isBinary: false });
	}

	return files;
}

/**
 * Parse `git log --format` output
 */
export function parseLog(output: string): GitCommit[] {
	const commits: GitCommit[] = [];
	if (!output.trim()) return commits;

	// Format: hash|shortHash|author|email|date|parents|refs\nsubject\0
	const SEPARATOR = '|||';
	const entries = output.split('\0').map(e => e.trim()).filter(Boolean);

	for (const entry of entries) {
		const firstNewline = entry.indexOf('\n');
		const headerLine = firstNewline >= 0 ? entry.substring(0, firstNewline) : entry;
		const message = firstNewline >= 0 ? entry.substring(firstNewline + 1).trim() : '';

		const parts = headerLine.split(SEPARATOR);
		if (parts.length < 6) continue;

		commits.push({
			hash: parts[0],
			hashShort: parts[1],
			author: parts[2],
			authorEmail: parts[3],
			date: parts[4],
			parents: parts[5] ? parts[5].split(' ').filter(Boolean) : [],
			refs: parts[6] ? parts[6].split(', ').filter(Boolean) : [],
			message
		});
	}

	return commits;
}

/**
 * Parse `git remote -v` output
 */
export function parseRemotes(output: string): GitRemote[] {
	const remoteMap = new Map<string, GitRemote>();
	const lines = output.split('\n').filter(Boolean);

	for (const line of lines) {
		const match = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
		if (!match) continue;

		const [, name, url, type] = match;
		if (!remoteMap.has(name)) {
			remoteMap.set(name, { name, fetchUrl: '', pushUrl: '' });
		}

		const remote = remoteMap.get(name)!;
		if (type === 'fetch') remote.fetchUrl = url;
		else remote.pushUrl = url;
	}

	return Array.from(remoteMap.values());
}

/**
 * Parse `git stash list` output.
 *
 * Expects lines in the custom format produced by `git stash list --format="%gd: %gs | %cI"`:
 *   `stash@{0}: WIP on main: abc1234 message | 2024-01-15T10:30:00+07:00`
 *
 * The ` | ` separator is safe because `%cI` (strict ISO 8601) never contains it.
 * Falls back to the plain format (`stash@{N}: message`) when the separator is
 * missing — e.g. older snapshots or a git version that ignores `--format`.
 */
export function parseStashList(output: string): GitStashEntry[] {
	const entries: GitStashEntry[] = [];
	const lines = output.split('\n').filter(Boolean);

	for (const line of lines) {
		const sepIdx = line.lastIndexOf(' | ');
		const head = sepIdx === -1 ? line : line.substring(0, sepIdx);
		const date = sepIdx === -1 ? '' : line.substring(sepIdx + 3);

		const match = head.match(/^stash@\{(\d+)\}:\s*(.+)$/);
		if (match) {
			entries.push({
				index: parseInt(match[1]),
				message: match[2],
				date
			});
		}
	}

	return entries;
}

/**
 * Parse conflict markers from file content
 */
/**
 * Conflict markers are exactly seven repeated characters followed by a space or
 * the end of the line. Matching a bare `startsWith('<<<<<<<')` also fires on
 * ordinary content — an eight-arrow ASCII divider, a diff quoted inside a
 * markdown file — and turns a clean file into a phantom conflict.
 */
const MARKER_OURS = /^<{7}(?:[ \t\r]|$)/;
const MARKER_BASE = /^\|{7}(?:[ \t\r]|$)/;
const MARKER_SEP = /^={7}(?:[ \t\r]|$)/;
const MARKER_THEIRS = /^>{7}(?:[ \t\r]|$)/;

/**
 * True when the text still contains an unresolved conflict block. Used as a
 * guard before staging: `git add` happily records a file that still has markers
 * in it, which silently commits `<<<<<<<` into the tree.
 */
export function hasConflictMarkers(content: string): boolean {
	return parseConflictMarkers(content).length > 0;
}

export function parseConflictMarkers(content: string): GitConflictMarker[] {
	const markers: GitConflictMarker[] = [];
	const lines = content.split('\n');

	let i = 0;
	while (i < lines.length) {
		if (!MARKER_OURS.test(lines[i])) {
			i++;
			continue;
		}

		const ourStart = i;
		let baseStart: number | undefined;
		let separatorIndex = -1;
		let theirEnd = -1;
		let restartAt = -1;

		let j = i + 1;
		while (j < lines.length) {
			const line = lines[j];
			if (MARKER_OURS.test(line)) {
				// A second opener before this one closed means the first was never a
				// real conflict. Drop it and re-scan from the opener we just found.
				restartAt = j;
				break;
			}
			if (MARKER_BASE.test(line)) baseStart = j;
			else if (MARKER_SEP.test(line)) separatorIndex = j;
			else if (MARKER_THEIRS.test(line)) {
				theirEnd = j;
				break;
			}
			j++;
		}

		if (restartAt >= 0) {
			i = restartAt;
			continue;
		}

		if (separatorIndex < 0 || theirEnd < 0) {
			i = ourStart + 1;
			continue;
		}

		const ourContentEnd = baseStart !== undefined ? baseStart : separatorIndex;
		const marker: GitConflictMarker = {
			ourStart,
			ourEnd: separatorIndex,
			theirStart: separatorIndex,
			theirEnd,
			ourContent: lines.slice(ourStart + 1, ourContentEnd).join('\n'),
			theirContent: lines.slice(separatorIndex + 1, theirEnd).join('\n')
		};

		if (baseStart !== undefined) {
			marker.baseStart = baseStart;
			marker.baseContent = lines.slice(baseStart + 1, separatorIndex).join('\n');
		}

		markers.push(marker);
		i = theirEnd + 1;
	}

	return markers;
}

/**
 * Parse `git reflog --format=%H|||%h|||%gd|||%gs|||%cI`.
 *
 * `%gs` (the reflog subject) already carries both halves — "commit: fix thing",
 * "rebase (finish): returning to refs/heads/main" — so we split on the first
 * ": " to separate the action from the description.
 */
export function parseReflog(output: string): GitReflogEntry[] {
	const SEPARATOR = '|||';
	const entries: GitReflogEntry[] = [];

	for (const line of output.split('\n')) {
		if (!line.trim()) continue;
		const parts = line.split(SEPARATOR);
		if (parts.length < 5) continue;
		const [hash, hashShort, selector, gs, date] = parts;
		const colon = gs.indexOf(': ');
		entries.push({
			hash,
			hashShort,
			selector,
			action: colon >= 0 ? gs.slice(0, colon) : gs,
			subject: colon >= 0 ? gs.slice(colon + 2) : '',
			date
		});
	}

	return entries;
}

/**
 * Parse `git ls-files -u -z`: one row per unmerged *stage* (1 = base, 2 = ours,
 * 3 = theirs), so a path shows up two or three times. Which stages are present
 * is what distinguishes a both-modified conflict from a delete/modify one, and
 * unlike `git status` this never omits a path whose working-tree file is gone.
 */
export function parseUnmergedStages(output: string): Map<string, Set<number>> {
	const stages = new Map<string, Set<number>>();

	for (const row of output.split('\0')) {
		if (!row.trim()) continue;
		// "<mode> <sha> <stage>\t<path>"
		const tab = row.indexOf('\t');
		if (tab < 0) continue;
		const meta = row.slice(0, tab).trim().split(/\s+/);
		const path = row.slice(tab + 1);
		const stage = Number(meta[2]);
		if (!path || !Number.isInteger(stage)) continue;
		const set = stages.get(path) ?? new Set<number>();
		set.add(stage);
		stages.set(path, set);
	}

	return stages;
}

/** Field and record separators for `parsePathLog`'s format. */
export const PATH_LOG_FORMAT = '%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s';

/**
 * Parse `git log --format=PATH_LOG_FORMAT --name-status -z -- <path>`.
 *
 * Each record is the header, a NUL, then the name-status entries as
 * NUL-separated fields: a status, then one path — or two for a rename or a
 * copy, which is how `--follow` shows where the file came from.
 */
export function parsePathLog(output: string): GitPathCommit[] {
	const commits: GitPathCommit[] = [];
	for (const record of output.split('\x1e')) {
		if (!record.trim()) continue;
		const headerEnd = record.indexOf('\0');
		const header = headerEnd >= 0 ? record.slice(0, headerEnd) : record;
		const parts = header.split('\x1f');
		if (parts.length < 7) continue;

		const fields = (headerEnd >= 0 ? record.slice(headerEnd + 1) : '').replace(/^\n/, '').split('\0');
		const paths: string[] = [];
		for (let i = 0; i < fields.length; ) {
			const status = fields[i];
			if (!status) { i++; continue; }
			const pathCount = /^[RC]/.test(status) ? 2 : 1;
			for (const path of fields.slice(i + 1, i + 1 + pathCount)) {
				if (path && !paths.includes(path)) paths.push(path);
			}
			i += 1 + pathCount;
		}

		commits.push({
			hash: parts[0],
			hashShort: parts[1],
			author: parts[2],
			authorEmail: parts[3],
			date: parts[4],
			parents: parts[5] ? parts[5].split(' ').filter(Boolean) : [],
			message: parts.slice(6).join('\x1f'),
			paths
		});
	}
	return commits;
}

/** The hash `git blame` gives lines that are not in any commit. */
const UNCOMMITTED_HASH = /^0+$/;

/**
 * Parse `git blame --porcelain`.
 *
 * Every line starts with `<hash> <orig> <final> [<count>]`; the commit's
 * details (`author`, `summary`, …) follow only the first time that commit
 * appears, and the line's text follows a tab.
 */
export function parseBlamePorcelain(output: string): GitBlame {
	const commits: GitBlameCommit[] = [];
	const indexOf = new Map<string, number>();
	const lines: number[] = [];
	let current: GitBlameCommit | null = null;
	let finalLine = 0;

	for (const row of output.split('\n')) {
		if (row.startsWith('\t')) {
			if (current && finalLine > 0) lines[finalLine - 1] = indexOf.get(current.hash) ?? 0;
			continue;
		}
		const header = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)/.exec(row);
		if (header) {
			const hash = header[1];
			finalLine = Number(header[2]);
			let index = indexOf.get(hash);
			if (index === undefined) {
				index = commits.length;
				indexOf.set(hash, index);
				commits.push({ hash, author: '', authorEmail: '', time: 0, summary: '', uncommitted: UNCOMMITTED_HASH.test(hash) });
			}
			current = commits[index];
			continue;
		}
		if (!current) continue;
		const space = row.indexOf(' ');
		const key = space >= 0 ? row.slice(0, space) : row;
		const value = space >= 0 ? row.slice(space + 1) : '';
		if (key === 'author') current.author = value;
		else if (key === 'author-mail') current.authorEmail = value.replace(/^<|>$/g, '');
		else if (key === 'author-time') current.time = Number(value) * 1000;
		else if (key === 'summary') current.summary = value;
	}

	// A line git did not report (it never happens, but an index must be valid).
	for (let i = 0; i < lines.length; i++) if (lines[i] === undefined) lines[i] = 0;
	return { commits, lines };
}
