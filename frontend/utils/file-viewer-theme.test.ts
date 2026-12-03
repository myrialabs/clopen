import { describe, expect, test } from 'bun:test';
import {
	PALETTE,
	containerCondition,
	containerUnits,
	customPropertyRole,
	isContentSelector,
	isPageSelector,
	isStageSelector,
	mapColor,
	mapDeclaration,
	overrideDeclarations,
	parseColor,
	saturation,
	scaleSize
} from './file-viewer-theme';

describe('parseColor', () => {
	test('reads hex, rgb in both syntaxes and named colours', () => {
		expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
		expect(parseColor('#1769d8')).toEqual({ r: 23, g: 105, b: 216, a: 1 });
		expect(parseColor('#00000080')?.a).toBeCloseTo(0.5, 2);
		expect(parseColor('rgb(15, 23, 42)')).toEqual({ r: 15, g: 23, b: 42, a: 1 });
		expect(parseColor('rgb(15 23 42 / 14%)')?.a).toBeCloseTo(0.14, 5);
		expect(parseColor('rgba(0,0,0,.2)')?.a).toBeCloseTo(0.2, 5);
		expect(parseColor('white')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
		expect(parseColor('currentColor')).toBeNull();
		expect(parseColor('#12')).toBeNull();
	});

	test('tells slate greys from accents', () => {
		expect(saturation(parseColor('#334155')!)).toBeLessThan(0.55);
		expect(saturation(parseColor('#f1f5f9')!)).toBeLessThan(0.55);
		expect(saturation(parseColor('#1769d8')!)).toBeGreaterThan(0.55);
		expect(saturation(parseColor('#edf5ff')!)).toBeGreaterThan(0.55);
	});
});

describe('mapColor', () => {
	test('a translucent hairline becomes an opaque border in dark, so it stays visible', () => {
		expect(mapColor('rgba(15, 23, 42, 0.08)', 'border', true)).toBe(PALETTE.dark.border);
		expect(mapColor('rgba(148, 163, 184, 0.18)', 'border', true)).toBe(PALETTE.dark.border);
		expect(mapColor('rgba(15, 23, 42, 0.08)', 'border', false)).toBeNull();
	});

	test('dark: light surfaces, text and borders take Clopen’s dark palette', () => {
		expect(mapColor('#ffffff', 'background', true)).toBe(PALETTE.dark.surface);
		expect(mapColor('#f8fafc', 'background', true)).toBe(PALETTE.dark.surface);
		expect(mapColor('#e2e8f0', 'background', true)).toBe(PALETTE.dark.raised);
		expect(mapColor('#1e293b', 'text', true)).toBe(PALETTE.dark.text);
		expect(mapColor('#64748b', 'text', true)).toBe(PALETTE.dark.muted);
		expect(mapColor('#d7dee8', 'border', true)).toBe(PALETTE.dark.border);
	});

	test('dark: what is already dark stays, and transparency is kept', () => {
		expect(mapColor('#0f172a', 'background', true)).toBeNull();
		expect(mapColor('#e2e8f0', 'text', true)).toBeNull();
		expect(mapColor('transparent', 'background', true)).toBeNull();
		expect(mapColor('rgba(255, 255, 255, 0.5)', 'background', true)).toBe('rgba(15, 23, 42, 0.5)');
	});

	test('the blue accent becomes violet in both themes', () => {
		expect(mapColor('#1769d8', 'text', true)).toBe(PALETTE.dark.accent);
		expect(mapColor('#edf5ff', 'background', true)).toBe(PALETTE.dark.accentSoft);
		expect(mapColor('#1769d8', 'text', false)).toBe(PALETTE.light.accent);
		expect(mapColor('#edf5ff', 'background', false)).toBe(PALETTE.light.accentSoft);
	});

	test('light: neutrals are left as they are', () => {
		expect(mapColor('#ffffff', 'background', false)).toBeNull();
		expect(mapColor('#1e293b', 'text', false)).toBeNull();
	});

	test('dark: a renderer’s own dark-theme tints read as text and selection', () => {
		expect(mapColor('#cffafe', 'text', true)).toBe(PALETTE.dark.text);
		expect(mapColor('#1e3a8a', 'background', true)).toBe(PALETTE.dark.accentSoft);
	});

	test('dark: a status colour stays its hue but reads on a dark surface', () => {
		expect(mapColor('#b91c1c', 'text', true)).toMatch(/^hsl\(0 80% 72%/);
	});
});

describe('mapDeclaration', () => {
	test('maps every colour in a value and reports no change as null', () => {
		expect(mapDeclaration('inset 3px 0 0 #408fff', 'border', true)).toBe(`inset 3px 0 0 ${PALETTE.dark.accentStrong}`);
		expect(mapDeclaration('linear-gradient(#ffffff, #f8fafc)', 'background', true)).toBe(
			`linear-gradient(${PALETTE.dark.surface}, ${PALETTE.dark.surface})`
		);
		expect(mapDeclaration('none', 'background', true)).toBeNull();
	});
});

describe('overrideDeclarations', () => {
	test('themes colours, drops soft drop shadows in dark and scales type', () => {
		const declarations = overrideDeclarations(
			{
				'background-color': '#f8fafc',
				color: '#1e293b',
				'border-top-color': '#d7dee8',
				'box-shadow': '0 16px 42px rgba(25, 42, 54, 0.08)',
				'font-size': '12px',
				height: '30px'
			},
			{ dark: true }
		);
		expect(declarations).toContain(`background-color: ${PALETTE.dark.surface}`);
		expect(declarations).toContain(`color: ${PALETTE.dark.text}`);
		expect(declarations).toContain(`border-top-color: ${PALETTE.dark.border}`);
		expect(declarations).toContain('box-shadow: none');
		expect(declarations).toContain('font-size: calc(12px * var(--clopen-font-scale, 1))');
		expect(declarations).toContain('height: calc(30px * var(--clopen-font-scale, 1))');
	});

	test('a rule with nothing to change gives nothing', () => {
		expect(overrideDeclarations({ display: 'flex', 'font-size': '1em' }, { dark: true })).toBe('');
	});
});

describe('isContentSelector', () => {
	test('a document’s own surfaces are content', () => {
		expect(isContentSelector('.pdfViewer .page')).toBe(true);
		expect(isContentSelector('.textLayer span')).toBe(true);
		expect(isContentSelector('.docx-wrapper > section.docx')).toBe(true);
		expect(isContentSelector('.pptx-slide')).toBe(true);
		expect(isContentSelector('.drawing-stage svg')).toBe(true);
		expect(isContentSelector('.model-viewer canvas')).toBe(true);
		expect(isContentSelector('.fv-bpmn-diagram')).toBe(true);
		expect(isContentSelector('.flyfish-pptx-content ._css_2')).toBe(true);
	});

	test('the interface around it is not', () => {
		expect(isContentSelector('.pdf-nav-pane')).toBe(false);
		expect(isContentSelector('.pdf-page-button--active')).toBe(false);
		expect(isContentSelector('.pdf-page-meter strong')).toBe(false);
		expect(isContentSelector('.archive-tree-row:hover')).toBe(false);
		expect(isContentSelector('.data-table th')).toBe(false);
	});
});

describe('customPropertyRole', () => {
	test('reads a colour variable’s role from its name', () => {
		expect(customPropertyRole('--bpmn-bg')).toBe('background');
		expect(customPropertyRole('--bpmn-button')).toBe('background');
		expect(customPropertyRole('--bpmn-fg')).toBe('text');
		expect(customPropertyRole('--bpmn-border')).toBe('border');
		expect(customPropertyRole('--outline-depth')).toBe('border');
		expect(customPropertyRole('--xmind-outline-text')).toBe('text');
		expect(customPropertyRole('--xmind-outline-hover-bg')).toBe('background');
		expect(customPropertyRole('--page-scale')).toBeNull();
	});

	test('a rule’s colour variables are themed too', () => {
		const declarations = overrideDeclarations({ '--bpmn-bg': '#f4f7fa', '--bpmn-fg': '#172033', '--bpmn-gap': '4px' }, { dark: true });
		expect(declarations).toContain(`--bpmn-bg: ${PALETTE.dark.surface}`);
		expect(declarations).toContain(`--bpmn-fg: ${PALETTE.dark.text}`);
		expect(declarations).not.toContain('--bpmn-gap');
	});
});

describe('isStageSelector', () => {
	test('the area a document lies on takes the canvas colour', () => {
		expect(isStageSelector('.pdf-shell')).toBe(true);
		expect(isStageSelector('.pdf-content .pdf-wrapper')).toBe(true);
		expect(isStageSelector('.pdf-nav-pane')).toBe(false);
		expect(isStageSelector('.pdf-wrapper .pdf-page-button')).toBe(false);
		expect(mapColor('#edf2f7', 'background', true, true)).toBe(PALETTE.dark.canvas);
		expect(mapColor('#edf2f7', 'background', true, false)).toBe(PALETTE.dark.raised);
	});
});

describe('isPageSelector', () => {
	test('pages and slides, not their parts or states', () => {
		expect(isPageSelector('.pptx-render-surface .slide')).toBe(true);
		expect(isPageSelector('.pdfViewer .page')).toBe(true);
		expect(isPageSelector('.docx-wrapper > section.docx')).toBe(true);
		expect(isPageSelector('.ofd-page')).toBe(true);
		expect(isPageSelector('.page .textLayer')).toBe(false);
		expect(isPageSelector('.slide:hover')).toBe(false);
		expect(isPageSelector('.markdown-body')).toBe(false);
	});
});

describe('containerCondition', () => {
	test('width media conditions become container conditions', () => {
		expect(containerCondition('(max-width: 720px)')).toBe('(max-width: 720px)');
		expect(containerCondition('screen and (min-width: 900px)')).toBe('(min-width: 900px)');
		expect(containerCondition('only screen and (max-width: 640px)')).toBe('(max-width: 640px)');
	});

	test('anything else stays a media rule', () => {
		expect(containerCondition('print')).toBeNull();
		expect(containerCondition('(forced-colors: active)')).toBeNull();
		expect(containerCondition('(prefers-color-scheme: dark)')).toBeNull();
		expect(containerCondition('(max-width: 720px) and (hover: none)')).toBeNull();
		expect(containerCondition('(max-width: 600px), print')).toBeNull();
	});

	test('viewport widths in a rule become the preview’s', () => {
		expect(containerUnits('.pane { width: min(78vw, 240px); }')).toBe('.pane { width: min(78cqw, 240px); }');
	});
});

describe('scaleSize', () => {
	test('scales pixel sizes only', () => {
		expect(scaleSize('13px')).toBe('calc(13px * var(--clopen-font-scale, 1))');
		expect(scaleSize('1.35')).toBeNull();
		expect(scaleSize('100%')).toBeNull();
	});
});
