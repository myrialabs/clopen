/**
 * Vite plugins: File Viewer's runtime files, served from `/vendor/file-viewer/`.
 *
 * Every file preview — PDF, Office, archives, CAD, 3D models, e-books and the
 * rest — is drawn in the browser by File Viewer. Many renderers fetch files by
 * URL at runtime rather than through the bundle: Web Workers, WebAssembly
 * engines, PDF.js's CMaps and fonts, the legacy PowerPoint engine.
 *
 * File Viewer's own Vite plugin knows which file each renderer needs and where
 * its package keeps it; it copies them for us. In a build they land in
 * `dist/vendor/file-viewer/`. In development its copy goes to a cache under
 * node_modules instead of `static/` — the asset tree is large and generated,
 * not something to keep in the repository — and a middleware serves it from
 * there, so both see the same URLs.
 */

import { createHash } from 'node:crypto';
import { cpSync, createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { fileViewerRenderers } from '@file-viewer/vite-plugin';

export const FILE_VIEWER_ASSET_PATH = 'vendor/file-viewer';

/** Where the development copy lives; node_modules keeps it out of git. */
const DEV_ASSET_ROOT = resolve('node_modules/.cache/clopen-file-viewer');

const TYPES: Record<string, string> = {
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.json': 'application/json',
	'.wasm': 'application/wasm',
	'.css': 'text/css',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.md': 'text/markdown; charset=utf-8',
	'.xml': 'application/xml',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.gif': 'image/gif',
	'.html': 'text/html; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8'
};

/**
 * The official diagrams.net viewer, which File Viewer's plugin doesn't copy:
 * it ships in its own asset package, `@file-viewer/assets-drawing`. Clopen
 * installs that under the alias `diagrams-net-viewer` — the plugin switches
 * to "every renderer's assets come from an asset package" as soon as it sees
 * any `@file-viewer/assets-*` dependency, and would stop copying PDF.js,
 * the Office workers and the rest. Served and built at the path the drawing
 * renderer looks for it, below File Viewer's asset base; the preview pack
 * carries it (shared/constants/preview-pack.ts).
 */
const DRAWIO_VIEWER_SOURCE = resolve('node_modules/diagrams-net-viewer/viewer/vendor/drawio');
const DRAWIO_VIEWER_PATH = `${FILE_VIEWER_ASSET_PATH}/vendor/drawio`;

/** Serves `directory` at `/${urlPath}/`. */
function serveDirectory(urlPath: string, directory: string): Plugin {
	return {
		name: `clopen-serve-${urlPath.replace(/\W+/g, '-')}`,
		apply: 'serve',
		configureServer(server) {
			const prefix = `/${urlPath}/`;
			server.middlewares.use((req, res, next) => {
				const url = req.url?.split('?')[0];
				if (!url?.startsWith(prefix)) return next();
				const relativePath = normalize(decodeURIComponent(url.slice(prefix.length)));
				if (relativePath.split(sep).includes('..')) return next();
				const file = join(directory, relativePath);
				if (!existsSync(file) || !statSync(file).isFile()) return next();
				res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
				createReadStream(file).pipe(res);
			});
		}
	};
}

/** Copies `directory` into the build at `urlPath`. */
function copyDirectory(urlPath: string, directory: string): Plugin {
	let outDir = 'dist';
	return {
		name: `clopen-copy-${urlPath.replace(/\W+/g, '-')}`,
		apply: 'build',
		configResolved(config) {
			outDir = resolve(config.root, config.build.outDir);
		},
		writeBundle() {
			if (!existsSync(directory)) {
				this.warn(`${directory} is missing; run bun install.`);
				return;
			}
			cpSync(directory, join(outDir, urlPath), { recursive: true });
		}
	};
}

/** Serves the development copy at the same URL the build uses. */
function serveDevelopmentCopy(): Plugin {
	return serveDirectory(FILE_VIEWER_ASSET_PATH, join(DEV_ASSET_ROOT, FILE_VIEWER_ASSET_PATH));
}

/** The file a browser build resolves `pkg` to, following `exports` the way Vite does. */
function browserEntry(manifest: {
	module?: string;
	browser?: unknown;
	main?: string;
	exports?: unknown;
}): string | undefined {
	let target: unknown = manifest.exports;
	if (target && typeof target === 'object' && '.' in (target as Record<string, unknown>)) {
		target = (target as Record<string, unknown>)['.'];
	}
	for (let depth = 0; depth < 5 && target && typeof target === 'object' && !Array.isArray(target); depth++) {
		const conditions = target as Record<string, unknown>;
		const key = ['browser', 'import', 'module', 'default', 'require'].find((condition) => condition in conditions);
		if (!key) break;
		target = conditions[key];
	}
	if (typeof target === 'string') return target;
	return manifest.module ?? (typeof manifest.browser === 'string' ? manifest.browser : undefined) ?? manifest.main;
}

/**
 * Whether a package's browser entry is an ES module. Read from the file
 * itself, not the manifest: some packages call CommonJS or UMD code their
 * `module` or `import` entry (ag-psd's dist-es, sql.js's browser build).
 */
function isEsmPackage(manifestPath: string): boolean {
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { type?: string };
	const entry = browserEntry(manifest as Parameters<typeof browserEntry>[0]) ?? 'index.js';
	const entryPath = join(dirname(manifestPath), entry);
	const file = [entryPath, `${entryPath}.js`, join(entryPath, 'index.js')].find(
		(candidate) => existsSync(candidate) && statSync(candidate).isFile()
	);
	if (!file) return manifest.type === 'module';
	if (file.endsWith('.mjs')) return true;
	if (file.endsWith('.cjs')) return false;
	const source = readFileSync(file, 'utf8');
	if (/^\s*(export|import)\s/m.test(source)) return true;
	if (/\bmodule\.exports\b|\bexports\.\w+\s*=|\brequire\(/.test(source)) return false;
	return manifest.type === 'module';
}

/**
 * A dependency's package.json, found the way Node looks for the package:
 * `node_modules` in the requiring package's directory, then each parent.
 * Not `require.resolve('<pkg>/package.json')`, which Node refuses for
 * packages whose `exports` map doesn't list it (sql.js).
 */
function findPackageManifest(fromDirectory: string, name: string): string | null {
	let directory = fromDirectory;
	while (true) {
		const candidate = join(directory, 'node_modules', name, 'package.json');
		if (existsSync(candidate)) return candidate;
		const parent = dirname(directory);
		if (parent === directory) return null;
		directory = parent;
	}
}

/**
 * Every CommonJS package File Viewer reaches, as Vite `a > b > c` ids.
 * File Viewer's plugin keeps its own packages out of dependency
 * pre-bundling, so what they import loads as it is — fine for ES modules,
 * broken for CommonJS ones, whose exports (`heic2any`, ag-psd's `readAbr`,
 * dxf-parser's `loglevel`) then don't exist. Its plugin pre-bundles a handful
 * it knows about; this walks the dependency tree through ES-module packages
 * and finds them all, so a renderer that gains one keeps working. A
 * CommonJS package is pre-bundled with everything under it, so the walk
 * stops there. ES modules themselves are left alone: several locate their
 * WebAssembly next to their own module, which pre-bundling would move.
 */
function fileViewerCommonJsDependencies(): string[] {
	const scope = resolve('node_modules/@file-viewer');
	if (!existsSync(scope)) return [];
	const found = new Set<string>();
	const visited = new Set<string>();

	function walk(manifestPath: string, chain: string[]) {
		if (visited.has(manifestPath) || chain.length > 6) return;
		visited.add(manifestPath);
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
			dependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		// Optional peers Clopen installs (bpmn-js for BPMN) count too; the walk
		// skips any that aren't there.
		const dependencies = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})];
		for (const dependency of dependencies) {
			if (dependency.startsWith('@types/') || dependency.startsWith('@fontsource')) continue;
			const dependencyManifest = findPackageManifest(dirname(manifestPath), dependency);
			if (!dependencyManifest) continue;
			if (dependency.startsWith('@file-viewer/')) {
				walk(dependencyManifest, [dependency]);
			} else if (isEsmPackage(dependencyManifest)) {
				walk(dependencyManifest, [...chain, dependency]);
			} else {
				found.add([...chain, dependency].join(' > '));
			}
		}
	}

	for (const directory of readdirSync(scope)) {
		const manifestPath = join(scope, directory, 'package.json');
		if (existsSync(manifestPath)) walk(manifestPath, [`@file-viewer/${directory}`]);
	}
	return [...found].sort();
}

function prebundleCommonJsDependencies(): Plugin {
	return {
		name: 'clopen-file-viewer-prebundle',
		apply: 'serve',
		config: () => ({ optimizeDeps: { include: fileViewerCommonJsDependencies() } })
	};
}

/**
 * Fixes to File Viewer's published code, applied as it is bundled. Each one
 * names the text it replaces; if an update changes that text the build warns
 * instead of silently shipping the bug again, so check whether it was fixed
 * upstream and drop the patch.
 */
interface SourcePatch {
	/** End of the module path the patch applies to. */
	file: string;
	find: string;
	replace: string;
}

/**
 * Typst names its glyphs in base64, which uses `+`, `/` and `=`, but File
 * Viewer's SVG sanitizers keep `href="#id"` only for ids made of
 * `[A-Za-z0-9_.:-]`. Every glyph whose id had one lost its reference, so most
 * of a document's body text vanished and only the selectable copy laid over
 * it showed. Widened to base64's alphabet — still only a fragment within the
 * same document.
 */
const TYPST_GLYPH_PATCHES: SourcePatch[] = [
	'/@file-viewer/renderer-typst/dist/sanitize.js',
	'/@file-viewer/core/dist/security/svgResources.js'
].map((file) => ({ file, find: '/^#[A-Za-z0-9_.:-]+$/', replace: '/^#[A-Za-z0-9_.:+/=-]+$/' }));

/**
 * draw.io keeps pictures in a cell's style as `image=data:image/…`; exports
 * often put the whole diagram in one such cell. The renderer drops every
 * `image` style before handing a file to the official viewer, and its own
 * fallback drawing ignores images, so those diagrams came out as an empty
 * box. An inline raster or SVG image is now kept — only `data:image/…` with a
 * base64 body, which an SVG `<image>` shows without running anything — and
 * the fallback draws it.
 */
const SAFE_DRAWIO_IMAGE = String.raw`/^data:image\/(?:png|jpe?g|gif|webp|bmp|svg\+xml)(?:;base64)?,[A-Za-z0-9+\/=]+$/`;
const DRAWIO_FILE = '/@file-viewer/renderer-drawing/dist/drawing.js';
const DRAWIO_IMAGE_PATCHES: SourcePatch[] = [
	{
		file: DRAWIO_FILE,
		find: `        if (/(?:html|image|icon|link|href|url)/i.test(key))
            continue;`,
		replace: `        if (key === 'image' && ${SAFE_DRAWIO_IMAGE}.test(styleValue)) {
            safeEntries.push(\`\${key}=\${styleValue}\`);
            continue;
        }
        if (/(?:html|image|icon|link|href|url)/i.test(key))
            continue;`
	},
	{
		file: DRAWIO_FILE,
		find: `        const shape = vertex.style.has('ellipse')`,
		replace: `        const inlineImage = vertex.style.get('shape') === 'image' ? vertex.style.get('image') || '' : '';
        if (${SAFE_DRAWIO_IMAGE}.test(inlineImage)) {
            const image = createSvgElement(documentRef, 'image');
            image.setAttribute('x', String(geometry.x));
            image.setAttribute('y', String(geometry.y));
            image.setAttribute('width', String(geometry.width));
            image.setAttribute('height', String(geometry.height));
            image.setAttribute('href', inlineImage.replace(/^(data:image\\/svg\\+xml),/, '$1;base64,'));
            svg.appendChild(image);
            appendDrawioWrappedText(documentRef, svg, vertex.text, geometry.x, geometry.y, geometry.width, geometry.height, fontSize, getDrawioStyleValue(vertex.style, 'fontColor', '#172033'));
            continue;
        }
        const shape = vertex.style.has('ellipse')`
	}
];

/**
 * A draw.io style starts with bare names — `ellipse;`, `rhombus;`,
 * `swimlane;` — that pick a shape. The sanitizer read them as `ellipse=1`,
 * which diagrams.net doesn't know, so every ellipse, diamond and swimlane
 * came out a plain rectangle. Bare names made of plain identifier characters
 * now pass as they are; the same resource-bearing names stay out.
 */
const DRAWIO_BARE_STYLE_PATCH: SourcePatch = {
	file: DRAWIO_FILE,
	find: `    const safeEntries = [];
    for (const [rawKey, rawValue] of parseDrawioStyle(value)) {
        const key = rawKey.trim();`,
	replace: `    const safeEntries = [];
    const bareNames = new Set();
    for (const item of (value || '').split(';')) {
        const name = item.trim();
        if (!name || name.includes('='))
            continue;
        bareNames.add(name);
        if (/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name) && !/(?:html|image|icon|link|href|url)/i.test(name))
            safeEntries.push(name);
    }
    for (const [rawKey, rawValue] of parseDrawioStyle(value)) {
        if (bareNames.has(rawKey.trim()))
            continue;
        const key = rawKey.trim();`
};

/**
 * The diagrams.net viewer's own toolbar repeats the zoom Clopen's header
 * carries, its lightbox button opens diagrams.net's site, and the rest of it
 * — switching pages — showed only on hover, so a phone never saw it. It is
 * gone: pages are switched from Clopen's header (`DRAWIO_BRIDGE_PATCHES`).
 * Its dark mode follows the frame's colour scheme, which the frame takes
 * from Clopen's theme, so a diagram turns dark with the app and back.
 */
const DRAWIO_TOOLBAR_PATCH: SourcePatch = {
	file: DRAWIO_FILE,
	find: `toolbar: 'zoom layers lightbox',`,
	replace: `'dark-mode': 'auto',`
};

/**
 * What Clopen's header asks of the diagram in its frame: how many pages it
 * has and which is shown, to switch page, and its drawing as SVG to print
 * (the frame itself prints blank). The renderer only listened for its load
 * message and took any other one for a failure.
 */
const DRAWIO_BRIDGE_PATCHES: SourcePatch[] = [
	{
		file: DRAWIO_FILE,
		find: `        GraphViewer.createViewerForElement(document.getElementById('graph'));`,
		replace: `        GraphViewer.createViewerForElement(document.getElementById('graph'), function (viewer) {
          window.__clopenViewer = viewer;
          window.__clopenReport();
        });`
	},
	{
		file: DRAWIO_FILE,
		find: `    window.__fileViewerDrawioSentinel = 0;`,
		replace: `    window.__fileViewerDrawioSentinel = 0;
    window.__clopenReport = function () {
      var viewer = window.__clopenViewer;
      if (!viewer) return;
      parent.postMessage({ fileViewerDrawio: \${JSON.stringify(channel)}, pages: Math.max(1, (viewer.diagrams || []).length), page: viewer.currentPage || 0 }, '*');
    };
    window.addEventListener('message', function (event) {
      var data = event.data;
      var viewer = window.__clopenViewer;
      if (event.source !== parent || !data || data.fileViewerDrawio !== \${JSON.stringify(channel)} || !viewer) return;
      if (typeof data.goToPage === 'number' && viewer.selectPage) {
        viewer.selectPage(data.goToPage);
        window.__clopenReport();
      }
      if (data.askPages) window.__clopenReport();
      if (data.askSvg) {
        var svg = viewer.graph.getSvg(null, 1, 8);
        parent.postMessage({ fileViewerDrawio: \${JSON.stringify(channel)}, svg: new XMLSerializer().serializeToString(svg) }, '*');
      }
    });`
	},
	{
		file: DRAWIO_FILE,
		find: `                return;
            if (event.data?.ok === true) {`,
		replace: `                return;
            if (!('ok' in event.data))
                return;
            if (event.data?.ok === true) {`
	}
];

/**
 * A pinch over the diagram lands in its frame, where nothing zoomed it —
 * the page around Clopen zoomed instead. The frame now hands every pinch
 * (trackpad, Safari gesture, two fingers) to the preview as the wheel event
 * a pinch is everywhere else, so Clopen's zoom takes it.
 */
const DRAWIO_PINCH_PATCHES: SourcePatch[] = [
	{
		file: DRAWIO_FILE,
		find: `    window.__fileViewerDrawioSentinel = 0;`,
		replace: `    window.__fileViewerDrawioSentinel = 0;
    (function () {
      var pinch = function (delta) {
        parent.postMessage({ fileViewerDrawio: \${JSON.stringify(channel)}, pinch: delta }, '*');
      };
      document.addEventListener('wheel', function (event) {
        if (!event.ctrlKey) return;
        event.preventDefault();
        pinch(event.deltaY);
      }, { passive: false });
      var lastScale = 1;
      document.addEventListener('gesturestart', function (event) { event.preventDefault(); lastScale = 1; });
      document.addEventListener('gesturechange', function (event) {
        event.preventDefault();
        pinch((lastScale - event.scale) * 400);
        lastScale = event.scale;
      });
      var lastDistance = 0;
      var spread = function (touches) {
        return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
      };
      document.addEventListener('touchstart', function (event) {
        lastDistance = event.touches.length === 2 ? spread(event.touches) : 0;
      }, { passive: true });
      document.addEventListener('touchmove', function (event) {
        if (event.touches.length !== 2 || !lastDistance) return;
        event.preventDefault();
        var distance = spread(event.touches);
        pinch((lastDistance - distance) * 2);
        lastDistance = distance;
      }, { passive: false });
    })();`
	},
	{
		file: DRAWIO_FILE,
		find: `    markRendered(target, 'official');
};`,
		replace: `    const onPinch = (event) => {
        if (!frame.isConnected) {
            ownerWindow.removeEventListener('message', onPinch);
            return;
        }
        if (event.source !== frame.contentWindow || event.data?.fileViewerDrawio !== channel || typeof event.data.pinch !== 'number')
            return;
        frame.dispatchEvent(new WheelEvent('wheel', { deltaY: event.data.pinch, ctrlKey: true, bubbles: true, cancelable: true, composed: true }));
    };
    ownerWindow.addEventListener('message', onPinch);
    markRendered(target, 'official');
};`
	}
];

/**
 * The diagram's frame runs scripts, which a `srcdoc` frame may only do when
 * the page around it could — and Clopen's page runs none it does not know. It
 * is written into Clopen's sandbox page instead (backend/http/sandbox-frame.ts),
 * which stays just as cut off from Clopen.
 */
const DRAWIO_SANDBOX_PATCH: SourcePatch = {
	file: DRAWIO_FILE,
	find: `    frame.srcdoc = buildDrawioSandboxDocument(sanitizedText, resolvedScriptUrl, nonce, channel);`,
	replace: `    const sandboxed = buildDrawioSandboxDocument(sanitizedText, resolvedScriptUrl, nonce, channel);
    ownerWindow.addEventListener('message', function give(event) {
        if (event.source !== frame.contentWindow || !event.data?.clopenFrameReady)
            return;
        ownerWindow.removeEventListener('message', give);
        frame.contentWindow.postMessage({ clopenFrameDocument: sandboxed }, '*');
    });
    frame.src = '/api/sandbox-frame';`
};

/**
 * The diagram's frame was painted white whatever the theme; it now takes
 * the colour behind it (a frame is only see-through when its page declares
 * the same colour schemes as the app around it). The diagram's area fills
 * the frame: it was cut to the drawing's height, leaving the rest of the
 * preview dead to panning and zooming.
 */
const DRAWIO_FRAME_BACKGROUND_PATCH: SourcePatch = {
	file: DRAWIO_FILE,
	find: `<style>html,body{margin:0;min-height:100%;background:#fff}#graph{max-width:100%;min-height:420px;border:1px solid transparent}</style>`,
	replace: `<meta name="color-scheme" content="light dark">
  <style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}#graph{max-width:100%;height:100%!important;min-height:0;border:0;outline:none;box-sizing:border-box}</style>`
};

/**
 * bpmn.io's first fit is "contain", which blows a small process up to four
 * times its size; "scale-down" fits a large one and leaves a small one at
 * 100%, like every other preview.
 */
const BPMN_FIT_PATCH: SourcePatch = {
	file: '/@file-viewer/renderer-drawing/dist/bpmnRuntime.js',
	find: `    let lastFit = {
        mode: 'contain', padding: 24, resize: 'until-interaction',
    };`,
	replace: `    let lastFit = {
        mode: 'scale-down', padding: 24, resize: 'until-interaction',
    };`
};

/**
 * An e-book opened with its table of contents shown. In a narrow panel the
 * contents lie over the page, so the book was hidden behind them until
 * closed; there it now starts closed, a "View options" click away.
 */
const EPUB_TOC_PATCH: SourcePatch = {
	file: '/@file-viewer/renderer-epub/dist/epub.js',
	find: `    let tocOpen = true;`,
	replace: `    let tocOpen = !(target.clientWidth > 0 && target.clientWidth <= 720);`
};

const SOURCE_PATCHES: SourcePatch[] = [
	EPUB_TOC_PATCH,
	BPMN_FIT_PATCH,
	...TYPST_GLYPH_PATCHES,
	...DRAWIO_IMAGE_PATCHES,
	DRAWIO_BARE_STYLE_PATCH,
	DRAWIO_TOOLBAR_PATCH,
	...DRAWIO_BRIDGE_PATCHES,
	...DRAWIO_PINCH_PATCHES,
	DRAWIO_FRAME_BACKGROUND_PATCH,
	DRAWIO_SANDBOX_PATCH
];

function patchFileViewerSources(): Plugin {
	// Vite serves package files in development with `?v=<dependency hash>` and
	// caches them for good. Putting the patches in that hash makes a browser
	// fetch a module again when its patch changes.
	const patchesHash = createHash('sha256')
		.update(JSON.stringify({ patches: SOURCE_PATCHES, vendoredCommonJs: VENDORED_COMMONJS_WRAPPER_VERSION }))
		.digest('hex')
		.slice(0, 12);
	return {
		name: 'clopen-file-viewer-source-patches',
		enforce: 'pre',
		config: () => ({ optimizeDeps: { esbuildOptions: { define: { __CLOPEN_FILE_VIEWER_PATCHES__: JSON.stringify(patchesHash) } } } }),
		transform(code, id) {
			const path = id.split('?')[0].replace(/\\/g, '/');
			const patches = SOURCE_PATCHES.filter((patch) => path.endsWith(patch.file));
			if (patches.length === 0) return null;
			let patched = code;
			for (const patch of patches) {
				if (!patched.includes(patch.find)) {
					this.warn(`File Viewer patch target not found in ${patch.file}; check whether it was fixed upstream.`);
					continue;
				}
				patched = patched.replaceAll(patch.find, () => patch.replace);
			}
			return { code: patched, map: null };
		}
	};
}

/** Bumped when the wrapper below changes, so browsers fetch the files again. */
const VENDORED_COMMONJS_WRAPPER_VERSION = 1;

/**
 * Two renderers load a CommonJS file of their own by relative path
 * (`dist/vendor/avsc.cjs` for Avro, `occt.cjs` for STEP/IGES models). A build
 * converts it; the development server hands it over as it is, so it failed
 * with "module is not defined". In development it is wrapped as an ES module
 * with the `module`, `exports` and `require` it expects — `require` only
 * reaches Node built-ins on code paths a browser never takes.
 */
function serveVendoredCommonJs(): Plugin {
	return {
		name: 'clopen-file-viewer-vendored-cjs',
		apply: 'serve',
		enforce: 'pre',
		transform(code, id) {
			const path = id.split('?')[0].replace(/\\/g, '/');
			if (!path.includes('/node_modules/@file-viewer/') || !path.endsWith('.cjs')) return null;
			return {
				code: `const module = { exports: {} };\nconst require = () => ({});\n(function (module, exports, require) {\n${code}\n})(module, module.exports, require);\nexport default module.exports;\n`,
				map: null
			};
		}
	};
}

export function fileViewerAssets(): Plugin[] {
	return [
		patchFileViewerSources(),
		serveVendoredCommonJs(),
		prebundleCommonJsDependencies(),
		fileViewerRenderers({
			preset: 'all',
			// The experimental renderers preset-all leaves out; Clopen installs them too.
			renderers: ['design', 'dicom', 'signature', 'binary'],
			// Renderers are registered in frontend/utils/file-viewer.ts, on first use.
			inject: false,
			// Rollup splits along the renderers' own dynamic imports. File Viewer's
			// per-renderer chunks would fold each renderer's light entry into the
			// same file as its engine, so the first preview of anything loaded
			// every engine — and the preview pack could not be split off.
			chunkStrategy: 'none',
			copyAssets: { publicDir: DEV_ASSET_ROOT, baseDir: FILE_VIEWER_ASSET_PATH, mode: 'both' }
		}),
		serveDevelopmentCopy(),
		serveDirectory(DRAWIO_VIEWER_PATH, DRAWIO_VIEWER_SOURCE),
		copyDirectory(DRAWIO_VIEWER_PATH, DRAWIO_VIEWER_SOURCE)
	];
}
