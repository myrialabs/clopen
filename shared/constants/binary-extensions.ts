/**
 * Shared binary file extension constants.
 * Single source of truth used by both backend (file-type-detection) and frontend (file-type).
 *
 * The native sets are what Clopen previews itself — images, media, archives,
 * fonts, SQLite. File Viewer (see file-viewer-formats.ts) draws the rest.
 */

import {
	EDITOR_OWNED_CATEGORIES,
	FILE_VIEWER_CATEGORY_BY_EXTENSION,
	FILE_VIEWER_EXTENSION_ALIASES,
	RENDERED_CODE_EXTENSIONS,
	SOURCE_ONLY_EXTENSIONS,
	TEXT_RENDERABLE_EXTENSIONS
} from './file-viewer-formats';

/**
 * Images the browser decodes itself — shown in an `<img>`, where the image
 * editor can open them too. HEIC, TIFF and JPEG XL need File Viewer's decoders.
 */
export const NATIVE_IMAGE_EXTENSIONS = new Set([
	'.png', '.jpg', '.jpeg', '.jfif', '.gif', '.webp', '.avif', '.apng', '.bmp', '.ico',
]);

/** Audio for the browser's `<audio>`. Support varies (AIFF in Safari only, WMA nowhere); a file that won't play falls back to a download. */
export const NATIVE_AUDIO_EXTENSIONS = new Set([
	'.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.weba', '.wma', '.aiff', '.aif',
]);

/**
 * Video for the browser's `<video>`. Whether one plays depends on the codec
 * inside (AVI, WMV and FLV almost never do); the preview falls back to a
 * download when it can't.
 */
export const NATIVE_VIDEO_EXTENSIONS = new Set([
	'.mp4', '.m4v', '.webm', '.ogv', '.mov', '.avi', '.mkv', '.flv', '.wmv', '.mpeg', '.mpg', '.3gp', '.3g2', '.m2ts',
]);

/**
 * Archives Clopen lists itself with ZipKit — ZIP and everything built on it,
 * tar in its compressed flavours, 7z, and single compressed files. RAR, CAB,
 * ISO and the rest go to File Viewer's archive renderer in the preview pack.
 */
export const NATIVE_ARCHIVE_EXTENSIONS = new Set([
	'.zip', '.cbz', '.jar', '.war', '.ear', '.apk', '.aab', '.aar', '.apks', '.xapk', '.ipa', '.xpi', '.vsix',
	'.nupkg', '.whl', '.egg', '.appx', '.msix', '.sketch',
	'.tar', '.tgz', '.gz', '.gzip', '.tbz', '.tbz2', '.bz2', '.bzip2', '.txz', '.xz', '.tzst', '.zst', '.7z',
]);

/** Fonts Clopen shows as a type specimen through the FontFace API. */
export const NATIVE_FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.woff', '.woff2']);

/** SQLite databases — read on the server by Clopen, or by the pack's sql.js when only the bytes are at hand. */
export const DATABASE_EXTENSIONS = new Set(['.sqlite', '.sqlite3', '.db', '.db3']);

/**
 * File Viewer formats (and their aliases) that are always bytes. Formats that are often text —
 * CSV, SVG, GeoJSON, an ASCII STL — are left to the content sniffer, so the
 * text ones stay editable.
 */
export const VIEWER_BINARY_EXTENSIONS = new Set(
	[...FILE_VIEWER_CATEGORY_BY_EXTENSION]
		.filter(([extension, category]) =>
			(!EDITOR_OWNED_CATEGORIES.has(category) || RENDERED_CODE_EXTENSIONS.has(extension)) &&
			!TEXT_RENDERABLE_EXTENSIONS.has(extension) &&
			!SOURCE_ONLY_EXTENSIONS.has(extension)
		)
		.map(([extension]) => `.${extension}`)
		.concat(Object.keys(FILE_VIEWER_EXTENSION_ALIASES).map((extension) => `.${extension}`))
);

/**
 * Binary extensions File Viewer has no renderer for. An unknown binary still
 * opens in its binary inspector; these just never reach the text editor.
 * Names that are text as often as not (.obj, .pdb, .dat) are left out on
 * purpose: their bytes decide.
 */
export const NON_PREVIEWABLE_BINARY_EXTENSIONS = new Set([
	'.bz', '.deb', '.rpm', '.msi', '.com', '.pak', '.res', '.dex', '.node', '.pyd',
	'.beam', '.pyc', '.pyo', '.o', '.so', '.dylib', '.a', '.lib', '.bc', '.dsym',
	'.eot', '.ttc', '.mdb', '.accdb', '.realm',
	'.orc', '.pkl', '.pickle', '.npy', '.npz', '.h5', '.hdf5',
	'.onnx', '.pt', '.pth', '.safetensors', '.gguf', '.tflite', '.mlmodel',
	'.der', '.p12', '.pfx', '.jks', '.keystore',
	'.fig', '.dmg', '.img', '.vhd', '.vmdk', '.qcow2', '.swf', '.swc', '.mo', '.icns', '.lnk',
	'.crx', '.lz4',
]);

/** All known binary extensions. */
export const ALL_BINARY_EXTENSIONS = new Set([
	...NATIVE_IMAGE_EXTENSIONS,
	...NATIVE_AUDIO_EXTENSIONS,
	...NATIVE_VIDEO_EXTENSIONS,
	...NATIVE_ARCHIVE_EXTENSIONS,
	...NATIVE_FONT_EXTENSIONS,
	...DATABASE_EXTENSIONS,
	...VIEWER_BINARY_EXTENSIONS,
	...NON_PREVIEWABLE_BINARY_EXTENSIONS,
]);
