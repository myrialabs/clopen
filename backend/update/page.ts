/**
 * The page every tab shows while Clopen updates.
 *
 * Self-contained — styles, logo and script inline — and built into this
 * module when the server starts, because the files it would otherwise load
 * (the app's bundle, its fonts) are exactly what the update is replacing.
 * A refresh lands here too: while an update runs, the server answers every
 * page request with this (backend/index.ts).
 *
 * It asks /api/update/status once a second. The server going quiet is the
 * restart; an answer from a different server (`boot`) is the new version, and
 * the page returns to where the tab was. A slow start is never called a
 * failure — upgrading the database of a large install takes minutes.
 *
 * Steps are shown without percentages: nothing here can be measured honestly.
 *
 * An update a person chose to install although Clopen cannot restart itself
 * here (the launcher changed outside a service, a newer Bun is needed) ends
 * on this page with the steps to restart by hand, and the page still returns
 * on its own once the restarted server answers.
 */

import { authenticateRequest } from '$backend/http/bearer-auth';
import { contentSecurityPolicy } from '$backend/middleware/security';
import { getUpdateLog, getUpdateRun } from './run';
import { planRestart } from './restart';
import { installedOverRunning, RUNNING_VERSION } from './versions';

/** This process. A different value from /api/update/status means the restart happened. */
const BOOT_ID = crypto.randomUUID();

/** Where the page goes back to: a path on this origin, never another site. */
export function safeReturnPath(value: string | null | undefined): string {
	if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
	return value;
}

export function updatePageUrl(returnTo: string): string {
	return `/api/update/page?return=${encodeURIComponent(safeReturnPath(returnTo))}`;
}

/**
 * The run as the page sees it. Whether a restart is under way is public — a
 * tab that is signed out still needs to know when to come back — but versions,
 * errors and the install log are for the signed-in owner.
 */
export function updateStatusResponse(request: Request): Response {
	const run = getUpdateRun();
	const installed = installedOverRunning();
	const body: Record<string, unknown> = {
		boot: BOOT_ID,
		phase: run.phase,
		step: run.step,
		kind: run.kind,
		// A newer version on disk waits for a restart this server cannot do.
		restartPending: installed !== null
	};
	let signedIn = false;
	try {
		authenticateRequest(request);
		signedIn = true;
	} catch {
		// Signed out: the public fields only.
	}
	if (signedIn) {
		Object.assign(body, {
			version: RUNNING_VERSION,
			fromVersion: run.fromVersion,
			toVersion: run.toVersion,
			stepElapsedMs: run.stepElapsedMs,
			installMs: run.installMs,
			error: run.error
		});
		if (installed) {
			const { readiness } = planRestart({ kind: 'installed' });
			Object.assign(body, { installedVersion: installed, blocker: readiness.blocker ?? null, requiredBun: readiness.requiredBun ?? null });
		}
		if (new URL(request.url).searchParams.get('log') === '1') body.log = getUpdateLog();
	}
	return new Response(JSON.stringify(body), {
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
	});
}

export function updatePageResponse(): Response {
	return new Response(PAGE, {
		headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': contentSecurityPolicy(PAGE) }
	});
}

const LOGO = '<svg class="mark" viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" rx="22" fill="#7C3AED"/><rect x="24" y="24" width="52" height="52" fill="none" stroke="#fff" stroke-width="8"/><rect x="20" y="20" width="30" height="60" fill="#fff"/></svg>';

const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const ALERT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7v6m0 3.5v.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>';

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>Updating Clopen</title>
<script>
(function () {
	var dark;
	try {
		var saved = localStorage.getItem('clopen-theme');
		if (saved && localStorage.getItem('clopen-theme-manual') === 'true') dark = JSON.parse(saved).mode === 'dark';
	} catch (e) {}
	if (dark === undefined) dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
	document.documentElement.dataset.theme = dark ? 'dark' : 'light';
	document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
})();
</script>
<style>
:root {
	--bg: #f8fafc; --fg: #0f172a; --muted: #64748b; --faint: #94a3b8;
	--card: rgba(255, 255, 255, 0.78); --border: rgba(15, 23, 42, 0.09); --track: rgba(15, 23, 42, 0.08);
	--violet: #7c3aed; --violet-soft: rgba(124, 58, 237, 0.10); --glow: rgba(124, 58, 237, 0.16);
	--emerald: #059669; --emerald-soft: rgba(5, 150, 105, 0.12);
	--amber: #d97706; --amber-soft: rgba(217, 119, 6, 0.12);
	--log-bg: rgba(15, 23, 42, 0.04);
}
:root[data-theme="dark"] {
	--bg: #020617; --fg: #f1f5f9; --muted: #94a3b8; --faint: #64748b;
	--card: rgba(15, 23, 42, 0.62); --border: rgba(148, 163, 184, 0.14); --track: rgba(148, 163, 184, 0.14);
	--violet: #a78bfa; --violet-soft: rgba(139, 92, 246, 0.14); --glow: rgba(139, 92, 246, 0.24);
	--emerald: #34d399; --emerald-soft: rgba(16, 185, 129, 0.14);
	--amber: #fbbf24; --amber-soft: rgba(245, 158, 11, 0.14);
	--log-bg: rgba(2, 6, 23, 0.55);
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
	min-height: 100dvh; display: flex; align-items: center; justify-content: center;
	padding: max(24px, env(safe-area-inset-top)) 20px max(24px, env(safe-area-inset-bottom));
	background: var(--bg); color: var(--fg); overflow-x: hidden;
	font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
	-webkit-font-smoothing: antialiased;
}
.glow {
	position: fixed; left: 50%; top: 38%; width: min(720px, 140vw); aspect-ratio: 1; pointer-events: none;
	transform: translate(-50%, -50%); border-radius: 50%;
	background: radial-gradient(circle, var(--glow) 0%, transparent 62%);
	animation: breathe 7s ease-in-out infinite; transition: background 0.6s;
}
body[data-state="done"] .glow { --glow: var(--emerald-soft); }
body[data-state="failed"] .glow { --glow: var(--amber-soft); }
body[data-state="manual"] .ring .arc { stroke-dasharray: 346 0; animation: none; opacity: 0.55; }
main { position: relative; width: 100%; max-width: 400px; display: flex; flex-direction: column; align-items: center; text-align: center; }
.badge { position: relative; width: 112px; height: 112px; margin-bottom: 26px; }
.ring { position: absolute; inset: 0; width: 100%; height: 100%; }
.ring circle { fill: none; stroke-width: 3; }
.ring .track { stroke: var(--track); }
.ring .arc {
	stroke: var(--violet); stroke-linecap: round; stroke-dasharray: 70 276; transform-origin: 50% 50%;
	animation: spin 1.6s linear infinite; transition: stroke 0.4s, stroke-dasharray 0.6s ease;
}
body[data-state="done"] .ring .arc { stroke: var(--emerald); stroke-dasharray: 346 0; animation: none; }
body[data-state="failed"] .ring .arc { stroke: var(--amber); stroke-dasharray: 346 0; animation: none; }
.mark { position: absolute; left: 50%; top: 50%; width: 60px; height: 60px; transform: translate(-50%, -50%); filter: drop-shadow(0 8px 24px rgba(124, 58, 237, 0.35)); }
.seal {
	position: absolute; right: 8px; bottom: 8px; width: 30px; height: 30px; border-radius: 50%;
	display: none; align-items: center; justify-content: center; color: #fff;
	box-shadow: 0 0 0 4px var(--bg); animation: pop 0.35s cubic-bezier(0.2, 1.4, 0.4, 1);
}
.seal svg { width: 18px; height: 18px; }
body[data-state="done"] .seal.ok { display: flex; background: var(--emerald); }
body[data-state="failed"] .seal.bad { display: flex; background: var(--amber); }
h1 { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
.versions { margin: 6px 0 0; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; min-height: 21px; }
.versions .arrow { margin: 0 6px; color: var(--faint); }
.steps {
	list-style: none; margin: 28px 0 0; padding: 6px; width: 100%;
	background: var(--card); border: 1px solid var(--border); border-radius: 16px;
	-webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); text-align: left;
}
.steps li { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px; color: var(--faint); transition: color 0.3s, background 0.3s; }
.steps li[hidden] { display: none; }
.steps li.active { color: var(--fg); background: var(--violet-soft); }
.steps li.done { color: var(--fg); }
.icon { position: relative; flex: none; width: 22px; height: 22px; display: flex; align-items: center; justify-content: center; }
.icon .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: 0.55; }
.icon .spin { display: none; width: 18px; height: 18px; border-radius: 50%; border: 2.4px solid var(--violet-soft); border-top-color: var(--violet); animation: spin 0.8s linear infinite; }
.icon svg { display: none; width: 20px; height: 20px; color: var(--emerald); }
li.active .dot, li.done .dot { display: none; }
li.active .spin { display: block; }
li.done .icon svg { display: block; }
.label { flex: 1; min-width: 0; font-weight: 500; font-size: 14.5px; }
li.active .label { color: var(--violet); font-weight: 600; }
.label .short { display: none; }
.time { flex: none; font: 500 13px/1 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; color: var(--muted); }
.note { margin: 16px 0 0; font-size: 13.5px; color: var(--muted); max-width: 360px; }
.note[hidden] { display: none; }
.note.warn { color: var(--amber); }
.reassure { margin: 18px 0 0; font-size: 13.5px; color: var(--muted); max-width: 340px; }
.back {
	display: none; margin-top: 20px; padding: 10px 18px; border: 0; border-radius: 10px; cursor: pointer;
	background: var(--violet); color: #fff; font-family: inherit; font-size: 14px; font-weight: 600; line-height: 1;
}
:root[data-theme="dark"] .back { background: #7c3aed; }
body[data-state="failed"] .back, body[data-state="manual"] .back { display: inline-block; }
body[data-state="failed"] .reassure, body[data-state="manual"] .reassure, body[data-state="done"] .reassure, body[data-state="failed"] .steps { display: none; }
.note code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 1px 5px; border-radius: 5px; background: var(--violet-soft); color: var(--fg); }
.toggle {
	margin-top: 18px; padding: 6px 10px; border: 0; border-radius: 8px; background: none; cursor: pointer;
	color: var(--faint); font-family: inherit; font-size: 12.5px; font-weight: 500; line-height: 1; display: inline-flex; align-items: center; gap: 6px;
}
.toggle:hover { color: var(--muted); background: var(--violet-soft); }
.toggle .chev { display: inline-block; transition: transform 0.2s; }
.toggle[aria-expanded="true"] .chev { transform: rotate(180deg); }
.log {
	width: 100%; max-height: 40vh; margin: 10px 0 0; padding: 12px; overflow: auto; text-align: left;
	background: var(--log-bg); border: 1px solid var(--border); border-radius: 12px; color: var(--muted);
	font: 11.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre; -webkit-overflow-scrolling: touch;
}
.log[hidden] { display: none; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
:focus-visible { outline: 2px solid var(--violet); outline-offset: 2px; }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes breathe { 0%, 100% { opacity: 0.75; transform: translate(-50%, -50%) scale(0.96); } 50% { opacity: 1; transform: translate(-50%, -50%) scale(1.04); } }
@keyframes pop { from { transform: scale(0.4); opacity: 0; } to { transform: scale(1); opacity: 1; } }
@media (max-width: 420px) {
	body { font-size: 14px; }
	.badge { width: 96px; height: 96px; margin-bottom: 22px; }
	.mark { width: 52px; height: 52px; }
	h1 { font-size: 20px; }
	.label .long { display: none; }
	.label .short { display: inline; }
	.steps { margin-top: 24px; }
}
@media (max-height: 520px) and (orientation: landscape) {
	.badge { width: 72px; height: 72px; margin-bottom: 14px; }
	.mark { width: 40px; height: 40px; }
	.steps { margin-top: 16px; }
	.steps li { padding: 7px 12px; }
}
@media (prefers-reduced-motion: reduce) {
	.glow, .ring .arc, .icon .spin, .seal { animation: none; }
	.ring .arc { stroke-dasharray: 346 0; opacity: 0.6; }
}
</style>
</head>
<body data-state="working">
<div class="glow" aria-hidden="true"></div>
<main>
	<div class="badge">
		<svg class="ring" viewBox="0 0 120 120" aria-hidden="true"><circle class="track" cx="60" cy="60" r="55"/><circle class="arc" cx="60" cy="60" r="55"/></svg>
		${LOGO}
		<span class="seal ok">${CHECK}</span>
		<span class="seal bad">${ALERT}</span>
	</div>
	<h1 id="title">Updating Clopen</h1>
	<p class="versions" id="versions"></p>
	<ol class="steps">
		<li data-step="installing"><span class="icon"><span class="dot"></span><span class="spin"></span>${CHECK}</span><span class="label"><span class="long">Installing new version</span><span class="short">Installing</span></span><span class="time"></span></li>
		<li data-step="restarting"><span class="icon"><span class="dot"></span><span class="spin"></span>${CHECK}</span><span class="label">Restarting</span><span class="time"></span></li>
		<li data-step="ready"><span class="icon"><span class="dot"></span><span class="spin"></span>${CHECK}</span><span class="label">Ready</span><span class="time"></span></li>
	</ol>
	<p class="note" id="note" hidden></p>
	<p class="reassure" id="reassure">Your chats and files are safe. This page returns to Clopen by itself.</p>
	<button type="button" class="back" id="back">Back to Clopen</button>
	<button type="button" class="toggle" id="toggle" aria-expanded="false" aria-controls="log">Show details <span class="chev" aria-hidden="true">&#9662;</span></button>
	<pre class="log" id="log" hidden></pre>
	<p class="sr" id="live" role="status" aria-live="polite"></p>
</main>
<script>
(function () {
	var SLOW_MS = 45000;
	var params = new URLSearchParams(location.search);
	var target = params.get('return') || '/';
	if (target.charAt(0) !== '/' || target.charAt(1) === '/' || target.charAt(1) === '\\\\') target = '/';
	var token = null;
	try { token = localStorage.getItem('clopen-session-token'); } catch (e) {}

	var body = document.body;
	var el = function (id) { return document.getElementById(id); };
	var rows = {};
	document.querySelectorAll('.steps li').forEach(function (li) { rows[li.dataset.step] = li; });

	var boot = null;
	var kind = null;
	var fromVersion = null;
	var toVersion = null;
	var current = null;
	var started = {};
	var took = {};
	var downSince = null;
	var showLog = false;
	var finished = false;
	var sawUpdate = false;
	var lastAnnounced = '';

	function secs(ms) {
		var s = Math.max(0, Math.round(ms / 1000));
		return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
	}
	function announce(text) {
		if (text === lastAnnounced) return;
		lastAnnounced = text;
		el('live').textContent = text;
	}
	function setVersions(from, to) {
		if (!from || !to || from === to) { el('versions').textContent = to ? 'v' + to : ''; return; }
		el('versions').innerHTML = '';
		el('versions').append('v' + from);
		var arrow = document.createElement('span');
		arrow.className = 'arrow';
		arrow.textContent = '\\u2192';
		el('versions').append(arrow, 'v' + to);
	}
	function note(text, warn) {
		var n = el('note');
		n.hidden = !text;
		n.textContent = text || '';
		n.classList.toggle('warn', !!warn);
	}
	function enter(step, elapsedMs) {
		if (current === step) return;
		if (current && started[current] && took[current] === undefined) took[current] = Date.now() - started[current];
		current = step;
		if (started[step] === undefined) started[step] = Date.now() - (elapsedMs || 0);
		announce(step === 'installing' ? 'Installing the new version' : step === 'restarting' ? 'Restarting Clopen' : 'Clopen is ready');
	}
	function paint() {
		var order = ['installing', 'restarting', 'ready'];
		var at = order.indexOf(current);
		var waitingOnUser = body.dataset.state === 'manual';
		order.forEach(function (step, i) {
			var li = rows[step];
			li.hidden = step === 'installing' && kind === 'restart';
			li.classList.toggle('done', finished ? true : i < at);
			li.classList.toggle('active', !finished && !waitingOnUser && i === at);
			var t = li.querySelector('.time');
			if (took[step] !== undefined) t.textContent = secs(took[step]);
			else if (!finished && !waitingOnUser && i === at && started[step] !== undefined && step !== 'ready') t.textContent = secs(Date.now() - started[step]);
			else t.textContent = '';
		});
		if (!finished && current === 'restarting' && downSince && Date.now() - downSince > SLOW_MS) {
			note('Upgrading the database can take a few minutes on a large install. Leave it running.', false);
		}
	}
	function finish(version) {
		if (finished) return;
		if (current && started[current] && took[current] === undefined) took[current] = Date.now() - started[current];
		current = 'ready';
		finished = true;
		body.dataset.state = 'done';
		el('title').textContent = version ? 'Updated to v' + version : 'Clopen is back';
		el('versions').textContent = '';
		note('Taking you back\\u2026', false);
		announce(el('title').textContent);
		paint();
		setTimeout(function () { location.replace(target); }, 1200);
	}
	function fail(data) {
		if (body.dataset.state === 'failed') return;
		body.dataset.state = 'failed';
		el('title').textContent = "Update didn't finish";
		el('versions').textContent = data.fromVersion ? 'Clopen is still running v' + data.fromVersion + '.' : 'Clopen is still running the version it had.';
		note(data.error || '', true);
		announce("The update didn't finish");
		if (!showLog) toggleLog();
		current = null;
		paint();
	}
	// Text with commands in it: every odd part is a command.
	function codeText(parts, after) {
		var n = el('note');
		n.hidden = false;
		n.classList.remove('warn');
		n.textContent = '';
		parts.forEach(function (part, i) {
			if (i % 2) { var c = document.createElement('code'); c.textContent = part; n.append(c); }
			else n.append(part);
		});
		n.append(after);
	}
	function manual(data) {
		if (body.dataset.state === 'manual') return;
		body.dataset.state = 'manual';
		if (data.installMs != null) took.installing = data.installMs;
		else if (current === 'installing' && took.installing === undefined && started.installing) took.installing = Date.now() - started.installing;
		current = 'restarting';
		el('title').textContent = data.installedVersion ? 'v' + data.installedVersion + ' is installed' : 'The new version is installed';
		el('versions').textContent = 'Restart Clopen to start using it.';
		var pre = data.blocker === 'bun-outdated'
			? ['It needs Bun ' + (data.requiredBun || 'newer') + '. Run ', 'bun upgrade', ', then in the terminal where you ran ', 'clopen', ', press ', 'Ctrl+C', ' and run ', 'clopen', ' again.']
			: ['Clopen can\u2019t restart itself here. In the terminal where you ran ', 'clopen', ', press ', 'Ctrl+C', ' and run ', 'clopen', ' again.'];
		codeText(pre, ' This page returns by itself.');
		el('back').textContent = 'Back to Clopen for now';
		announce('Installed. Restart Clopen from its terminal to finish.');
		paint();
	}
	function renderLog(lines) {
		if (!lines) return;
		var log = el('log');
		var atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
		log.textContent = lines.length ? lines.join('\\n') : 'Nothing yet.';
		if (atBottom) log.scrollTop = log.scrollHeight;
	}
	function toggleLog() {
		showLog = !showLog;
		el('toggle').setAttribute('aria-expanded', String(showLog));
		el('toggle').firstChild.textContent = showLog ? 'Hide details ' : 'Show details ';
		el('log').hidden = !showLog;
		if (showLog && !el('log').textContent) el('log').textContent = current === 'restarting' && downSince ? 'Clopen is restarting.' : 'Loading\\u2026';
	}
	el('toggle').addEventListener('click', toggleLog);
	el('back').addEventListener('click', function () { location.replace(target); });

	function handle(data) {
		// Opened while the server was down: whatever answers now is the new one.
		if (boot === null && downSince) { boot = data.boot; finish(data.version); return; }
		if (boot === null) boot = data.boot;
		if (data.boot !== boot) { finish(data.version); return; }
		downSince = null;
		if (data.kind) kind = data.kind;
		if (data.fromVersion) fromVersion = data.fromVersion;
		if (data.toVersion) toVersion = data.toVersion;
		if (data.phase === 'failed') { fail(data); renderLog(data.log); return; }
		if (data.phase !== 'updating') {
			// Installed, and the restart is left to the user: wait here for it.
			if (sawUpdate && data.restartPending) { manual(data); renderLog(data.log); return; }
			// Nothing to wait for.
			location.replace(target);
			return;
		}
		sawUpdate = true;
		if (body.dataset.state !== 'working') { body.dataset.state = 'working'; el('title').textContent = 'Updating Clopen'; note(''); }
		setVersions(fromVersion, toVersion);
		if (data.installMs != null) took.installing = data.installMs;
		enter(data.step || 'restarting', data.stepElapsedMs);
		renderLog(data.log);
		paint();
	}

	function poll() {
		var headers = token ? { Authorization: 'Bearer ' + token } : {};
		fetch('/api/update/status' + (showLog ? '?log=1' : ''), { cache: 'no-store', headers: headers })
			.then(function (res) { if (!res.ok) throw new Error(String(res.status)); return res.json(); })
			.then(handle, function () {
				// Quiet: the old server is gone and the new one is not up yet
				// (a proxy or tunnel in front answers 502 meanwhile).
				if (finished) return;
				if (!downSince) downSince = Date.now();
				enter('restarting');
				paint();
			})
			.then(function () { if (!finished) setTimeout(poll, 1000); });
	}
	setInterval(function () { if (!finished) paint(); }, 1000);
	poll();
})();
</script>
</body>
</html>`;
