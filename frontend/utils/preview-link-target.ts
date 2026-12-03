/**
 * Where a link in a preview points, as paths in the project. Pure, so the
 * rules can be tested without a browser; `preview-links.ts` acts on them.
 */

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

function dirname(path: string): string {
	const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
	return index > 0 ? path.slice(0, index) : '';
}

/** Join and normalise `.` and `..` in a path made of `/` segments. */
function resolvePath(base: string, relative: string): string {
	const absolute = relative.startsWith('/') && base === '';
	const segments = (absolute ? relative : `${base}/${relative}`).split('/');
	const out: string[] = [];
	for (const segment of segments) {
		if (segment === '..') out.pop();
		else if (segment && segment !== '.') out.push(segment);
	}
	return `/${out.join('/')}`;
}

export interface LinkTarget {
	/** Paths a file named by the link could be at, most likely first. */
	candidates: string[];
	/** The part after `#`, decoded. */
	fragment: string;
}

/**
 * Where a link might point in the project, or null when it can only be an
 * address elsewhere (another site, a mail address).
 */
export function linkCandidates(href: string, documentPath: string, projectPath: string, ownOrigin = typeof location === 'undefined' ? '' : location.origin): LinkTarget | null {
	const hashAt = href.indexOf('#');
	const fragment = hashAt >= 0 ? decodeURIComponentSafe(href.slice(hashAt + 1)) : '';
	const withoutFragment = hashAt >= 0 ? href.slice(0, hashAt) : href;
	const documentDir = dirname(documentPath);
	const roots = [documentDir];
	// From the document's folder up to the project's root, so a path made up
	// from the project's top still finds its file.
	for (let dir = documentDir; dir.length > projectPath.length && dir.startsWith(projectPath); ) {
		dir = dirname(dir);
		roots.push(dir);
	}

	let pathPart: string;
	let relativeToDocument = false;
	if (!SCHEME.test(withoutFragment)) {
		const query = withoutFragment.indexOf('?');
		pathPart = decodeURIComponentSafe(query >= 0 ? withoutFragment.slice(0, query) : withoutFragment);
		relativeToDocument = !pathPart.startsWith('/');
	} else {
		let url: URL;
		try {
			url = new URL(withoutFragment);
		} catch {
			return null;
		}
		const isOwnOrigin = url.origin === ownOrigin;
		if (url.protocol === 'file:') {
			return { candidates: [decodeURIComponentSafe(url.pathname)], fragment };
		}
		if (!(url.protocol === 'http:' || url.protocol === 'https:') || (!isOwnOrigin && !LOCAL_HOSTS.has(url.hostname))) {
			return null;
		}
		pathPart = decodeURIComponentSafe(url.pathname);
	}
	if (!pathPart) return { candidates: [], fragment };

	const candidates: string[] = [];
	if (relativeToDocument) candidates.push(resolvePath(documentDir, pathPart));
	else {
		// An absolute path may be a real one inside the project, or the project's own top.
		if (pathPart.startsWith(projectPath)) candidates.push(pathPart);
		for (const root of roots) candidates.push(resolvePath(root, pathPart.replace(/^\/+/, '')));
	}
	return { candidates: [...new Set(candidates)], fragment };
}

function decodeURIComponentSafe(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

