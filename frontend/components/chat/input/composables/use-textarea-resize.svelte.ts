import { onDestroy } from 'svelte';
import { rem } from '$frontend/utils/rem';

/** The box never grows past this... */
const MAX_HEIGHT_REM = 27.5;
/** ...nor past this share of the chat panel, so the send button stays on screen in a short panel. */
const MAX_PANEL_SHARE = 0.35;
/** But it always fits a few lines. */
const MIN_CAP_REM = 7.5;

/** How tall the box may grow where it is now. */
function maxHeightFor(textarea: HTMLTextAreaElement): number {
	const panel = textarea.closest<HTMLElement>('[data-chat-panel]');
	const available = panel?.clientHeight || window.innerHeight;
	return Math.max(rem(MIN_CAP_REM), Math.min(rem(MAX_HEIGHT_REM), Math.floor(available * MAX_PANEL_SHARE)));
}

export function useTextareaResize() {
	let resizeObserver: ResizeObserver | null = null;
	let observedWidth = 0;
	let observedPanelHeight = 0;

	/**
	 * Fit the box to its content — or, when empty, to its placeholder, which a
	 * native textarea never measures.
	 *
	 * Both are measured on `mirror`: a hidden twin rendered next to the
	 * textarea with the same classes, so it has the same width and the same
	 * wrapping by construction. Measuring on the real textarea meant collapsing
	 * it to one row first, on every keystroke: the chat above grew for that
	 * instant, the browser clamped its scroll position to the new end, and a
	 * reader who had scrolled up was pulled to the bottom of the conversation.
	 * Writing the placeholder into the real textarea (older still) also ran a
	 * layout pass on every animation frame and could clobber text an IME was
	 * still composing.
	 */
	function adjustTextareaHeight(
		textareaElement: HTMLTextAreaElement | undefined,
		mirror: HTMLTextAreaElement | undefined,
		messageText: string,
		placeholderForSizing: string
	) {
		if (!textareaElement) return;

		const maxHeight = maxHeightFor(textareaElement);
		const isEmpty = !messageText || !messageText.trim();

		if (!mirror) {
			// No twin to measure on (not mounted yet): the old in-place measure.
			textareaElement.style.overflowY = 'hidden';
			textareaElement.style.height = 'auto';
			if (!isEmpty) textareaElement.style.height = Math.min(textareaElement.scrollHeight, maxHeight) + 'px';
			return;
		}

		mirror.value = isEmpty ? placeholderForSizing : messageText;
		const contentHeight = mirror.scrollHeight;
		const newHeight = Math.min(contentHeight, maxHeight);
		const height = newHeight + 'px';
		if (textareaElement.style.height !== height) textareaElement.style.height = height;
		// Scroll inside the box only once the content is taller than it may grow.
		textareaElement.style.overflowY = !isEmpty && contentHeight > maxHeight ? 'auto' : 'hidden';
	}

	/**
	 * Re-fit whenever the box's width or the panel's height changes (panel
	 * resize, layout settling after mount, rotating a phone, an on-screen
	 * keyboard opening) and once web fonts have loaded — a height
	 * measured against the old width or a fallback font wraps differently and
	 * clips the text.
	 */
	function observe(element: HTMLElement, refit: () => void) {
		resizeObserver?.disconnect();
		observedWidth = 0;
		observedPanelHeight = 0;
		const panel = element.closest<HTMLElement>('[data-chat-panel]');
		resizeObserver = new ResizeObserver((entries) => {
			let changed = false;
			for (const entry of entries) {
				if (entry.target === element) {
					const width = entry.contentRect.width;
					if (width !== observedWidth) {
						observedWidth = width;
						changed = true;
					}
				} else {
					// A taller or shorter panel moves the height cap.
					const height = entry.contentRect.height;
					if (height !== observedPanelHeight) {
						observedPanelHeight = height;
						changed = true;
					}
				}
			}
			if (changed) refit();
		});
		resizeObserver.observe(element);
		if (panel) resizeObserver.observe(panel);
		void document.fonts?.ready.then(refit);
	}

	onDestroy(() => {
		resizeObserver?.disconnect();
		resizeObserver = null;
	});

	return {
		adjustTextareaHeight,
		observe
	};
}
