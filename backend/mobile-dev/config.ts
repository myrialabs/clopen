import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { getClopenDir } from '../utils/paths';

function configPath(): string {
	return join(getClopenDir(), 'mobile-dev', 'config.json');
}

function defaultMobileInstallRoot(): string {
	return join(getClopenDir(), 'mobile-dev', 'tools');
}

export function getMobileInstallRoot(): string {
	try {
		const value = JSON.parse(readFileSync(configPath(), 'utf8')) as { installRoot?: unknown };
		if (typeof value.installRoot === 'string' && isAbsolute(value.installRoot)) return value.installRoot;
	} catch {
		return defaultMobileInstallRoot();
	}
	return defaultMobileInstallRoot();
}

export function setMobileInstallRoot(path: string): string {
	const requestedPath = path.trim();
	if (!isAbsolute(requestedPath)) throw new Error('Choose an existing absolute install folder.');
	try {
		if (!statSync(requestedPath).isDirectory()) throw new Error('Choose an existing folder for installation.');
		accessSync(requestedPath, constants.W_OK);
	} catch {
		throw new Error('Choose an existing writable folder for installation.');
	}
	const installRoot = resolve(requestedPath);
	mkdirSync(join(getClopenDir(), 'mobile-dev'), { recursive: true });
	writeFileSync(configPath(), JSON.stringify({ installRoot }, null, 2), 'utf8');
	return installRoot;
}
