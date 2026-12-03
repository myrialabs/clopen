import { describe, expect, test } from 'bun:test';
import { DEFAULT_RENDERER_DEFINITIONS } from '@file-viewer/core/headless';
import {
	FILE_VIEWER_CATEGORY_BY_EXTENSION,
	FILE_VIEWER_EXTENSION_ALIASES,
	FILE_VIEWER_EXTENSION_BY_MIME,
	FILE_VIEWER_FORMATS,
	RENDERED_CODE_EXTENSIONS,
	TEXT_RENDERABLE_EXTENSIONS
} from './file-viewer-formats';

describe('FILE_VIEWER_FORMATS', () => {
	test('matches the installed renderer definitions, category by category', () => {
		const installed = new Map<string, Set<string>>();
		for (const definition of DEFAULT_RENDERER_DEFINITIONS) {
			const category = definition.category as string;
			const extensions = installed.get(category) ?? new Set<string>();
			for (const extension of definition.extensions) extensions.add(extension);
			installed.set(category, extensions);
		}
		const declared = Object.fromEntries(
			Object.entries(FILE_VIEWER_FORMATS).map(([category, list]) => [category, [...list].sort()])
		);
		const expected = Object.fromEntries([...installed].map(([category, list]) => [category, [...list].sort()]));
		expect(declared).toEqual(expected);
	});

	test('every derived list points at a format the viewer has', () => {
		for (const extension of TEXT_RENDERABLE_EXTENSIONS) {
			expect(FILE_VIEWER_CATEGORY_BY_EXTENSION.has(extension)).toBe(true);
		}
		for (const extension of RENDERED_CODE_EXTENSIONS) {
			expect(FILE_VIEWER_CATEGORY_BY_EXTENSION.get(extension)).toBe('code');
		}
		for (const extension of [...Object.values(FILE_VIEWER_EXTENSION_BY_MIME), ...Object.values(FILE_VIEWER_EXTENSION_ALIASES)]) {
			expect(FILE_VIEWER_CATEGORY_BY_EXTENSION.has(extension)).toBe(true);
		}
	});
});
