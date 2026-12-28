/**
 * The code editor's version, as pinned in package.json. Part of its address,
 * so a browser can keep the files for good and still get a new version's.
 */
export const MONACO_VERSION = '0.55.1';

/** Where Clopen serves the editor's files from (backend/http/monaco-assets.ts). */
export const MONACO_PATH = `/api/monaco/${MONACO_VERSION}/vs`;
