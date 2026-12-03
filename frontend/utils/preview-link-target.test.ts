import { describe, expect, test } from 'bun:test';
import { linkCandidates } from './preview-link-target';

const project = '/work/app';
const pdf = '/work/app/docs/README.pdf';

describe('linkCandidates', () => {
	test('a relative link is resolved from the document', () => {
		expect(linkCandidates('guide/start.md#install', pdf, project, 'http://app')).toEqual({
			candidates: ['/work/app/docs/guide/start.md'],
			fragment: 'install'
		});
		expect(linkCandidates('../CHANGELOG.md', pdf, project, 'http://app')?.candidates).toEqual(['/work/app/CHANGELOG.md']);
	});

	test('an address a tool made up from a path is tried from the document up to the project', () => {
		const target = linkCandidates('http://localhost:50777/operations/release/X.md', pdf, project, 'http://app');
		expect(target?.candidates).toEqual([
			'/work/app/docs/operations/release/X.md',
			'/work/app/operations/release/X.md'
		]);
	});

	test('addresses on other sites are not project files', () => {
		expect(linkCandidates('https://example.com/a.md', pdf, project, 'http://app')).toBeNull();
		expect(linkCandidates('mailto:a@b.co', pdf, project, 'http://app')).toBeNull();
	});

	test('an absolute path inside the project is kept as it is', () => {
		expect(linkCandidates('/work/app/src/a.ts', pdf, project, 'http://app')?.candidates[0]).toBe('/work/app/src/a.ts');
	});

	test('a fragment alone has no file to look for', () => {
		expect(linkCandidates('#top', pdf, project, 'http://app')).toEqual({ candidates: [], fragment: 'top' });
	});
});
