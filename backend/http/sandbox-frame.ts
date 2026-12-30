/**
 * `GET /api/sandbox-frame` — the empty page a preview with scripts of its own
 * is written into (an HTML file, a diagrams.net drawing).
 *
 * A `srcdoc` frame takes over the policy of the page around it, and Clopen's
 * own page runs no script it does not know. This page has a policy of its own
 * instead: scripts run, but `sandbox` gives them an origin of their own, away
 * from Clopen's storage, session and API — also when it is opened directly.
 *
 * It says it is ready, takes one document from the page that embeds it, and
 * becomes that document (frontend/utils/sandbox-frame.ts). It declares no
 * colour scheme: that would stay with the document written into it, and turn a
 * plain page's text white on white in dark mode.
 */

import { Elysia } from 'elysia';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><script>
addEventListener('message', function take(event) {
	if (event.source !== parent || !event.data || typeof event.data.clopenFrameDocument !== 'string') return;
	removeEventListener('message', take);
	document.open();
	document.write(event.data.clopenFrameDocument);
	document.close();
});
if (parent !== window) parent.postMessage({ clopenFrameReady: true }, '*');
</script></head><body></body></html>`;

const CDN = 'https://cdn.jsdelivr.net';

const POLICY = [
	'sandbox allow-scripts allow-forms allow-modals allow-popups',
	"default-src 'self' data: blob:",
	`script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ${CDN}`,
	`style-src 'self' 'unsafe-inline' ${CDN}`,
	`font-src 'self' data: ${CDN}`,
	"img-src 'self' data: blob: https: http:",
	`connect-src data: blob: ${CDN}`,
	"object-src 'none'",
	"base-uri 'self'",
	"frame-ancestors 'self'"
].join('; ');

export const sandboxFrameRoute = new Elysia().get('/api/sandbox-frame', () => new Response(PAGE, {
	headers: {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Security-Policy': POLICY,
		'X-Frame-Options': 'SAMEORIGIN',
		'Cache-Control': 'no-cache'
	}
}));
