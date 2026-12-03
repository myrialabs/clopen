/**
 * Shared file type detection utilities: which viewer a file opens in.
 *
 * Clopen previews images, audio, video, archives, fonts and SQLite itself;
 * File Viewer (frontend/utils/file-viewer.ts) draws the rest — PDF, Office,
 * diagrams and the binary inspector from the bundle, everything else from
 * the preview pack (shared/constants/preview-pack.ts). Text a person reads
 * and writes stays in the code editor, with a rendered view alongside when
 * the format has one.
 */

import {
	NON_PREVIEWABLE_BINARY_EXTENSIONS,
	NATIVE_IMAGE_EXTENSIONS,
	NATIVE_AUDIO_EXTENSIONS,
	NATIVE_VIDEO_EXTENSIONS,
	NATIVE_ARCHIVE_EXTENSIONS,
	NATIVE_FONT_EXTENSIONS,
	DATABASE_EXTENSIONS,
	VIEWER_BINARY_EXTENSIONS
} from '$shared/constants/binary-extensions';
import {
	EDITOR_OWNED_CATEGORIES,
	FILE_VIEWER_CATEGORY_BY_EXTENSION,
	FILE_VIEWER_EXTENSION_ALIASES,
	FILE_VIEWER_EXTENSION_BY_MIME,
	OPENS_ON_SOURCE_EXTENSIONS,
	RENDERED_CODE_EXTENSIONS,
	SOURCE_ONLY_EXTENSIONS,
	TEXT_RENDERABLE_EXTENSIONS,
	type FileViewerCategory
} from '$shared/constants/file-viewer-formats';
import { PREVIEW_PACK_EXTENSIONS } from '$shared/constants/preview-pack';

/** Lower-cased extension with its dot, or '' for a name without one. */
function getExtension(fileName: string): string {
	const base = fileName.slice(Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1);
	const dot = base.lastIndexOf('.');
	return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** The File Viewer category an extension (without its dot) is drawn as, aliases included. */
function viewerCategoryOf(extension: string): FileViewerCategory | undefined {
	return FILE_VIEWER_CATEGORY_BY_EXTENSION.get(FILE_VIEWER_EXTENSION_ALIASES[extension] ?? extension);
}

/** Whether File Viewer draws this extension rather than only highlighting it. */
function isViewerExtension(extension: string): boolean {
	const category = viewerCategoryOf(extension);
	if (!category || SOURCE_ONLY_EXTENSIONS.has(extension)) return false;
	return !EDITOR_OWNED_CATEGORIES.has(category) || RENDERED_CODE_EXTENSIONS.has(extension);
}

/** An image, by name or MIME type — the Lightbox swipes between these. */
export function isImageFile(fileName: string, mediaType?: string | null): boolean {
	const extension = getExtension(fileName);
	if (NATIVE_IMAGE_EXTENSIONS.has(extension)) return true;
	if (viewerCategoryOf(extension.slice(1)) === 'image') return true;
	return !extension && !!mediaType?.startsWith('image/');
}

// Raster formats the image editor can both read and write back via sharp.
// Limited to formats browsers can decode in an <img> (the editor loads the
// source client-side). SVG (vector), ICO and BMP are excluded — sharp cannot
// encode them — and TIFF/HEIC are excluded because browsers can't decode them.
const EDITABLE_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'];

/** Returns true if the file is a raster image the editor can edit and save. */
export function isEditableImageFile(fileName: string): boolean {
	return EDITABLE_IMAGE_EXTENSIONS.includes(getExtension(fileName));
}

export function isSvgFile(fileName: string): boolean {
	return getExtension(fileName) === '.svg';
}

/** Binary by name with nothing to show — it still gets the binary inspector. */
export function isBinaryFile(fileName: string): boolean {
	return NON_PREVIEWABLE_BINARY_EXTENSIONS.has(getExtension(fileName));
}

/**
 * Bytes by name that open in a preview. Formats that may be text (CSV, SVG,
 * an ASCII STL) are not counted — their content decides.
 */
export function isPreviewableFile(fileName: string): boolean {
	const extension = getExtension(fileName);
	return (
		VIEWER_BINARY_EXTENSIONS.has(extension) ||
		NATIVE_IMAGE_EXTENSIONS.has(extension) ||
		NATIVE_AUDIO_EXTENSIONS.has(extension) ||
		NATIVE_VIDEO_EXTENSIONS.has(extension) ||
		NATIVE_ARCHIVE_EXTENSIONS.has(extension) ||
		NATIVE_FONT_EXTENSIONS.has(extension) ||
		DATABASE_EXTENSIONS.has(extension)
	);
}

/** Detects the backend's binary placeholder content pattern. */
export function isBinaryContent(content: string): boolean {
	return /^\[Binary file - \d+ bytes\]$/.test(content);
}

/**
 * MIME types by extension, for files whose type the browser leaves empty —
 * common on Android, and for anything the OS has no registered handler for.
 */
const MIME_BY_EXTENSION: Record<string, string> = {
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg', '.gif': 'image/gif',
	'.webp': 'image/webp', '.avif': 'image/avif', '.apng': 'image/apng', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
	'.svg': 'image/svg+xml', '.heic': 'image/heic', '.heif': 'image/heif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
	'.pdf': 'application/pdf',
	'.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
	'.flac': 'audio/flac', '.aac': 'audio/aac', '.m4a': 'audio/mp4', '.weba': 'audio/webm', '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
	'.wma': 'audio/x-ms-wma',
	'.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.mov': 'video/quicktime',
	'.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv',
	'.mpeg': 'video/mpeg', '.mpg': 'video/mpeg', '.3gp': 'video/3gpp', '.3g2': 'video/3gpp2', '.m2ts': 'video/mp2t',
	'.txt': 'text/plain', '.log': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.csv': 'text/csv',
	'.tsv': 'text/tab-separated-values', '.json': 'application/json', '.xml': 'application/xml', '.yaml': 'application/yaml',
	'.yml': 'application/yaml', '.toml': 'application/toml', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
	'.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/typescript', '.sql': 'application/sql',
	'.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.7z': 'application/x-7z-compressed',
	'.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	'.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	'.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
	'.odp': 'application/vnd.oasis.opendocument.presentation', '.epub': 'application/epub+zip',
	'.apk': 'application/vnd.android.package-archive', '.jar': 'application/java-archive', '.rar': 'application/vnd.rar',
	'.bz2': 'application/x-bzip2', '.xz': 'application/x-xz', '.zst': 'application/zstd',
	'.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
	'.sqlite': 'application/x-sqlite3', '.sqlite3': 'application/x-sqlite3', '.db': 'application/x-sqlite3',
	'.ipynb': 'application/x-ipynb+json', '.wasm': 'application/wasm'
};

/** The MIME type a file name implies, or '' when the extension is unknown. */
export function mimeTypeFromName(fileName: string): string {
	return MIME_BY_EXTENSION[getExtension(fileName)] ?? '';
}

/** A file's MIME type, from the file name when the browser left it empty. */
export function effectiveMimeType(fileName: string, mediaType: string | null | undefined): string {
	if (mediaType && mediaType !== 'application/octet-stream') return mediaType;
	return mimeTypeFromName(fileName) || mediaType || 'application/octet-stream';
}

/**
 * How a file's bytes are shown: by one of Clopen's own viewers, or by File
 * Viewer.
 */
export type PreviewKind = 'image' | 'audio' | 'video' | 'archive' | 'font' | 'database' | 'viewer';

const ARCHIVE_MIME_TYPES = new Set([
	'application/zip', 'application/java-archive', 'application/vnd.android.package-archive', 'application/x-tar',
	'application/gzip', 'application/x-bzip2', 'application/x-xz', 'application/zstd', 'application/x-7z-compressed'
]);

/** Image MIME types the browser decodes; anything else goes to File Viewer's decoders. */
const NATIVE_IMAGE_MIME_TYPES = new Set([
	'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/apng', 'image/bmp', 'image/x-icon',
	'image/vnd.microsoft.icon'
]);

/**
 * The viewer for a file's bytes. Anything nobody recognises still opens —
 * in File Viewer's binary inspector — so this always has an answer.
 */
export function previewKind(fileName: string, mediaType?: string | null): PreviewKind {
	const extension = getExtension(fileName);
	if (NATIVE_IMAGE_EXTENSIONS.has(extension)) return 'image';
	if (NATIVE_AUDIO_EXTENSIONS.has(extension)) return 'audio';
	if (NATIVE_VIDEO_EXTENSIONS.has(extension)) return 'video';
	if (NATIVE_ARCHIVE_EXTENSIONS.has(extension)) return 'archive';
	if (NATIVE_FONT_EXTENSIONS.has(extension)) return 'font';
	if (DATABASE_EXTENSIONS.has(extension)) return 'database';
	if (isViewerExtension(extension.slice(1))) return 'viewer';
	const type = mediaType ?? '';
	if (NATIVE_IMAGE_MIME_TYPES.has(type)) return 'image';
	if (type.startsWith('audio/') && type !== 'audio/midi') return 'audio';
	if (type.startsWith('video/')) return 'video';
	if (ARCHIVE_MIME_TYPES.has(type)) return 'archive';
	if (type.startsWith('font/')) return 'font';
	if (type === 'application/x-sqlite3') return 'database';
	return 'viewer';
}

/**
 * The name File Viewer should see for a file: it picks its renderer by
 * extension, so an alias, a sniffed MIME type, or — for bytes nobody
 * recognises — the binary inspector's `.bin` stands in.
 */
export function viewerFileName(fileName: string, mediaType?: string | null): string {
	const extension = getExtension(fileName).slice(1);
	if (isViewerExtension(extension)) {
		const alias = FILE_VIEWER_EXTENSION_ALIASES[extension];
		return alias ? `${fileName}.${alias}` : fileName;
	}
	const sniffed = mediaType ? FILE_VIEWER_EXTENSION_BY_MIME[mediaType] : undefined;
	return `${fileName}.${sniffed ?? 'bin'}`;
}

/** The File Viewer category a viewer file name lands in. */
export function viewerCategory(viewerName: string): FileViewerCategory | undefined {
	return viewerCategoryOf(getExtension(viewerName).slice(1));
}

/** Whether File Viewer needs the preview pack to draw this viewer file name. */
export function needsPreviewPack(viewerName: string): boolean {
	return PREVIEW_PACK_EXTENSIONS.has(getExtension(viewerName).slice(1));
}

/** Past this size a preview that reads the whole file in the browser is skipped for a download. */
export const PREVIEW_SIZE_LIMIT_BYTES = 100 * 1024 * 1024;

/**
 * Whether a preview of this size is worth reading into the browser. The
 * browser's media elements and Clopen's SQLite view (read on the server)
 * cope with anything; the other viewers read the whole file into memory.
 */
export function canPreviewSize(fileName: string, size: number, mediaType?: string | null): boolean {
	if (size <= PREVIEW_SIZE_LIMIT_BYTES) return true;
	const kind = previewKind(fileName, mediaType);
	return kind === 'audio' || kind === 'video' || kind === 'database';
}

/**
 * The rendered side of a human-readable text file, switched with Preview /
 * Code. Clopen draws Markdown, HTML, notebooks, CSV, diffs and SVG itself;
 * File Viewer the rest — diagrams, GeoJSON, an ASCII STL, Typst, mail.
 */
export type TextPreviewKind = 'markdown' | 'html' | 'notebook' | 'csv' | 'patch' | 'svg' | 'viewer';

const CLOPEN_TEXT_PREVIEWS: Record<string, TextPreviewKind> = {
	'.md': 'markdown',
	'.markdown': 'markdown',
	'.mdx': 'markdown',
	'.html': 'html',
	'.htm': 'html',
	'.xhtml': 'html',
	'.ipynb': 'notebook',
	'.csv': 'csv',
	'.tsv': 'csv',
	'.tab': 'csv',
	'.diff': 'patch',
	'.patch': 'patch',
	'.svg': 'svg'
};

/** The rendered view a text file has, or null when it only has its code. */
export function textPreviewKind(fileName: string): TextPreviewKind | null {
	const extension = getExtension(fileName);
	if (CLOPEN_TEXT_PREVIEWS[extension]) return CLOPEN_TEXT_PREVIEWS[extension];
	return TEXT_RENDERABLE_EXTENSIONS.has(extension.slice(1)) ? 'viewer' : null;
}

/** Whether a text file opens on its rendered view rather than its source. */
export function opensOnPreview(fileName: string): boolean {
	return !OPENS_ON_SOURCE_EXTENSIONS.has(getExtension(fileName).slice(1));
}
