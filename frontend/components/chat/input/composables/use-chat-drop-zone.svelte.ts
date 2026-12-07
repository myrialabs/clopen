import { getContext, onDestroy, setContext } from 'svelte';
import { isFileDrag } from '$frontend/utils/file-drop';
import { takeTransfer } from '$frontend/utils/picked-files';

/**
 * The whole chat panel takes dropped files, not just the message box.
 *
 * The box used to be the only drop target: it shrinks as attachments pile up
 * above it, so a drop on the attachment list, the conversation or the panel's
 * edge went nowhere (or opened the file in the tab). The panel provides the
 * zone and its overlay; the composer on screen registers what to do with the
 * files.
 *
 * More than one composer can be registered at once: the welcome box and the
 * chat box overlap while the view swaps, and Svelte may build a branch off
 * screen and then throw it away. With a single slot, the one thrown away took
 * the slot with it and drops did nothing until a reload, while paste — handled
 * by the box itself — kept working. So every composer keeps its own entry, and
 * a drop goes to the newest one actually in the page.
 */

const KEY = Symbol('chat-drop-zone');

/** What was dropped — files and folders, taken while the drop was handled (see picked-files.ts). */
type DropHandler = (taken: ReturnType<typeof takeTransfer>) => void;

interface DropTarget {
	handler: DropHandler;
	/** Whether the composer is in the page (not off screen or torn down). */
	isActive: () => boolean;
}

interface ChatDropZoneContext {
	register: (target: DropTarget) => () => void;
}

/** A drag that stopped sending dragover (Esc, left the window) is over. */
const STALE_DRAG_MS = 1000;

export function provideChatDropZone() {
	const targets: DropTarget[] = [];
	let isDragging = $state(false);
	// dragenter/dragleave fire for every child crossed; the drag is over the
	// zone while more have been entered than left.
	let depth = 0;
	let staleTimer: ReturnType<typeof setTimeout> | null = null;

	function end() {
		depth = 0;
		isDragging = false;
		if (staleTimer) {
			clearTimeout(staleTimer);
			staleTimer = null;
		}
	}

	function keepAlive() {
		if (staleTimer) clearTimeout(staleTimer);
		staleTimer = setTimeout(end, STALE_DRAG_MS);
	}

	/** The newest composer in the page, or null when none takes files. */
	function activeHandler(): DropHandler | null {
		for (let i = targets.length - 1; i >= 0; i--) {
			if (targets[i].isActive()) return targets[i].handler;
		}
		return null;
	}

	setContext<ChatDropZoneContext>(KEY, {
		register(target) {
			targets.push(target);
			return () => {
				const index = targets.indexOf(target);
				if (index !== -1) targets.splice(index, 1);
				end();
			};
		}
	});

	function ondragenter(event: DragEvent) {
		if (!activeHandler() || !isFileDrag(event)) return;
		event.preventDefault();
		depth++;
		isDragging = true;
		keepAlive();
	}

	function ondragover(event: DragEvent) {
		if (!activeHandler() || !isFileDrag(event)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
		isDragging = true;
		keepAlive();
	}

	function ondragleave(event: DragEvent) {
		if (!isFileDrag(event)) return;
		depth = Math.max(0, depth - 1);
		if (depth === 0) end();
	}

	function ondrop(event: DragEvent) {
		const handler = activeHandler();
		if (!handler || !isFileDrag(event)) {
			end();
			return;
		}
		event.preventDefault();
		// A folder can only be read through its entry, and only now.
		const taken = takeTransfer(event.dataTransfer);
		end();
		if (taken.length > 0) handler(taken);
	}

	onDestroy(end);

	return {
		get isDragging() {
			return isDragging;
		},
		ondragenter,
		ondragover,
		ondragleave,
		ondrop
	};
}

/**
 * Take the files dropped on the surrounding chat panel while mounted and
 * `isActive` — pass a check that the composer's own element is in the page.
 */
export function useChatDropTarget(handler: DropHandler, isActive: () => boolean) {
	const zone = getContext<ChatDropZoneContext | undefined>(KEY);
	if (!zone) return;
	const unregister = zone.register({ handler, isActive });
	onDestroy(unregister);
}
