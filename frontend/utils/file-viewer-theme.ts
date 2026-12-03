/**
 * Makes File Viewer's renderers look like the rest of Clopen.
 *
 * Every renderer brings one stylesheet into the preview's shadow root, and
 * almost all of them hard-code a light interface: the PDF page list, the
 * archive tree, the CAD layer panel, the e-mail headers. None has a dark
 * variant, none follows Clopen's font size, and their narrow layouts switch
 * on the window's width, not the panel's. Rather than restyle each renderer
 * by hand — there are more than twenty, and each update can move a class —
 * this reads their stylesheets as they arrive and writes one override sheet:
 *
 * - Colours of the interface are mapped onto Clopen's palette: light
 *   surfaces become Clopen's dark ones in dark mode, text and borders follow,
 *   and the renderers' blue accent becomes Clopen's violet in both themes.
 * - Its type follows Clopen's font size: pixel font sizes, line heights and
 *   control heights scale with `--clopen-font-scale`.
 * - What the author of a file made — a PDF page, a slide, a cell's own
 *   colour, a drawing — is left alone (`isContentSelector`); inline styles,
 *   which is where documents keep their colours, are never touched.
 * - `@media` rules on the window's width become `@container` rules on the
 *   preview's, so a narrow panel gets the narrow layout.
 *
 * The colour maths is plain functions, tested on their own; the stylesheet
 * walking needs a browser.
 */

export interface PreviewAppearance {
	dark: boolean;
	/** Clopen's font size over the 16px root the renderers are drawn for. */
	fontScale: number;
}

/** The container name the preview's root carries. */
export const PREVIEW_CONTAINER = 'clopen-preview';

/** Clopen's palette: Tailwind slate surfaces, violet accent. */
export const PALETTE = {
	dark: {
		canvas: '#020617', // slate-950: around a page
		surface: '#0f172a', // slate-900: panels, toolbars
		raised: '#1e293b', // slate-800: hover, selected rows
		strong: '#334155', // slate-700
		border: '#1e293b',
		borderStrong: '#334155',
		text: '#e2e8f0', // slate-200
		muted: '#94a3b8', // slate-400
		accent: '#a78bfa', // violet-400
		accentStrong: '#8b5cf6', // violet-500
		accentSoft: 'rgba(139, 92, 246, 0.16)'
	},
	light: {
		canvas: '#f1f5f9',
		surface: '#ffffff',
		raised: '#f1f5f9',
		strong: '#e2e8f0',
		border: '#e2e8f0',
		borderStrong: '#cbd5e1',
		text: '#0f172a',
		muted: '#64748b',
		accent: '#7c3aed', // violet-600
		accentStrong: '#7c3aed',
		accentSoft: '#f5f3ff' // violet-50
	}
} as const;

export interface Rgba {
	r: number;
	g: number;
	b: number;
	a: number;
}

const NAMED: Record<string, Rgba> = {
	white: { r: 255, g: 255, b: 255, a: 1 },
	black: { r: 0, g: 0, b: 0, a: 1 }
};

/** A CSS colour token: hex, rgb()/rgba() in either syntax, or white/black. */
export const COLOR_TOKEN = /#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|\b(?:white|black)\b/gi;

export function parseColor(token: string): Rgba | null {
	const value = token.trim().toLowerCase();
	if (value in NAMED) return NAMED[value];
	if (value.startsWith('#')) {
		const hex = value.slice(1);
		const expand = (part: string) => (part.length === 1 ? part + part : part);
		let parts: string[];
		if (hex.length === 3 || hex.length === 4) parts = hex.split('').map(expand);
		else if (hex.length === 6 || hex.length === 8) parts = hex.match(/../g) ?? [];
		else return null;
		const [r, g, b, a] = parts.map((part) => parseInt(part, 16));
		if ([r, g, b].some((channel) => Number.isNaN(channel))) return null;
		return { r, g, b, a: a === undefined ? 1 : a / 255 };
	}
	const match = /^rgba?\(([^)]*)\)$/.exec(value);
	if (!match) return null;
	const numbers = match[1]
		.replace(/\//g, ' ')
		.split(/[\s,]+/)
		.filter(Boolean);
	if (numbers.length < 3) return null;
	const channel = (part: string) => (part.endsWith('%') ? (parseFloat(part) / 100) * 255 : parseFloat(part));
	const alpha = numbers[3] === undefined ? 1 : numbers[3].endsWith('%') ? parseFloat(numbers[3]) / 100 : parseFloat(numbers[3]);
	const [r, g, b] = numbers.slice(0, 3).map(channel);
	if ([r, g, b, alpha].some((part) => Number.isNaN(part))) return null;
	return { r, g, b, a: alpha };
}

/** Perceived lightness, 0 (black) to 1 (white). */
export function lightness({ r, g, b }: Rgba): number {
	return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/**
 * HSL saturation, 0 (grey) to 1. Tailwind's slate greys sit around 0.2–0.4;
 * the renderers' accents and status colours, light tints included, above 0.55.
 */
export function saturation({ r, g, b }: Rgba): number {
	const max = Math.max(r, g, b) / 255;
	const min = Math.min(r, g, b) / 255;
	const chroma = max - min;
	if (chroma === 0) return 0;
	const l = (max + min) / 2;
	return Math.min(1, chroma / (1 - Math.abs(2 * l - 1)));
}

/** Hue in degrees. */
export function hue({ r, g, b }: Rgba): number {
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	if (max === min) return 0;
	const delta = max - min;
	let degrees: number;
	if (max === r) degrees = ((g - b) / delta) % 6;
	else if (max === g) degrees = (b - r) / delta + 2;
	else degrees = (r - g) / delta + 4;
	return (degrees * 60 + 360) % 360;
}

/** The renderers' accent: blues and teals, which Clopen draws in violet. */
function isAccent(color: Rgba): boolean {
	const h = hue(color);
	return saturation(color) > 0.55 && h >= 170 && h <= 235;
}

function withAlpha(color: string, alpha: number): string {
	if (alpha >= 0.999) return color;
	const parsed = parseColor(color);
	if (!parsed) return color;
	return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${+(parsed.a * alpha).toFixed(3)})`;
}

/** A status colour (red, green, amber…) made readable on a dark surface. */
function brighten(color: Rgba): string {
	const h = Math.round(hue(color));
	return `hsl(${h} 80% 72% / ${color.a})`;
}

export type ColorRole = 'background' | 'text' | 'border';

/**
 * The colour Clopen uses for `token` in `role`, or null to keep it. Only
 * interface colours reach this; see `isContentSelector`.
 */
export function mapColor(token: string, role: ColorRole, dark: boolean, stage = false): string | null {
	const color = parseColor(token);
	if (!color || color.a < 0.04) return null;
	const palette = dark ? PALETTE.dark : PALETTE.light;
	const light = lightness(color);
	const accent = isAccent(color);

	if (!dark) {
		// Light theme: the renderers' neutrals are close to Clopen's already;
		// only their blue becomes violet.
		if (!accent) return null;
		if (role === 'background') return withAlpha(light > 0.8 ? palette.accentSoft : palette.accentStrong, color.a);
		if (role === 'border') return withAlpha(light > 0.75 ? '#ddd6fe' : palette.accentStrong, color.a);
		return withAlpha(palette.accent, color.a);
	}

	if (role === 'background') {
		// Light tints and the deep blues of a renderer's own dark theme are a
		// selection or an active tab; a mid blue is a filled button.
		if (accent) return light > 0.7 || light < 0.3 ? palette.accentSoft : withAlpha(palette.accentStrong, color.a);
		if (saturation(color) > 0.55 && light > 0.75) return `hsl(${Math.round(hue(color))} 60% 20% / ${color.a})`;
		// The grey a renderer lays a document on is Clopen's canvas, not a raised control.
		if (stage && light >= 0.86 && light < 0.965) return withAlpha(palette.canvas, color.a);
		if (light >= 0.965) return withAlpha(palette.surface, color.a);
		if (light >= 0.88) return withAlpha(palette.raised, color.a);
		if (light >= 0.7) return withAlpha(palette.strong, color.a);
		return null;
	}
	if (role === 'border') {
		if (accent) return withAlpha(light > 0.75 ? 'rgba(139, 92, 246, 0.45)' : palette.accentStrong, color.a);
		// A hairline a renderer draws in translucent ink (a table's row rule) is
		// invisible once laid on a dark surface in the same translucency — whether
		// the ink was dark for a light page or light for its own dark theme.
		if (color.a <= 0.5) return palette.border;
		if (light >= 0.86) return withAlpha(palette.border, color.a);
		if (light >= 0.6) return withAlpha(palette.borderStrong, color.a);
		return null;
	}
	// Text. A near-white tint is a renderer's dark-theme body text, not an accent.
	if (accent && light >= 0.8) return withAlpha(palette.text, color.a);
	if (accent) return withAlpha(palette.accent, color.a);
	if (saturation(color) > 0.55 && light < 0.6) return brighten(color);
	if (light < 0.3) return withAlpha(palette.text, color.a);
	if (light < 0.62) return withAlpha(palette.muted, color.a);
	return null;
}

const BACKGROUND_PROPERTIES = ['background-color', 'background-image'];
const TEXT_PROPERTIES = ['color', 'caret-color', 'fill', 'stroke', 'text-decoration-color'];
const BORDER_PROPERTIES = [
	'border-top-color',
	'border-right-color',
	'border-bottom-color',
	'border-left-color',
	'outline-color',
	'box-shadow',
	'column-rule-color'
];
const SIZE_PROPERTIES = ['font-size', 'line-height', 'height', 'min-height'];

/**
 * Selectors for what a file's author made, which keep their own colours and
 * size: PDF pages and their text layers, Word pages, slides, drawings,
 * models, maps, code. A class token counts when it is one of these or ends
 * in one of the suffixes.
 */
const CONTENT_CLASSES = new Set([
	'page',
	'slide',
	'textlayer',
	'annotationlayer',
	'annotationeditorlayer',
	'xfalayer',
	'canvaswrapper',
	'pdfviewer',
	'docx',
	'docx-wrapper',
	'tsel',
	'hljs',
	'markdown-body',
	'djs-container',
	'flyfish-pptx-content'
]);
const CONTENT_SUFFIXES = [
	'-page',
	'-page-canvas',
	'-page-surface',
	'-paper',
	'-slide',
	'-slide-canvas',
	'-slide-surface',
	'-sheet-canvas',
	'-cell-content',
	'-svg',
	'-canvas',
	'-diagram',
	'-mxgraph',
	'-document-body',
	'-email-body',
	'-content-frame'
];
const CONTENT_TAGS = /(?:^|[\s>+~(,])(?:canvas|svg|img|video|iframe|path|rect|text|g)(?=$|[\s>+~:.#[),])/i;

export function isContentSelector(selector: string): boolean {
	if (CONTENT_TAGS.test(selector)) return true;
	for (const token of selector.match(/\.[\w-]+/g) ?? []) {
		const name = token.slice(1).toLowerCase();
		if (CONTENT_CLASSES.has(name)) return true;
		if (CONTENT_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
		if (name.startsWith('hljs-') || name.startsWith('token')) return true;
	}
	return false;
}

/**
 * Whether a rule styles the area a renderer lays its document on — a shell,
 * wrapper, stage or viewport — judged by the last class of its selector.
 */
export function isStageSelector(selector: string): boolean {
	const last = selector.split(',').map((part) => part.trim().split(/[\s>+~]+/).pop() ?? '');
	return last.some((compound) =>
		(compound.match(/\.[\w-]+/g) ?? []).some((token) =>
			/(?:^|[-_])(?:shell|wrapper|stage|viewport|workspace|backdrop|scroller|scroll|area|frame|root|viewer|container|main)$/i.test(token.slice(1))
		)
	);
}

/**
 * A page someone laid out — a PDF or Word page, a slide, an e-mail body. Its
 * text is black unless the file says otherwise, as in the app that made it;
 * without this, text that sets no colour of its own would inherit Clopen's
 * light interface text in dark mode and vanish on the white page.
 */
const PAGE_CLASSES = new Set(['page', 'slide', 'docx']);
const PAGE_SUFFIXES = ['-page', '-page-surface', '-paper', '-slide', '-slide-surface', '-document-body', '-email-body'];

export function isPageSelector(selector: string): boolean {
	return selector.split(',').every((part) => {
		const last = part.trim().split(/[\s>+~]+/).pop() ?? '';
		if (/:{1,2}[\w-]+/.test(last.replace(/:not\([^)]*\)/g, ''))) return false;
		return (last.match(/\.[\w-]+/g) ?? []).some((token) => {
			const name = token.slice(1).toLowerCase();
			return PAGE_CLASSES.has(name) || PAGE_SUFFIXES.some((suffix) => name.endsWith(suffix));
		});
	});
}

/** Replace every colour in a declaration value for `role`; null when nothing changes. */
export function mapDeclaration(value: string, role: ColorRole, dark: boolean, stage = false): string | null {
	let changed = false;
	const mapped = value.replace(COLOR_TOKEN, (token) => {
		const next = mapColor(token, role, dark, stage);
		if (next === null) return token;
		changed = true;
		return next;
	});
	return changed ? mapped : null;
}

/**
 * The role of a colour a renderer keeps in a custom property, read from its
 * name (`--bpmn-bg`, `--panel-border`, `--toolbar-fg`); null when the name
 * doesn't say.
 */
export function customPropertyRole(name: string): ColorRole | null {
	// The last word that names a role wins: `--outline-text` is text,
	// `--outline-hover-bg` a background.
	const words = name.toLowerCase().replace(/^--/, '').split(/[-_]/).reverse();
	for (const word of words) {
		if (/^(?:border|line|divider|outline|stroke|separator|rule|ring)s?$/.test(word)) return 'border';
		if (/^(?:fg|text|ink|foreground|color|colour|muted|label|title|heading)$/.test(word)) return 'text';
		if (/^(?:bg|background|surface|panel|button|card|fill|toolbar|header|sidebar|chrome|backdrop|canvas)$/.test(word)) return 'background';
	}
	return null;
}

/** A pixel size scaled by Clopen's font size; null for anything else. */
export function scaleSize(value: string): string | null {
	const match = /^(\d+(?:\.\d+)?)px$/.exec(value.trim());
	if (!match || parseFloat(match[1]) === 0) return null;
	return `calc(${match[1]}px * var(--clopen-font-scale, 1))`;
}

/** The override declarations for one rule, or '' when it keeps its look. */
export function overrideDeclarations(
	style: CSSStyleDeclaration | Record<string, string>,
	appearance: Pick<PreviewAppearance, 'dark'>,
	stage = false
): string {
	const read = (property: string): string =>
		'getPropertyValue' in style && typeof style.getPropertyValue === 'function'
			? (style as CSSStyleDeclaration).getPropertyValue(property)
			: ((style as Record<string, string>)[property] ?? '');
	const declarations: string[] = [];
	const push = (property: string, value: string | null) => {
		if (value !== null) declarations.push(`${property}: ${value}`);
	};
	for (const property of BACKGROUND_PROPERTIES) {
		const value = read(property);
		if (value && value !== 'none') push(property, mapDeclaration(value, 'background', appearance.dark, stage));
	}
	for (const property of TEXT_PROPERTIES) {
		const value = read(property);
		if (value) push(property, mapDeclaration(value, 'text', appearance.dark));
	}
	for (const property of BORDER_PROPERTIES) {
		const value = read(property);
		if (!value) continue;
		if (property === 'box-shadow' && /\b0 \d+px \d{2,}px\b|\b\d{2,}px\b/.test(value) && !/\binset\b/.test(value)) {
			// Clopen sets cards apart with a border, not a soft drop shadow,
			// which reads as a smudge on a dark surface anyway.
			push(property, 'none');
			continue;
		}
		push(property, mapDeclaration(value, 'border', appearance.dark));
	}
	for (const property of SIZE_PROPERTIES) {
		const value = read(property);
		if (value) push(property, scaleSize(value));
	}
	const names = 'getPropertyValue' in style && typeof style.getPropertyValue === 'function'
		? Array.from(style as CSSStyleDeclaration)
		: Object.keys(style);
	for (const name of names) {
		if (!name.startsWith('--')) continue;
		const role = customPropertyRole(name);
		const value = read(name);
		if (role && value) push(name, mapDeclaration(value, role, appearance.dark, stage));
	}
	return declarations.join('; ');
}

/** A media condition on width alone, as a container condition; null otherwise. */
export function containerCondition(mediaText: string): string | null {
	const text = mediaText.trim().replace(/^only\s+/i, '');
	const withoutScreen = text.replace(/^(?:screen|all)\s+and\s+/i, '');
	if (/\b(?:print|speech|forced-colors|prefers-|hover|pointer|orientation|resolution|aspect-ratio|height)\b/i.test(withoutScreen)) {
		return null;
	}
	if (!/\b(?:max-|min-)?width\b/i.test(withoutScreen)) return null;
	if (withoutScreen.includes(',')) return null;
	return withoutScreen;
}

/** `vw` lengths read the window; inside the preview they mean the preview. */
export function containerUnits(cssText: string): string {
	return cssText.replace(/(\d(?:\.\d+)?)vw\b/g, '$1cqw');
}

// ---------------------------------------------------------------------------
// Browser side
// ---------------------------------------------------------------------------

const OVERRIDE_ATTRIBUTE = 'data-clopen-theme';

function overridesFor(rules: CSSRuleList, appearance: PreviewAppearance): string {
	const out: string[] = [];
	for (const rule of Array.from(rules)) {
		if (rule instanceof CSSStyleRule) {
			const selector = rule.selectorText;
			if (!selector) continue;
			if (isContentSelector(selector)) {
				if (appearance.dark && isPageSelector(selector) && !rule.style.getPropertyValue('color')) {
					out.push(`${selector} { color: #000 }`);
				}
				continue;
			}
			const declarations = overrideDeclarations(rule.style, appearance, isStageSelector(selector));
			if (declarations) out.push(`${selector} { ${declarations} }`);
		} else if (rule instanceof CSSMediaRule || (typeof CSSContainerRule !== 'undefined' && rule instanceof CSSContainerRule)) {
			const inner = overridesFor(rule.cssRules, appearance);
			if (!inner) continue;
			const prelude = rule instanceof CSSMediaRule ? `@media ${rule.media.mediaText}` : `@container ${(rule as CSSContainerRule).conditionText}`;
			out.push(`${prelude} { ${inner} }`);
		} else if (rule instanceof CSSSupportsRule) {
			const inner = overridesFor(rule.cssRules, appearance);
			if (inner) out.push(`@supports ${rule.conditionText} { ${inner} }`);
		}
	}
	return out.join('\n');
}

/** Turn a sheet's width media rules into container rules, in place. */
function containWidthRules(sheet: CSSStyleSheet) {
	const rules = sheet.cssRules;
	for (let index = rules.length - 1; index >= 0; index--) {
		const rule = rules[index];
		if (!(rule instanceof CSSMediaRule)) continue;
		const condition = containerCondition(rule.media.mediaText);
		if (!condition) continue;
		const body = Array.from(rule.cssRules)
			.map((inner) => containerUnits(inner.cssText))
			.join('\n');
		try {
			sheet.insertRule(`@container ${PREVIEW_CONTAINER} ${condition} { ${body} }`, index);
			sheet.deleteRule(index + 1);
		} catch {
			// A browser without container queries keeps the window's media rule.
		}
	}
}

export interface ThemedRoot {
	setAppearance(appearance: PreviewAppearance): void;
	/** Read the renderers' stylesheets again — after a file finishes loading. */
	refresh(): void;
	destroy(): void;
}

/**
 * Keep the renderers' styles in `root` themed: the ones there now and every
 * one a renderer adds later (tabs, nested viewers, lazy panels).
 */
export function themeRendererStyles(root: ShadowRoot, initial: PreviewAppearance): ThemedRoot {
	let appearance = initial;
	const contained = new WeakSet<CSSStyleSheet>();
	let override: HTMLStyleElement | null = null;

	let retry = 0;
	const render = () => {
		const styles = Array.from(root.querySelectorAll('style')).filter(
			(style) => !style.hasAttribute(OVERRIDE_ATTRIBUTE) && !style.hasAttribute('data-clopen-patch')
		);
		// A style added while the root wasn't in the document yet has no sheet
		// until it is; look again on the next frame.
		if (styles.some((style) => !style.sheet) && root.host.isConnected) {
			cancelAnimationFrame(retry);
			retry = requestAnimationFrame(render);
		}
		const text = styles
			.map((style) => style.sheet)
			.filter((sheet): sheet is CSSStyleSheet => !!sheet)
			.map((sheet) => {
				if (!contained.has(sheet)) {
					contained.add(sheet);
					containWidthRules(sheet);
				}
				return overridesFor(sheet.cssRules, appearance);
			})
			.join('\n');
		if (!override || !override.isConnected) {
			override = root.ownerDocument.createElement('style');
			override.setAttribute(OVERRIDE_ATTRIBUTE, '');
		}
		override.textContent = text;
		// Last in the root, so it wins over the renderers' rules of equal weight.
		root.appendChild(override);
	};

	let scheduled = false;
	const schedule = () => {
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			render();
		});
	};
	// A renderer adds a stylesheet, or fills one it added empty.
	const isRendererStyle = (node: Node | null): boolean =>
		node instanceof HTMLStyleElement && !node.hasAttribute(OVERRIDE_ATTRIBUTE) && !node.hasAttribute('data-clopen-patch');
	const observer = new MutationObserver((records) => {
		for (const record of records) {
			const target = record.target instanceof Text ? record.target.parentNode : record.target;
			if (isRendererStyle(target) || Array.from(record.addedNodes).some(isRendererStyle)) {
				schedule();
				return;
			}
		}
	});
	observer.observe(root, { childList: true, subtree: true, characterData: true });
	render();

	return {
		setAppearance(next) {
			appearance = next;
			render();
		},
		refresh: render,
		destroy() {
			observer.disconnect();
			cancelAnimationFrame(retry);
			override?.remove();
		}
	};
}
