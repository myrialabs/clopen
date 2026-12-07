import { describe, expect, test } from 'bun:test';

import { safeReturnPath, updatePageUrl } from './page';

describe('safeReturnPath', () => {
	test('keeps a path on this origin, query and hash included', () => {
		expect(safeReturnPath('/projects/abc?tab=git#top')).toBe('/projects/abc?tab=git#top');
	});

	test('never sends the tab to another site', () => {
		expect(safeReturnPath('https://example.com/')).toBe('/');
		expect(safeReturnPath('//example.com/')).toBe('/');
		expect(safeReturnPath('/\\example.com')).toBe('/');
		expect(safeReturnPath('javascript:alert(1)')).toBe('/');
		expect(safeReturnPath('')).toBe('/');
		expect(safeReturnPath(null)).toBe('/');
	});
});

describe('updatePageUrl', () => {
	test('carries where to come back to', () => {
		expect(updatePageUrl('/a?b=1')).toBe('/api/update/page?return=%2Fa%3Fb%3D1');
		expect(updatePageUrl('//evil')).toBe('/api/update/page?return=%2F');
	});
});
