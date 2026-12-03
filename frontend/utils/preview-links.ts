/**
 * What a link inside a preview does. A PDF, a Word document or an e-book is
 * full of links, and the browser's answer to a click — a new tab on whatever
 * address it carries — is wrong for most of them: a link to another file of
 * the project belongs in the Files panel, and a link to a place in the same
 * file belongs to that file, not to the address bar.
 *
 * Links that name a file are resolved against the project the way their
 * author meant: relative to the document, or — for an address a tool made up
 * from one (a PDF printed from Markdown carries `http://localhost:…/docs/x.md`)
 * — by its path, tried from the document's folder up to the project's root.
 */

import ws from '$frontend/utils/ws';
import { currentProjectPath } from '$frontend/stores/core/projects.svelte';
import { revealFile } from '$frontend/stores/ui/file-peek.svelte';
import { addNotification } from '$frontend/stores/ui/notification.svelte';
import { debug } from '$shared/utils/logger';
import { linkCandidates } from './preview-link-target';

function decodeSafe(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

export type LinkOutcome = 'opened-file' | 'same-file' | 'external' | 'missing';

/**
 * Do what a link in `documentPath`'s preview means. `scrollTo` runs for a
 * fragment on the document itself.
 */
export async function openPreviewLink(
	href: string,
	documentPath: string,
	scrollTo?: (fragment: string) => boolean
): Promise<LinkOutcome> {
	if (href.startsWith('#')) {
		scrollTo?.(decodeSafe(href.slice(1)));
		return 'same-file';
	}
	// A document that isn't a file of this project (an archive entry, an attachment,
	// a file on another machine) has no project to look links up in.
	const project = currentProjectPath();
	const inProject = !!project && documentPath.startsWith(`${project}/`);
	const target = inProject ? linkCandidates(href, documentPath, project) : null;
	if (!target) {
		if (!/^(?:https?:|mailto:|tel:)/i.test(href)) return 'missing';
		window.open(href, '_blank', 'noopener,noreferrer');
		return 'external';
	}
	if (target.candidates.length > 0) {
		try {
			const stats = await ws.http('files:read-stats', { file_paths: target.candidates });
			const found = stats.find((entry) => entry.exists);
			if (found) {
				if (found.path === documentPath) {
					scrollTo?.(target.fragment);
					return 'same-file';
				}
				revealFile(found.path);
				return 'opened-file';
			}
		} catch (error) {
			debug.error('file', 'Failed to resolve a preview link:', error);
		}
	}
	// An address a tool made up for a file that isn't there is no use in a tab.
	addNotification({
		type: 'warning',
		title: 'Link not found',
		message: `Nothing in this project matches "${decodeSafe(href).replace(/^https?:\/\/[^/]+/i, '')}".`
	});
	return 'missing';
}
