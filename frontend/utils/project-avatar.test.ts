import { describe, expect, it } from 'bun:test';
import { projectAvatars, sharedProjectNames } from './project-avatar';

const initials = (...names: string[]) => {
	const avatars = projectAvatars(names.map((name, index) => ({ id: String(index), name })));
	return names.map((_, index) => avatars.get(String(index))?.initials);
};

describe('projectAvatars', () => {
	it('takes a letter from each of the first two words, or the first two letters', () => {
		expect(initials('toko-admin', 'blog', 'x')).toEqual(['Ta', 'Bl', 'X']);
	});

	it('tells projects with the same first letters apart', () => {
		expect(initials('clicktrainer', 'clicklander')).toEqual(['Ct', 'Cl']);
	});

	it('gives two projects of one name the same letters and colour', () => {
		const avatars = projectAvatars([{ id: 'a', name: 'app' }, { id: 'b', name: 'app' }]);
		expect(avatars.get('a')).toEqual(avatars.get('b')!);
	});

	it('copes with names that hold no letters', () => {
		expect(initials('---')).toEqual(['?']);
	});
});

describe('sharedProjectNames', () => {
	it('holds only names used more than once', () => {
		expect([...sharedProjectNames([{ id: '1', name: 'app' }, { id: '2', name: 'app' }, { id: '3', name: 'blog' }])]).toEqual(['app']);
	});
});
