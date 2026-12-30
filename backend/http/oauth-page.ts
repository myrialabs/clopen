/**
 * The page a browser lands on after an outside sign-in (MCP servers, git
 * hosting): how it went, then it closes itself.
 *
 * Anyone can open the callback address with any query they like, and the page
 * runs on Clopen's own origin, where the session is kept. So the text is
 * always escaped here, never by the caller, and the only script allowed is
 * the page's own (by hash, see `contentSecurityPolicy`).
 */

import { contentSecurityPolicy } from '../middleware/security';

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function oauthResultPage(title: string, body: string): Response {
	const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}div{text-align:center;max-width:28rem;padding:2rem}h1{font-size:1.1rem}p{color:#94a3b8;font-size:.9rem}</style></head><body><div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p><script>setTimeout(()=>window.close(),2500)</script></div></body></html>`;
	return new Response(html, {
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': contentSecurityPolicy(html),
			'Cache-Control': 'no-store'
		}
	});
}
