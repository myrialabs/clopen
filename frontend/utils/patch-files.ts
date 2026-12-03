/**
 * A patch or diff file, split into the files it touches. Each part keeps its
 * own `---`/`+++` headers and hunks, ready for `splitUnifiedPatch`.
 */

export interface PatchFile {
	/** The file's path after the change (before it, for a deletion). */
	path: string;
	body: string;
}

function pathFromHeader(line: string): string | null {
	const match = /^(?:\+\+\+|---) (?:[ab]\/)?(.+?)(?:\t.*)?$/.exec(line);
	if (!match || match[1] === '/dev/null') return null;
	return match[1];
}

export function splitPatchFiles(text: string): PatchFile[] {
	const lines = text.split('\n');
	const files: PatchFile[] = [];
	let current: string[] = [];

	const flush = () => {
		if (current.length === 0) return;
		const body = current.join('\n');
		const header = (prefix: string) => current.find((line) => line.startsWith(prefix));
		const gitHeader = header('diff --git ');
		const path =
			pathFromHeader(header('+++ ') ?? '') ??
			pathFromHeader(header('--- ') ?? '') ??
			(gitHeader ? /^diff --git a\/(.+?) b\//.exec(gitHeader)?.[1] ?? null : null);
		if (body.includes('\n@@') || body.startsWith('@@')) files.push({ path: path ?? 'patch', body });
		current = [];
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		// A new file starts at `diff --git`, or at a `---`/`+++` header pair when
		// the patch has no git lines. Only once the file before it has hunks —
		// a git header's own `---` belongs to the file it opens.
		const startsFile = line.startsWith('diff ') || (line.startsWith('--- ') && !!lines[index + 1]?.startsWith('+++ '));
		if (startsFile && current.some((seen) => seen.startsWith('@@'))) flush();
		current.push(line);
	}
	flush();
	return files;
}
