import { describe, expect, test } from 'bun:test';
import { packModuleMatcher, packOutputFiles, type BundleGraph, type GraphChunk } from './preview-pack-graph';

const isPack = packModuleMatcher(['@file-viewer/renderer-dicom', '@file-viewer/renderer-data']);

function chunk(fileName: string, extra: Partial<GraphChunk> = {}): GraphChunk {
	return { fileName, imports: [], dynamicImports: [], facadeModuleId: null, moduleIds: [], code: '', ...extra };
}

function graph(chunks: GraphChunk[], assets: BundleGraph['assets'] = [], importers: Record<string, string[]> = {}): BundleGraph {
	return { entries: ['assets/main.js'], chunks, assets, dynamicImportersOf: (id) => importers[id] ?? [] };
}

describe('packModuleMatcher', () => {
	test('a package takes all of itself, a path only what is under it', () => {
		const matches = packModuleMatcher(['@file-viewer/renderer-drawing/dist/bpmn', 'bpmn-js']);
		expect(matches('/repo/node_modules/@file-viewer/renderer-drawing/dist/bpmn.js')).toBe(true);
		expect(matches('/repo/node_modules/@file-viewer/renderer-drawing/dist/bpmnRuntime.js')).toBe(true);
		expect(matches('/repo/node_modules/@file-viewer/renderer-drawing/dist/drawing.js')).toBe(false);
		expect(matches('/repo/node_modules/bpmn-js/lib/Viewer.js')).toBe(true);
		expect(matches('/repo/node_modules/bpmn-js-extra/index.js')).toBe(false);
	});
});

describe('packOutputFiles', () => {
	test('keeps what the entry reaches and moves what only a pack renderer loads', () => {
		const files = packOutputFiles(
			graph([
				chunk('assets/main.js', { imports: ['assets/shared.js'], dynamicImports: ['assets/pdf.js', 'assets/dicom.js'] }),
				chunk('assets/shared.js'),
				chunk('assets/pdf.js', { facadeModuleId: '/repo/node_modules/@file-viewer/renderer-pdf/dist/pdf.js' }),
				chunk('assets/dicom.js', {
					facadeModuleId: '/repo/node_modules/@file-viewer/renderer-dicom/dist/dicom.js',
					imports: ['assets/shared.js', 'assets/dicom-codec.js']
				}),
				chunk('assets/dicom-codec.js')
			]),
			isPack
		);
		expect(files).toEqual(['assets/dicom-codec.js', 'assets/dicom.js']);
	});

	test('moves a third-party chunk only pack code loads, keeps one bundled code loads', () => {
		const files = packOutputFiles(
			graph(
				[
					chunk('assets/main.js', { dynamicImports: ['assets/sql.js', 'assets/heic.js'] }),
					chunk('assets/sql.js', { facadeModuleId: '/repo/node_modules/sql.js/dist/sql-wasm.js' }),
					chunk('assets/heic.js', { facadeModuleId: '/repo/node_modules/heic2any/dist/heic2any.js' })
				],
				[],
				{
					'/repo/node_modules/sql.js/dist/sql-wasm.js': ['/repo/node_modules/@file-viewer/renderer-data/dist/data.js'],
					'/repo/node_modules/heic2any/dist/heic2any.js': ['/repo/node_modules/@file-viewer/renderer-image/dist/image.js']
				}
			),
			isPack
		);
		expect(files).toEqual(['assets/sql.js']);
	});

	test('a merged entry with no facade moves when all its modules are the pack\'s', () => {
		const files = packOutputFiles(
			graph([
				chunk('assets/main.js', { dynamicImports: ['assets/index-a.js', 'assets/index-b.js'] }),
				chunk('assets/index-a.js', {
					moduleIds: ['\0commonjsHelpers.js', '/repo/node_modules/@file-viewer/renderer-dicom/dist/index.js']
				}),
				chunk('assets/index-b.js', {
					moduleIds: ['/repo/node_modules/@file-viewer/renderer-dicom/dist/index.js', '/repo/frontend/utils/shared.ts']
				})
			]),
			isPack
		);
		expect(files).toEqual(['assets/index-a.js']);
	});

	test('assets follow whoever names them, workers included', () => {
		const files = packOutputFiles(
			graph(
				[
					chunk('assets/main.js', { code: 'new URL("pdf.worker-1.js", import.meta.url)', dynamicImports: ['assets/dicom.js'] }),
					chunk('assets/dicom.js', {
						facadeModuleId: '/repo/node_modules/@file-viewer/renderer-dicom/dist/dicom.js',
						code: 'new Worker(new URL("decode-worker-2.js", import.meta.url))'
					})
				],
				[
					{ fileName: 'assets/pdf.worker-1.js', code: 'fetch("pdf-3.wasm")' },
					{ fileName: 'assets/pdf-3.wasm', code: null },
					{ fileName: 'assets/decode-worker-2.js', code: 'fetch("codec-4.wasm")' },
					{ fileName: 'assets/codec-4.wasm', code: null },
					{ fileName: 'favicon.svg', code: null }
				]
			),
			isPack
		);
		expect(files).toEqual(['assets/codec-4.wasm', 'assets/decode-worker-2.js', 'assets/dicom.js']);
	});
});
