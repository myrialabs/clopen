/**
 * File previews drawn by File Viewer (Apache-2.0): PDF, Office, HEIC/TIFF
 * images, diagrams and the binary inspector ship with Clopen; the rest of
 * its formats come with the preview pack (shared/constants/preview-pack.ts).
 * Like PDF.js, which it uses for PDFs, it reads the bytes in the browser —
 * nothing is converted on a server — so a file looks the same everywhere.
 *
 * Nothing here is in the main bundle: the bundled renderers load on the
 * first preview, the pack's only once it is installed, and each renderer
 * loads its own engine only when a file needs it. Workers, WebAssembly and
 * fonts are fetched from `vendor/file-viewer/`
 * (scripts/vite-file-viewer-assets.ts).
 *
 * The viewer's own chrome is off — its toolbar, search, watermark — and the
 * renderers' interface takes Clopen's theme, font size and narrow layouts
 * (frontend/utils/file-viewer-theme.ts), so a preview reads as part of the
 * app wherever it shows — a panel, a modal, a diff; the header above it
 * carries zoom and print.
 */

import type {
	FileViewerFitOptions,
	FileViewerInstance,
	FileViewerRendererPlugin,
	FileViewerRendererPluginInput,
	FileViewerZoomState,
	RendererDefinition
} from '@file-viewer/core';
import { FILE_VIEWER_CATEGORY_BY_EXTENSION, type FileViewerCategory } from '$shared/constants/file-viewer-formats';
import { PALETTE, PREVIEW_CONTAINER, themeRendererStyles, type PreviewAppearance, type ThemedRoot } from './file-viewer-theme';
import { croppedSvg, printMarkup } from './preview-print';
import { parseMidi, playMidi, type MidiPlayback, type ParsedMidi } from './midi-player';

const ASSET_BASE = `${import.meta.env.BASE_URL}vendor/file-viewer/`;

/** An absolute URL for one of File Viewer's runtime files. */
function asset(path: string): string {
	return new URL(`${ASSET_BASE}${path}`, window.location.href).href;
}

type Plugin = FileViewerRendererPlugin<never>;

interface CoreModules {
	createViewer: typeof import('@file-viewer/core/browser').createViewer;
	plugins: Plugin[];
	definitions: readonly RendererDefinition[];
	builtinHandlers: readonly { rendererId: string }[];
}

let coreModules: Promise<CoreModules> | null = null;
let packPlugins: Promise<Plugin[]> | null = null;

/** Retry a failed chunk load next time instead of remembering the failure. */
function retryable<T>(load: () => Promise<T>, reset: () => void): Promise<T> {
	return load().catch((error) => {
		reset();
		throw error;
	});
}

function loadCore(): Promise<CoreModules> {
	coreModules ??= retryable(
		async () => {
			const [core, browser, word, pdf, presentation, spreadsheet, image, drawing, binary] = await Promise.all([
				import('@file-viewer/core'),
				import('@file-viewer/core/browser'),
				import('@file-viewer/renderer-word'),
				import('@file-viewer/renderer-pdf'),
				import('@file-viewer/renderer-presentation'),
				import('@file-viewer/renderer-spreadsheet'),
				import('@file-viewer/renderer-image'),
				import('@file-viewer/renderer-drawing'),
				import('@file-viewer/renderer-binary'),
				// Bundled renderers' optional engines: Mermaid diagrams, PPTX
				// charts, PDFs with broken font identities.
				import('@file-viewer/capability-mermaid'),
				import('@file-viewer/capability-pptx-charts'),
				import('@file-viewer/capability-pdf-identity-repair')
			]);
			core.setDefaultFileViewerAssetBaseUrl(ASSET_BASE);
			return {
				createViewer: browser.createViewer,
				// Their declared <div> target doesn't match the plugin input's
				// any-element one; createViewer always hands them a <div>.
				plugins: [
					binary.binaryRenderer,
					word.wordRenderer,
					pdf.pdfRenderer,
					presentation.presentationRenderer,
					spreadsheet.spreadsheetRenderer,
					image.imageRenderer,
					drawing.drawingRenderer
				] as unknown as Plugin[],
				definitions: core.DEFAULT_RENDERER_DEFINITIONS,
				builtinHandlers: core.coreBrowserRendererHandlers
			};
		},
		() => (coreModules = null)
	);
	return coreModules;
}

/**
 * The pack's renderers. Only call once the pack is available: before then
 * their files aren't on the server, and a browser remembers a module that
 * failed to load for as long as the page lives.
 */
export function loadPackRenderers(): Promise<Plugin[]> {
	packPlugins ??= retryable(
		async () => {
			const loaded = await Promise.all([
				import('@file-viewer/renderer-archive').then((m) => m.archiveRenderer),
				import('@file-viewer/renderer-cad').then((m) => m.cadRenderer),
				import('@file-viewer/renderer-chm').then((m) => m.chmRenderer),
				import('@file-viewer/renderer-data').then((m) => m.dataRenderer),
				import('@file-viewer/renderer-epub').then((m) => m.ebookRenderer),
				import('@file-viewer/renderer-eda').then((m) => m.edaRenderer),
				import('@file-viewer/renderer-email').then((m) => m.emailRenderer),
				import('@file-viewer/renderer-geo').then((m) => m.geoRenderer),
				import('@file-viewer/renderer-hangul').then((m) => m.hangulRenderer),
				import('@file-viewer/renderer-iwork').then((m) => m.iworkRenderer),
				import('@file-viewer/renderer-media').then((m) => m.mediaRenderer),
				import('@file-viewer/renderer-mindmap').then((m) => m.mindmapRenderer),
				import('@file-viewer/renderer-3d').then((m) => m.modelRenderer),
				import('@file-viewer/renderer-ofd').then((m) => m.ofdRenderer),
				import('@file-viewer/renderer-text').then((m) => m.textRenderer),
				import('@file-viewer/renderer-typst').then((m) => m.typstRenderer),
				import('@file-viewer/renderer-wordperfect').then((m) => m.wordPerfectRenderer),
				import('@file-viewer/renderer-design').then((m) => m.designRenderer),
				import('@file-viewer/renderer-dicom').then((m) => m.dicomRenderer),
				import('@file-viewer/renderer-signature').then((m) => m.signatureRenderer),
				// BPMN 2.0 through bpmn.io's read-only viewer; its watermark stays, as its license asks.
				import('@file-viewer/renderer-drawing/bpmn').then((m) => m.bpmnRenderer),
				// The pack's optional engines: RTF for the Word renderer, MIDI and
				// streaming for media, formatting for text.
				import('@file-viewer/capability-rtf').then(() => null),
				import('@file-viewer/capability-midi').then(() => null),
				import('@file-viewer/capability-streaming-media').then(() => null),
				import('@file-viewer/capability-text-tools').then(() => null)
			]);
			return loaded.filter((plugin) => plugin !== null) as unknown as Plugin[];
		},
		() => (packPlugins = null)
	);
	return packPlugins;
}

/**
 * The plugin list for one viewer: the bundled renderers, the pack's when it
 * is loaded, and File Viewer's built-in handlers for what neither claims
 * (BPMN diagrams, MIDI through its audio handler).
 */
function rendererPlugins(core: CoreModules, pack: Plugin[]): FileViewerRendererPluginInput {
	const plugins = [...core.plugins, ...pack];
	const claimed = new Set(plugins.flatMap((plugin) => plugin.definitions?.map((definition) => definition.id) ?? []));
	const builtin = {
		id: 'clopen-file-viewer-builtin',
		label: 'File Viewer built-in renderers',
		definitions: core.definitions.filter((definition) => !claimed.has(definition.id)),
		handlers: core.builtinHandlers.filter((handler) => !claimed.has(handler.rendererId))
	};
	return [...plugins, builtin] as unknown as FileViewerRendererPluginInput;
}

/**
 * Clopen's palette (Tailwind slate, violet accent) as File Viewer's CSS
 * variables, which cross into its shadow root. The space around a document
 * follows the theme even where the page itself stays white.
 */
function themeVariables(dark: boolean): Record<string, string> {
	const palette = dark
		? {
				bg: '#020617',
				content: '#0f172a',
				surface: '#0f172a',
				text: '#e2e8f0',
				muted: '#94a3b8',
				border: '#1e293b',
				hover: '#1e293b',
				input: '#020617'
			}
		: {
				bg: '#f1f5f9',
				content: '#ffffff',
				surface: '#ffffff',
				text: '#0f172a',
				muted: '#64748b',
				border: '#e2e8f0',
				hover: '#f1f5f9',
				input: '#ffffff'
			};
	return {
		'--file-viewer-bg': palette.bg,
		'--file-viewer-content-bg': palette.content,
		'--file-viewer-render-surface-background': palette.bg,
		'--file-viewer-text': palette.text,
		'--file-viewer-muted': palette.muted,
		'--file-viewer-border': palette.border,
		'--file-viewer-group-bg': palette.surface,
		'--file-viewer-group-border': palette.border,
		'--file-viewer-toolbar-bg': palette.surface,
		'--file-viewer-toolbar-border': palette.border,
		'--file-viewer-toolbar-radius': '8px',
		'--file-viewer-button-color': palette.text,
		'--file-viewer-button-hover-color': palette.text,
		'--file-viewer-button-hover-bg': palette.hover,
		'--file-viewer-button-disabled-color': palette.muted,
		'--file-viewer-button-height': '28px',
		'--file-viewer-icon-button-size': '28px',
		'--file-viewer-input-bg': palette.input,
		'--file-viewer-input-color': palette.text
	};
}

/**
 * Rules for particular renderers, added to the preview's shadow root next to
 * the themed overrides (frontend/utils/file-viewer-theme.ts):
 *
 * - Clopen's typeface, and the root as the container narrow layouts query.
 *   The root scrolls: some renderers (slides) grow to their content's
 *   height and expect a scrolling page around them.
 * - Typst's SVG lays a selectable copy of the text over the glyphs; the
 *   stylesheet that hides it is stripped with the SVG's other styles, so
 *   every line would show twice.
 * - One bar per preview, Clopen's header: hidden are the renderers' bars and
 *   buttons for what it carries — the PDF toolbar (pages, the page list,
 *   rotation) and its page list's title, the file name and zoom above a
 *   Typst document or a diagram, BPMN's and XMind's zoom, BPMN's
 *   Diagram/Source switch (the header's code toggle shows the source,
 *   editable), the slideshow button floating over a deck, and the toolbars
 *   of CAD, 3D models, maps, e-books, DICOM and XMind, whose other buttons
 *   the header offers under "View options". BPMN's bar stays only for a
 *   file with several diagrams to pick from.
 * - A picture's stage is transparent, so it lies on the same checkerboard
 *   as a PNG Clopen draws itself.
 * - A slide's text defaults to black, not to the interface colour around it.
 * - The active sheet tab takes Clopen's accent, not Excel's green.
 * - Diagrams of every kind sit in the same card, inset the same on every
 *   side; the diagrams.net viewer's frame fills it rather than a fixed-height
 *   box that cut tall diagrams off.
 */
/**
 * Renderers' own toolbars, folded into the header's "View options" so a
 * preview has one bar. Their zoom and rotation buttons are left out: zoom is
 * the header's, and turning a file sideways is not worth a control.
 */
const FOLDED_TOOLBARS = ['.cad-toolbar', '.model-toolbar', '.geo-toolbar', '.epub-toolbar', '.dicom-toolbar', '.xmind-toolbar'];
const UNFOLDED_BUTTON = /^(?:[-−+]|\d+%|zoom|rotate|↶|↷|⟲|⟳)/i;

/** The presentation renderer's floating button; the header starts the slideshow instead. */
const SLIDESHOW_BUTTON_SELECTOR = '.pptx-slideshow-button';

/** A size in the renderers' 16px-root pixels, at Clopen's font size. */
const scaled = (px: number) => `calc(${px}px * var(--clopen-font-scale, 1))`;

/** The gap between one page of a document and the next; nothing around the pages. */
const PAGE_GAP = '8px';

const RENDERER_STYLE_PATCHES = `
:host { display: block; height: 100%; font-family: var(--font-sans, ui-sans-serif, system-ui, sans-serif); font-size: ${scaled(16)}; container: ${PREVIEW_CONTAINER} / inline-size; }
.file-render-shadow-target { height: 100%; overflow: auto; }
button, input, select, textarea { font-family: inherit; }
.tsel, .tsel span { color: transparent !important; }
.tsel::selection, .tsel span::selection { color: transparent; background: rgba(139, 92, 246, 0.35); }
.typst-toolbar, .drawing-toolbar, .pdf-toolbar, .pdf-nav-head, .fv-bpmn-modes, .fv-bpmn-zoom, ${SLIDESHOW_BUTTON_SELECTOR}, ${FOLDED_TOOLBARS.join(', ')} { display: none !important; }
.fv-bpmn-toolbar:not(:has(select:not([hidden]))) { display: none !important; }
/* Pages keep the size their author set; only the interface around them follows Clopen's. */
.docx-wrapper, .pptx-render-surface { font-size: 16px; }
/* A slide's text is black unless the file says otherwise, whatever the theme around it. */
.pptx-render-surface .slide { color: #000; }
/* Pages run edge to edge, a small gap apart: nothing around them but the backdrop. */
.docx-fit-viewer .docx-wrapper { padding: 0 !important; }
.docx-fit-viewer .docx-flow-frame, .docx-fit-viewer .docx-page-frame { margin: 0 0 ${PAGE_GAP} !important; }
.pdfViewer { padding: 0 !important; }
.pdfViewer .page { margin: 0 auto ${PAGE_GAP} !important; }
.odf-viewer, .pptx-viewer-shell, .flyfish-rtf-viewer, .typst-pages { padding: 0 !important; }
.flyfish-rtf-paper { max-width: none !important; width: 100% !important; box-sizing: border-box; margin: 0 0 ${PAGE_GAP} !important; border-radius: 0 !important; box-shadow: none !important; }
.typst-page-shell { margin: 0 auto ${PAGE_GAP} !important; }
.odf-page { margin: 0 0 ${PAGE_GAP} !important; border-radius: 0 !important; box-shadow: none !important; }
/* The binary inspector's row rule also lays out the list holding the rows, squeezing each value into a sliver. */
.fv-binary-inspector > div { display: block !important; padding: 0 !important; border: 0 !important; }
.excel-wrapper .sheet-tab.active { border-color: var(--clopen-accent-border) !important; background: var(--clopen-accent-soft) !important; color: var(--clopen-accent) !important; }
/* Pictures sit on Clopen's checkerboard (the preview's backdrop), as every image preview does. */
.image-viewer, .image-viewer img { background: transparent !important; box-shadow: none !important; }
/* Diagrams fill the preview on a page's colour — no card, no frame, no padding around the drawing. */
.drawing-viewer, .fv-bpmn { background: var(--file-viewer-content-bg) !important; min-height: 0 !important; }
.drawing-scroll { padding: 0 !important; box-sizing: border-box; }
.drawing-canvas { height: 100% !important; min-height: 0 !important; display: flex; align-items: center; justify-content: center; }
.drawing-canvas .drawing-svg, .drawing-canvas > svg, .drawing-mxgraph, .drawing-diagram-shell, .drawing-diagram-pan .drawing-diagram-svg { background: transparent !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
.drawing-canvas > svg { max-height: 100%; }
.drawing-diagram-shell { width: 100%; height: 100% !important; min-height: 0 !important; }
.drawing-diagram-pan { min-height: 100% !important; }
.drawing-canvas > svg[aria-label^='Excalidraw'] > rect:first-child { fill: transparent; }
.drawing-canvas > svg[aria-label^='Excalidraw'], .fv-bpmn-stage .djs-container > svg { filter: var(--clopen-diagram-filter); }
.fv-bpmn-stage, .fv-bpmn-diagram { margin: 0 !important; border: 0 !important; border-radius: 0 !important; background: transparent !important; }
/* The official diagrams.net viewer's frame fills the preview instead of a fixed 420px box. */
.drawing-canvas[data-drawing-rendered='official'] { width: 100% !important; height: 100% !important; box-sizing: border-box; }
.drawing-mxgraph { display: block; width: 100% !important; height: 100% !important; }
/* A mind map on a plain page: its grid was a second pattern beside the pictures' checkerboard. */
.xmind-stage { background: var(--file-viewer-bg) !important; }
.xmind-tabs { min-height: 0 !important; padding: 6px 12px !important; }
.xmind-tabs:not(:has(button + button)) { display: none !important; }
.xmind-tabs button { min-height: ${scaled(24)} !important; font-weight: 600 !important; }
/* E-books and data files fill the preview; a table of contents is solid, not see-through. */
.epub-toc, .umd-toc { background: var(--file-viewer-content-bg) !important; border-right: 1px solid var(--file-viewer-border) !important; }
.epub-stage-wrap, .umd-stage-wrap { padding: 0 !important; }
.epub-stage, .umd-stage { border-radius: 0 !important; box-shadow: none !important; }
.data-viewer { padding: 0 !important; }
.data-card { max-width: none !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
/* A renderer's banner naming the kind of file ("Geospatial preview", "MIDI file") repeats Clopen's header; the facts under it stay. */
.fv-binary-header h2, .email-header > span, .geo-panel > span, .geo-panel > h2, .data-header, .fv-midi-card header, .signature-title small, .signature-title h2 { display: none !important; }
.fv-midi-viewer { padding: 0 !important; background: var(--file-viewer-content-bg) !important; }
.fv-midi-card { max-width: none !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
.fv-midi-stats { gap: 0 !important; background: transparent !important; border-bottom: 1px solid var(--file-viewer-border); }
.fv-midi-stats div { padding: 8px 14px !important; background: transparent !important; }
.fv-midi-stats strong { margin-top: 2px !important; font-size: ${scaled(15)} !important; }
.fv-midi-table { font-size: ${scaled(13)} !important; }
.fv-midi-table th, .fv-midi-table td { padding: 6px 14px !important; }
.signature-header { padding: 8px 12px !important; gap: 8px !important; align-items: center !important; }
.signature-title p { margin: 0 !important; }
.signature-status { padding: 2px 8px !important; }
.signature-header { flex-wrap: wrap !important; }
.signature-phase { padding: 2px 8px !important; font-size: ${scaled(11)} !important; }
.signature-panel-actions { display: flex !important; flex-wrap: wrap; align-items: center; gap: 6px !important; width: 100%; }
.signature-panel-button { min-height: 0 !important; height: ${scaled(26)} !important; padding: 0 10px !important; font-size: ${scaled(12)} !important; border-radius: 6px !important; }
.signature-panel-validation { font-size: ${scaled(12)} !important; }
/* In a narrow preview a map's facts wait behind "Details", so the map gets the room. */
@container ${PREVIEW_CONTAINER} (max-width: 860px) {
	:host(:not([data-clopen-details])) .geo-panel { display: none !important; }
	:host(:not([data-clopen-details])) .geo-viewer { grid-template-rows: minmax(0, 1fr) !important; }
}
/* What a renderer says above a file — its kind, a title, a few facts — kept to a compact block. */
.fv-binary-header { gap: 2px 10px !important; padding: 8px 12px !important; }
.fv-binary-header h2 { font-size: ${scaled(15)} !important; }
.email-header, .data-header { padding: 10px 14px !important; max-height: none !important; }
.geo-panel { padding: 12px 14px !important; }
.geo-map-svg { padding: 0 !important; }
.email-header > span, .geo-panel > span, .data-header span { min-height: 0 !important; font-size: ${scaled(11)} !important; }
.email-header h2, .geo-panel h2, .data-header h2 { margin: 2px 0 6px !important; font-size: ${scaled(16)} !important; line-height: 1.3 !important; }
.email-meta { display: flex !important; flex-wrap: wrap; gap: 2px 16px !important; }
.email-meta p, .geo-panel dd, .geo-counts p { font-size: ${scaled(13)} !important; }
.geo-panel dl { gap: 6px 16px !important; }
.geo-panel dd { margin-top: 1px !important; }
.geo-counts { margin-top: 12px !important; }
.data-viewer { background: var(--file-viewer-content-bg) !important; }
.data-summary { gap: 0 !important; background: transparent !important; border-bottom: 1px solid var(--file-viewer-border); }
.data-summary div { padding: 8px 14px !important; background: transparent !important; }
.data-table th, .data-table td { padding: 5px 12px !important; }
.data-table th { background: var(--file-viewer-bg) !important; }
.data-table-wrap { max-height: none !important; border-top: 1px solid var(--file-viewer-border) !important; }
.asset-text { margin: 0 !important; padding: 8px 14px !important; background: var(--file-viewer-bg) !important; color: var(--file-viewer-text) !important; font-size: ${scaled(12)} !important; border-bottom: 1px solid var(--file-viewer-border); }
.data-summary strong { margin-top: 2px !important; font-size: ${scaled(14)} !important; }
@container ${PREVIEW_CONTAINER} (max-width: 860px) {
	.geo-panel dl { grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); }
	.geo-viewer { grid-template-rows: auto minmax(0, 1fr) !important; }
	.geo-map-frame { min-height: 320px !important; }
}
/* A message's body, tabs and attachments at Clopen's size. */
.email-text { font-size: ${scaled(13)} !important; padding: 12px 14px !important; line-height: 1.55 !important; }
.email-sidebar { padding: 10px !important; gap: 10px !important; }
.body-tabs { padding: 2px !important; gap: 2px !important; border-radius: 8px !important; }
.body-tabs button { height: ${scaled(26)} !important; font-size: ${scaled(12)} !important; font-weight: 600 !important; border-radius: 6px !important; }
.attachment-title { font-size: ${scaled(13)} !important; }
.attachment-item { min-height: 0 !important; padding: 6px 8px !important; gap: 0 8px !important; grid-template-columns: 32px minmax(0, 1fr) !important; border-radius: 8px !important; box-shadow: none !important; }
.attachment-item span { height: 28px !important; border-radius: 6px !important; }
.attachment-preview-head { min-height: 0 !important; padding: 6px 12px !important; }
.attachment-preview-head button { height: ${scaled(26)} !important; padding: 0 10px !important; font-size: ${scaled(12)} !important; font-weight: 600 !important; border-radius: 6px !important; background: var(--clopen-accent) !important; color: #fff !important; }
/* In a narrow panel the message reads top to bottom and scrolls as one, instead of squeezing four panes into the height. */
@container ${PREVIEW_CONTAINER} (max-width: 860px) {
	.email-viewer { height: auto !important; min-height: 100%; background: var(--file-viewer-content-bg) !important; }
	.email-body, .message-panel, .message-panel.has-attachment-preview { display: block !important; }
	.email-sidebar { max-height: none !important; }
	.email-html { height: 420px !important; }
	.email-text { height: auto !important; overflow: visible !important; }
	.attachment-target { min-height: 320px; }
}
.pdf-outline-button[data-clopen-blank='leaf'] { display: none !important; }
.pdf-outline-button[data-clopen-blank='parent'] .pdf-outline-title::before { content: 'Untitled section'; opacity: 0.6; }
`;

/**
 * Markup a renderer draws that needs more than a stylesheet. A PDF exported
 * from Word often carries outline entries whose title is only spaces: the
 * Outline tab showed them as tall blank rows between the real headings, or a
 * bare arrow. Blank leaves are hidden; a blank entry with children is named.
 */
function tidyRendererMarkup(root: ShadowRoot) {
	for (const button of root.querySelectorAll<HTMLElement>('.pdf-outline-button:not([data-clopen-blank])')) {
		const title = button.querySelector('.pdf-outline-title')?.textContent?.trim();
		if (title) {
			button.dataset.clopenBlank = 'no';
			continue;
		}
		const leaf = !!button.querySelector('.pdf-outline-toggle--empty');
		button.dataset.clopenBlank = leaf ? 'leaf' : 'parent';
	}
}


/**
 * How a preview fits its panel, and keeps fitting as the panel resizes until
 * someone zooms: pages and slides to the width, so they read top to bottom;
 * pictures whole. Diagrams fit themselves (bpmn.io and diagrams.net measure
 * their own drawing better than File Viewer can), and a spreadsheet, a map,
 * a model or a mailbox is an application of its own and keeps its scale.
 */
const FIT_TO_WIDTH: ReadonlySet<FileViewerCategory> = new Set(['office', 'document', 'ebook']);
const FIT_WHOLE: ReadonlySet<FileViewerCategory> = new Set(['image', 'medical-image']);

function previewFit(category: FileViewerCategory | undefined, spreadsheet: boolean): FileViewerFitOptions | undefined {
	if (!category || spreadsheet) return undefined;
	if (FIT_TO_WIDTH.has(category)) return { mode: 'width', resize: 'until-interaction' };
	if (FIT_WHOLE.has(category)) return { mode: 'contain', resize: 'until-interaction' };
	return undefined;
}

function buttonLabel(button: HTMLElement): string {
	return (button.getAttribute('aria-label') || button.title || button.textContent || '').replace(/\s+/g, ' ').trim();
}

function foldedTools(roots: ShadowRoot[], afterRun: () => void): FileViewerTool[] {
	const tools: FileViewerTool[] = [];
	for (const root of roots) {
		for (const bar of root.querySelectorAll(FOLDED_TOOLBARS.join(', '))) {
			for (const button of bar.querySelectorAll<HTMLButtonElement>('button')) {
				const label = buttonLabel(button);
				if (!label || UNFOLDED_BUTTON.test(label) || label.length === 1) continue;
				const pressed = button.getAttribute('aria-pressed');
				const active = pressed !== null ? pressed === 'true' : button.classList.contains('active') ? true : undefined;
				tools.push({
					label,
					active,
					disabled: button.disabled,
					run: () => {
						button.click();
						setTimeout(afterRun, 50);
					}
				});
			}
		}
	}
	return tools;
}

/** Every shadow root under `container` — the viewer's, and any a renderer nests. */
function shadowRoots(container: HTMLElement): ShadowRoot[] {
	return [container, ...container.querySelectorAll('*')]
		.map((element) => element.shadowRoot)
		.filter((root): root is ShadowRoot => !!root);
}

function addStylePatches(root: ShadowRoot) {
	if (root.querySelector('style[data-clopen-patch]')) return;
	const style = root.ownerDocument.createElement('style');
	style.dataset.clopenPatch = '';
	style.textContent = RENDERER_STYLE_PATCHES;
	root.appendChild(style);
}

/**
 * What File Viewer draws when it can't show a file: no renderer for the
 * format, a renderer that threw, or a renderer's own "couldn't read this"
 * panel — the file isn't what its name says, it is damaged, encrypted. Each
 * is hard-coded in the renderer's colours; Clopen shows its own message
 * instead. Errors about one part of a file that otherwise shows (a diagram
 * inside Markdown, one page, an export) are not failures.
 */
const MISSING_RENDERER_SELECTOR = '.file-viewer-missing-renderer';
const FAILURE_SELECTOR = [
	MISSING_RENDERER_SELECTOR,
	'.file-viewer-render-error',
	'.excel-wrapper > .error',
	'.typst-error',
	'.pptx-error',
	'.ppt-binary-error',
	'.eda-error',
	'.archive-error',
	'.email-error',
	'.chm-error',
	'.fv-midi-error'
].join(', ');

export interface FileViewerFailureInfo {
	/** No renderer handles the format at all. */
	unsupported: boolean;
	/** What the renderer said, for the curious. */
	detail: string;
}

function findFailure(root: ShadowRoot): FileViewerFailureInfo | null {
	for (const element of root.querySelectorAll<HTMLElement>(FAILURE_SELECTOR)) {
		// Some renderers keep an empty, hidden error panel around.
		if (element.getClientRects().length === 0) continue;
		// The message, without the labels of buttons that came with it.
		const message = element.cloneNode(true) as HTMLElement;
		for (const control of message.querySelectorAll('button, a, input, select')) control.remove();
		const detail = message.textContent?.replace(/\s+/g, ' ').trim() ?? '';
		if (!detail && !element.matches(MISSING_RENDERER_SELECTOR)) continue;
		return { unsupported: element.matches(MISSING_RENDERER_SELECTOR), detail };
	}
	return null;
}

/**
 * Formats File Viewer's own print gets right: it prints these from what the
 * renderer laid out for print. Its other print copies the drawn markup out
 * of the page, which comes out blank from a shadow root, a sandboxed frame or
 * a canvas — those print through `printDrawing` or not at all.
 */
const NATIVE_PRINT_EXTENSIONS = new Set([
	'pdf', 'docx', 'docm', 'dotx', 'dotm', 'doc', 'dot', 'ppt', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm',
	'typ', 'typst', 'dxf', 'dwg', 'dwf', 'dwfx', 'xps'
]);

/** Drawings that are an SVG in the preview, and how to frame each for print. */
const PRINTABLE_SVGS: { selector: string; viewport?: string }[] = [
	{ selector: ".drawing-canvas > svg[aria-label^='Excalidraw']" },
	{ selector: '.drawing-diagram-svg' },
	{ selector: '.fv-bpmn-stage .djs-container > svg', viewport: '.viewport' }
];

/** Pictures File Viewer draws itself (TIFF, HEIC…). */
const PRINTABLE_IMAGE = '.image-viewer img';

/** A renderer's own button for the list beside its document (an e-book's contents). */
const CONTENTS_TOOL = /^(?:table of )?contents$/i;

/** Panels of facts beside a drawing, hidden in a narrow preview until asked for. */
const DETAIL_PANELS = ['.geo-panel'];

/** The diagrams.net viewer in its frame: its pages, and a way to ask it things. */
interface DrawioBridge {
	frame: HTMLIFrameElement;
	channel: string;
	page: number;
	pages: number;
}

function drawioFrames(roots: ShadowRoot[]): HTMLIFrameElement[] {
	return roots.flatMap((root) => Array.from(root.querySelectorAll<HTMLIFrameElement>('iframe.drawing-mxgraph')));
}

/**
 * What the header above a preview drives — the one bar a preview has. The
 * renderers' own toolbars that carry the same things are hidden.
 */
export interface FileViewerControls {
	zoom: FileViewerZoomState | null;
	canPrint: boolean;
	zoomIn(): void;
	zoomOut(): void;
	resetZoom(): void;
	print(): void;
	/** Where a paged document is, when it has more than one page. */
	page: { current: number; total: number } | null;
	goToPage(page: number): void;
	/** Whether the list beside the document (its pages, or an e-book's contents) shows; null when there is none. */
	sidebar: boolean | null;
	/** What that list holds, for the header's wording. */
	sidebarNoun: 'pages' | 'contents';
	toggleSidebar(): void;
	/** Starts a presentation's slideshow; null for anything else. */
	startSlideshow: (() => void) | null;
	/** What else a renderer's own toolbar offered (a model's wireframe, a map's fit…). */
	tools: FileViewerTool[];
	/** Plays a file that is music but has no player of its own (MIDI); null otherwise. */
	playback: { playing: boolean; toggle(): void } | null;
}

export interface FileViewerTool {
	label: string;
	/** A switch's state; undefined for a plain button. */
	active?: boolean;
	disabled: boolean;
	run(): void;
}

export interface MountedFileViewer {
	/** Follow a change of Clopen's theme or font size without redrawing the file. */
	setAppearance(appearance: PreviewAppearance): void;
	destroy(): void;
}

export interface MountOptions {
	appearance: PreviewAppearance;
	/** Use the pack's renderers too; the caller has made sure it is installed. */
	withPack: boolean;
	/** The header's controls, and every change to what they can do. */
	onControls?: (controls: FileViewerControls) => void;
	/** The renderer gave up on the file, during the load or after it (a worker's parse). */
	onFailure?: (failure: FileViewerFailureInfo) => void;
	/**
	 * A link in the document was clicked. Without this the browser opens it in a
	 * new tab; with it, Clopen decides, and `scrollTo` brings a place in the
	 * document itself (an `id` or an anchor's `name`) into view.
	 */
	onLink?: (href: string, scrollTo: (fragment: string) => boolean) => void;
}

function applyAppearance(container: HTMLElement, appearance: PreviewAppearance) {
	for (const [name, value] of Object.entries(themeVariables(appearance.dark))) container.style.setProperty(name, value);
	const palette = appearance.dark ? PALETTE.dark : PALETTE.light;
	container.style.setProperty('--clopen-accent', palette.accent);
	container.style.setProperty('--clopen-accent-soft', palette.accentSoft);
	container.style.setProperty('--clopen-accent-border', appearance.dark ? 'rgba(139, 92, 246, 0.45)' : '#ddd6fe');
	container.style.setProperty('--clopen-font-scale', String(appearance.fontScale));
	// Excalidraw's own dark mode — the drawing inverted, its hues turned back —
	// for the diagram renderers that have none of their own.
	container.style.setProperty('--clopen-diagram-filter', appearance.dark ? 'invert(93%) hue-rotate(180deg)' : 'none');
	container.style.colorScheme = appearance.dark ? 'dark' : 'light';
}

/**
 * Draw a file into `container`. `fileName` picks the renderer by its
 * extension — pass what `viewerFileName()` gives for files whose own name
 * doesn't say. `onFailure` hears when File Viewer can't show the file, so
 * the caller can say so in Clopen's own words.
 */
export async function mountFileViewer(
	container: HTMLElement,
	source: Blob,
	fileName: string,
	options: MountOptions
): Promise<MountedFileViewer> {
	const [core, pack] = await Promise.all([loadCore(), options.withPack ? loadPackRenderers() : Promise.resolve([])]);
	let appearance = options.appearance;
	// A spreadsheet's cells are drawn on a canvas in the colours the viewer's
	// theme picks; in dark they'd sit under a file's own black text and fills.
	// Its grid stays light, as in the app that made it; its bar follows Clopen.
	const extension = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase();
	const lightCanvas = core.definitions.some((definition) => definition.id.startsWith('spreadsheet') && definition.extensions.includes(extension));
	const category = FILE_VIEWER_CATEGORY_BY_EXTENSION.get(extension);
	const viewerTheme = (current: PreviewAppearance) => (current.dark && !lightCanvas ? 'dark' : 'light');
	applyAppearance(container, appearance);

	let viewer: FileViewerInstance | null = null;

	// A diagrams.net diagram lives in a sandboxed frame; it reports its pages
	// and hands over its drawing as SVG when asked (see the asset patches).
	let drawio: DrawioBridge | null = null;
	let pendingDrawioSvg: ((svg: string) => void) | null = null;
	const askDrawio = (bridge: DrawioBridge, message: Record<string, unknown>) =>
		bridge.frame.contentWindow?.postMessage({ fileViewerDrawio: bridge.channel, ...message }, '*');
	const onDrawioMessage = (event: MessageEvent) => {
		const data = event.data as { fileViewerDrawio?: unknown; pages?: unknown; page?: unknown; svg?: unknown } | null;
		if (!data || typeof data.fileViewerDrawio !== 'string') return;
		const frame = drawioFrames(shadowRoots(container)).find((candidate) => candidate.contentWindow === event.source);
		if (!frame) return;
		if (typeof data.pages === 'number') {
			drawio = { frame, channel: data.fileViewerDrawio, pages: data.pages, page: typeof data.page === 'number' ? data.page : 0 };
			publish();
		}
		if (typeof data.svg === 'string') {
			pendingDrawioSvg?.(data.svg);
			pendingDrawioSvg = null;
		}
	};
	window.addEventListener('message', onDrawioMessage);

	// MIDI has no sound in File Viewer; Clopen plays it on a small synth.
	const isMidi = extension === 'mid' || extension === 'midi';
	let midi: ParsedMidi | null = null;
	let playing: MidiPlayback | null = null;
	const stopMidi = () => {
		playing?.stop();
		playing = null;
	};
	const toggleMidi = async () => {
		if (playing) {
			stopMidi();
		} else {
			midi ??= parseMidi(await source.arrayBuffer());
			if (midi.notes.length === 0) return;
			playing = playMidi(midi, () => {
				playing = null;
				publish();
			});
		}
		publish();
	};

	// Facts panels beside a drawing (a map's), hidden in a narrow preview.
	let detailsShown = false;
	const applyDetails = () => {
		for (const root of shadowRoots(container)) {
			if (root.host) root.host.toggleAttribute('data-clopen-details', detailsShown);
		}
	};

	/** How the header's Print prints this preview; null when nothing prints well. */
	const printer = (roots: ShadowRoot[], nativePrint: boolean): (() => void) | null => {
		if (nativePrint && NATIVE_PRINT_EXTENSIONS.has(extension) && viewer) {
			const current = viewer;
			return () => void current.print();
		}
		const bridge = drawio;
		if (bridge && bridge.frame.isConnected) {
			return () => {
				pendingDrawioSvg = (svg) => printMarkup(svg, fileName);
				askDrawio(bridge, { askSvg: true });
			};
		}
		for (const { selector, viewport } of PRINTABLE_SVGS) {
			const svg = roots.map((root) => root.querySelector<SVGSVGElement>(selector)).find((found) => !!found);
			if (svg) return () => printMarkup(croppedSvg(svg, viewport), fileName);
		}
		const image = roots.map((root) => root.querySelector<HTMLImageElement>(PRINTABLE_IMAGE)).find((found) => !!found?.src);
		if (image) return () => printMarkup(`<img src="${image.src}" alt="">`, fileName);
		return null;
	};

	const publish = () => {
		if (!viewer || !options.onControls) return;
		const current = viewer;
		const roots = shadowRoots(container);
		const availability = current.getCapabilities();
		const view = current.getViewState();
		const total = view?.pageCount ?? 0;
		const bridge = drawio && drawio.frame.isConnected ? drawio : null;
		const page = bridge
			? bridge.pages > 1
				? { current: bridge.page + 1, total: bridge.pages }
				: null
			: total > 1
				? { current: Math.min(Math.max(view?.page ?? 1, 1), total), total }
				: null;
		let sidebar = typeof view?.navigation?.visible === 'boolean' ? view.navigation.visible : null;
		let sidebarNoun: 'pages' | 'contents' = 'pages';
		let toggleOwnSidebar: (() => void) | null = null;
		const slideshowButton = roots
			.map((root) => root.querySelector<HTMLButtonElement>(SLIDESHOW_BUTTON_SELECTOR))
			.find((button) => !!button);
		const print = printer(roots, availability.print);
		let tools = foldedTools(roots, publish);
		// An e-book's table of contents is the same thing as a PDF's page list —
		// a list beside the document — so it takes the same place in the header.
		const contents = tools.find((tool) => CONTENTS_TOOL.test(tool.label));
		if (contents && sidebar === null) {
			sidebar = contents.active ?? false;
			sidebarNoun = 'contents';
			toggleOwnSidebar = contents.run;
			tools = tools.filter((tool) => tool !== contents);
		}
		if (roots.some((root) => DETAIL_PANELS.some((selector) => root.querySelector(selector)))) {
			tools.unshift({
				label: 'Details',
				active: detailsShown,
				disabled: false,
				run: () => {
					detailsShown = !detailsShown;
					applyDetails();
					publish();
				}
			});
		}
		options.onControls({
			zoom: availability.zoom ? current.getZoomState() : null,
			canPrint: print !== null,
			zoomIn: () => void current.zoomIn(),
			zoomOut: () => void current.zoomOut(),
			resetZoom: () => void current.resetZoom(),
			print: () => print?.(),
			page,
			goToPage: (target) => {
				if (!page) return;
				const wanted = Math.min(Math.max(Math.round(target), 1), page.total);
				if (bridge) askDrawio(bridge, { goToPage: wanted - 1 });
				else void current.applyViewState({ page: wanted }).then(publish);
			},
			sidebar,
			sidebarNoun,
			toggleSidebar: () => {
				if (sidebar === null) return;
				if (toggleOwnSidebar) toggleOwnSidebar();
				else void current.applyViewState({ navigation: { visible: !sidebar } }).then(publish);
			},
			startSlideshow: slideshowButton ? () => slideshowButton.click() : null,
			tools,
			playback: isMidi ? { playing: playing !== null, toggle: () => void toggleMidi() } : null
		});
	};

	let failed = false;
	let loaded = false;
	let republishFrame = 0;
	const republishSoon = () => {
		if (republishFrame) return;
		republishFrame = requestAnimationFrame(() => {
			republishFrame = 0;
			publish();
		});
	};
	const reportFailure = (root: ShadowRoot) => {
		if (failed || !loaded) return;
		const failure = findFailure(root);
		if (!failure) return;
		failed = true;
		options.onFailure?.(failure);
	};

	const scrollToFragment = (fragment: string): boolean => {
		if (!fragment) return false;
		for (const root of shadowRoots(container)) {
			const target =
				root.getElementById(fragment) ?? root.querySelector<HTMLElement>(`a[name="${CSS.escape(fragment)}"]`);
			if (target) {
				target.scrollIntoView({ block: 'start', behavior: 'smooth' });
				return true;
			}
		}
		return false;
	};
	const onLinkClick = (event: MouseEvent) => {
		if (!options.onLink || event.defaultPrevented || event.button !== 0) return;
		const anchor = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement && node.hasAttribute('href'));
		if (!anchor) return;
		const href = anchor.getAttribute('href') ?? '';
		// A PDF's own jumps (to a page, a heading) are the viewer's to make.
		if (!href || /^javascript:/i.test(href) || (href.startsWith('#') && anchor.closest('.annotationLayer, .pdf-outline-button'))) return;
		event.preventDefault();
		event.stopPropagation();
		options.onLink(href, scrollToFragment);
	};
	container.addEventListener('click', onLinkClick, true);

	// Theme each shadow root as it appears: the viewer's own, then any a
	// renderer nests, before its first paint where possible.
	const themed = new Map<ShadowRoot, ThemedRoot>();
	const tidiers: MutationObserver[] = [];
	const themeRoots = () => {
		for (const root of shadowRoots(container)) {
			if (themed.has(root)) continue;
			addStylePatches(root);
			if (root.host) root.host.toggleAttribute('data-clopen-details', detailsShown);
			themed.set(root, themeRendererStyles(root, appearance));
			const tidier = new MutationObserver((records) => {
				tidyRendererMarkup(root);
				reportFailure(root);
				// What the header offers can follow the drawing in (a diagram to print);
				// a pan or zoom only restyles, and doesn't change it.
				if (loaded && records.some((record) => record.type === 'childList')) republishSoon();
			});
			tidier.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style', 'class'] });
			tidiers.push(tidier);
			tidyRendererMarkup(root);
		}
	};
	const rootWatcher = new MutationObserver(themeRoots);
	rootWatcher.observe(container, { childList: true, subtree: true });

	viewer = core.createViewer(container, {
		onEvent: (event) => {
			if (event.type === 'load-complete') {
				themeRoots();
				for (const root of themed.values()) root.refresh();
			}
			if (
				event.type === 'zoom-change' ||
				event.type === 'operation-availability-change' ||
				event.type === 'view-state-change' ||
				event.type === 'location-change' ||
				event.type === 'load-complete'
			) {
				publish();
			}
		},
		options: {
			renderers: rendererPlugins(core, pack),
			rendererMode: 'replace',
			autoRenderers: false,
			toolbar: false,
			search: false,
			watermark: false,
			// The viewer's chrome follows Clopen; documents keep their pages
			// white through each renderer's own dark-mode switch below.
			theme: viewerTheme(appearance),
			locale: 'en-US',
			ui: { density: 'compact' },
			// Panels resize; a document keeps fitting the preview until someone
			// zooms it themselves (`previewFit`).
			fit: previewFit(category, lightCanvas),
			// A shadow root keeps Clopen's stylesheet out of the renderers' markup
			// and lets the patches above in.
			styleIsolation: 'shadow',
			// Zoom lives in Clopen's header; the PDF keeps its page navigation.
			pdf: { zoomToolbar: false, darkMode: false },
			image: { rotation: false },
			// Links inside a document may open; remote images and fonts it points at may not.
			docx: {
				darkMode: false,
				externalLinkPolicy: 'allow',
				externalResourcePolicy: 'block',
				workerUrl: asset('vendor/docx/docx.worker.js'),
				workerJsZipUrl: asset('vendor/docx/jszip.min.js')
			},
			// Spelled out rather than left to each engine: some find their worker
			// next to their own module, which Vite's dependency bundling moves.
			presentation: {
				workerUrl: asset('vendor/pptx/pptx.worker.js'),
				pptModuleUrl: asset('vendor/ppt/dist/pptjs.mjs'),
				pptWorkerUrl: asset('vendor/ppt/dist/pptjs.worker.js')
			},
			// Columns are sized from their values; dragging a header widens one the
			// sizing cut short.
			spreadsheet: { workerUrl: asset('vendor/xlsx/sheet.worker.js'), resizableColumns: true },
			// draw.io files are drawn by the official diagrams.net viewer the pack
			// carries, in a sandboxed frame; the renderer's own simplified drawing
			// is the fallback if it fails.
			drawing: {
				preferOfficial: options.withPack,
				viewerScriptUrl: asset('vendor/drawio/viewer-static.min.js')
			}
		}
	});
	const destroy = () => {
		window.removeEventListener('message', onDrawioMessage);
		container.removeEventListener('click', onLinkClick, true);
		cancelAnimationFrame(republishFrame);
		stopMidi();
		rootWatcher.disconnect();
		for (const tidier of tidiers.splice(0)) tidier.disconnect();
		for (const root of themed.values()) root.destroy();
		themed.clear();
		void viewer?.destroy('component-unmount');
		viewer = null;
	};
	try {
		// Every renderer, media included, reads the bytes from an ArrayBuffer.
		await viewer.load({ buffer: await source.arrayBuffer(), filename: fileName, size: source.size });
	} catch (error) {
		destroy();
		throw error;
	}
	themeRoots();
	for (const root of themed.values()) root.refresh();
	loaded = true;
	for (const root of themed.keys()) reportFailure(root);
	publish();
	return {
		setAppearance(next) {
			if (next.dark === appearance.dark && next.fontScale === appearance.fontScale) return;
			const themeChanged = next.dark !== appearance.dark;
			appearance = next;
			applyAppearance(container, appearance);
			for (const root of themed.values()) root.setAppearance(appearance);
			if (themeChanged) viewer?.updateOptions({ theme: viewerTheme(appearance) });
		},
		destroy
	};
}
