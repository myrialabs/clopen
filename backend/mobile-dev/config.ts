import { join } from 'node:path';
import { getClopenDir } from '../utils/paths';

export function getMobileInstallRoot(): string {
	return join(getClopenDir(), 'mobile-dev', 'tools');
}
