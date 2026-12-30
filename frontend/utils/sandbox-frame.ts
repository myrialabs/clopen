/** The page a document with scripts of its own is shown in (backend/http/sandbox-frame.ts). */
export const SANDBOX_FRAME_URL = '/api/sandbox-frame';

/**
 * Svelte action: show `html` in a sandboxed frame. The frame's page asks for
 * its document once it has loaded, and loads again for a new one.
 */
export function sandboxDocument(frame: HTMLIFrameElement, html: string) {
	let current = html;
	const onMessage = (event: MessageEvent) => {
		if (event.source !== frame.contentWindow || !event.data?.clopenFrameReady) return;
		// Its origin is opaque, so there is none to name.
		frame.contentWindow?.postMessage({ clopenFrameDocument: current }, '*');
	};
	window.addEventListener('message', onMessage);
	frame.src = SANDBOX_FRAME_URL;
	return {
		update(next: string) {
			if (next === current) return;
			current = next;
			frame.src = SANDBOX_FRAME_URL;
		},
		destroy() {
			window.removeEventListener('message', onMessage);
		}
	};
}
