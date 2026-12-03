import { describe, expect, test } from 'bun:test';
import { DEFAULT_RENDERER_DEFINITIONS } from '@file-viewer/core/headless';
import { PREVIEW_PACK_EXTENSIONS, PREVIEW_PACK_PACKAGES } from './preview-pack';
import { FILE_VIEWER_CATEGORY_BY_EXTENSION } from './file-viewer-formats';

const PACK_PACKAGES = new Set<string>(PREVIEW_PACK_PACKAGES);
/**
 * Bundled renderers that need what only the pack carries: RTF's parser, the
 * official diagrams.net viewer, the BPMN entry and bpmn.io behind it.
 */
const PACK_CAPABILITY_EXTENSIONS = new Set(['rtf', 'drawio', 'dio', 'bpmn']);

describe('PREVIEW_PACK_EXTENSIONS', () => {
	test('lists exactly the formats whose renderer ships in the pack', () => {
		const expected = new Set<string>(PACK_CAPABILITY_EXTENSIONS);
		for (const definition of DEFAULT_RENDERER_DEFINITIONS) {
			if (PACK_PACKAGES.has(definition.packageName ?? '')) {
				for (const extension of definition.extensions) expected.add(extension);
			}
		}
		expect([...PREVIEW_PACK_EXTENSIONS].sort()).toEqual([...expected].sort());
	});

	test('every pack format is one File Viewer draws', () => {
		for (const extension of PREVIEW_PACK_EXTENSIONS) {
			expect(FILE_VIEWER_CATEGORY_BY_EXTENSION.has(extension)).toBe(true);
		}
	});
});
