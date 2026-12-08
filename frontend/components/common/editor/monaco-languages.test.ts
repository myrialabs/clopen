/**
 * Which language a file opens in — and with it whether Toggle Line Comment
 * knows the comment syntax. A dotfile or an extension-less name used to fall
 * through to plain text, where Ctrl/Cmd+/ does nothing.
 */

import { describe, it, expect } from 'bun:test';
import { detectLanguageFromFilename, isEnvFileName } from './monaco-languages';

describe('isEnvFileName', () => {
	it('accepts every dotenv naming', () => {
		for (const name of ['.env', '.env.local', '.env.production.local', '.env.example', 'prod.env', '.ENV']) {
			expect(isEnvFileName(name)).toBe(true);
		}
	});

	it('leaves a real language extension to that language', () => {
		for (const name of ['.env.json', 'app.env.ts', '.envrc', 'environment.ts', 'env.d.ts']) {
			expect(isEnvFileName(name)).toBe(false);
		}
	});

	it('reads the name from a full path', () => {
		expect(isEnvFileName('/repo/apps/web/.env.local')).toBe(true);
		expect(isEnvFileName('C:\\repo\\.env')).toBe(true);
	});
});

describe('detectLanguageFromFilename', () => {
	it('detects dotfiles and extension-less names by their whole name', () => {
		expect(detectLanguageFromFilename('.gitignore')).toBe('ignore');
		expect(detectLanguageFromFilename('.dockerignore')).toBe('ignore');
		expect(detectLanguageFromFilename('.zshrc')).toBe('shell');
		expect(detectLanguageFromFilename('.envrc')).toBe('shell');
		expect(detectLanguageFromFilename('.editorconfig')).toBe('ini');
		expect(detectLanguageFromFilename('Makefile')).toBe('makefile');
		expect(detectLanguageFromFilename('Dockerfile')).toBe('dockerfile');
		expect(detectLanguageFromFilename('Dockerfile.dev')).toBe('dockerfile');
		expect(detectLanguageFromFilename('api.dockerfile')).toBe('dockerfile');
	});

	it('detects env before anything else', () => {
		expect(detectLanguageFromFilename('/repo/.env.production.local')).toBe('env');
		expect(detectLanguageFromFilename('.dev.vars')).toBe('env');
		expect(detectLanguageFromFilename('.env.json')).toBe('json');
	});

	it('still maps by extension', () => {
		expect(detectLanguageFromFilename('src/app.tsx')).toBe('typescript');
		expect(detectLanguageFromFilename('Cargo.toml')).toBe('toml');
		expect(detectLanguageFromFilename('style.sass')).toBe('scss');
		expect(detectLanguageFromFilename('notes.unknown')).toBe('plaintext');
	});
});
