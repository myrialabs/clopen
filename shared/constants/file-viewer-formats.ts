/**
 * The formats File Viewer (frontend/utils/file-viewer.ts) can draw, by the
 * category its renderer definitions put them in. Kept as data so deciding
 * how a file opens never loads the library; `file-viewer-formats.test.ts`
 * holds it equal to the installed definitions, so an upgrade that adds or
 * drops a format fails the suite instead of drifting silently.
 */

export const FILE_VIEWER_FORMATS = {
	office: ['docx', 'docm', 'dotx', 'dotm', 'doc', 'dot', 'ppt', 'pot', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'rtf', 'odt', 'odp', 'xlsx', 'xltx', 'xlsm', 'xlsb', 'xls', 'xlt', 'xla', 'xlam', 'xltm', 'csv', 'tsv', 'ods', 'fods', 'pages', 'numbers', 'key', 'wpd', 'wp', 'wp5', 'wp6', 'dbf', 'hwp', 'hwpx'],
	document: ['pdf', 'ofd', 'typ', 'typst'],
	archive: ['zip', 'zipx', '7z', 'rar', 'tar', 'gz', 'gzip', 'tgz', 'bz2', 'bzip2', 'tbz', 'tbz2', 'xz', 'txz', 'lzma', 'zst', 'tzst', 'cab', 'ar', 'cpio', 'iso', 'xar', 'lha', 'lzh', 'jar', 'war', 'ear', 'apk', 'cbz', 'cbr'],
	ebook: ['chm', 'epub', 'fb2', 'umd'],
	email: ['eml', 'msg', 'mbox'],
	eda: ['olb', 'dra', 'gds', 'oas', 'oasis'],
	cad: ['dxf', 'dwg', 'dwf', 'dwfx', 'xps'],
	model: ['glb', 'gltf', 'obj', 'stl', 'ply', 'fbx', 'dae', '3ds', '3mf', 'amf', 'usd', 'usda', 'usdc', 'usdz', 'kmz', 'step', 'stp', 'iges', 'igs', 'ifc', '3dm', 'brep', 'pcd', 'wrl', 'vrml', 'xyz', 'vtk', 'vtp'],
	geo: ['geojson', 'kml', 'gpx', 'shp'],
	drawing: ['excalidraw', 'drawio', 'dio', 'mermaid', 'mmd', 'plantuml', 'puml', 'bpmn'],
	mindmap: ['xmind'],
	image: ['gif', 'jpg', 'jpeg', 'bmp', 'tiff', 'tif', 'png', 'svg', 'webp', 'avif', 'ico', 'heic', 'heif', 'jxl'],
	'medical-image': ['dcm', 'dicom'],
	'cryptographic-container': ['p7m', 'p7s', 'p7c', 'p7b', 'pkcs7', 'cms', 'cmsc', 'tsd', 'tst', 'tsq', 'tsr', 'asics', 'scs', 'asice', 'sce', 'ers', 'asc', 'sig', 'pgp', 'gpg', 'jws'],
	markdown: ['md', 'markdown'],
	code: ['txt', 'lrc', 'json', 'js', 'mjs', 'cjs', 'css', 'java', 'py', 'html', 'htm', 'jsx', 'ts', 'tsx', 'xml', 'log', 'vue', 'yaml', 'yml', 'ini', 'sh', 'bash', 'sql', 'go', 'rs', 'php', 'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'diff', 'patch', 'bundle', 'bdl', 'jsonc', 'json5', 'ipynb', 'toml', 'proto', 'hcl', 'tex', 'gv', 'http', 'react', 'rb', 'swift', 'kt'],
	media: ['mp4', 'webm', 'm3u8', 'mp3', 'mpeg', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba', 'midi', 'mid'],
	asset: ['psb', 'pdd', 'psdt', 'ait', 'idml', 'icml', 'idms', 'inx', 'fla', 'xfl', 'xd', 'indd', 'indt', 'ps', 'ase', 'aco', 'abr', 'csh', 'pat', 'grd', 'asl', 'ttf', 'otf', 'woff', 'woff2', 'psd', 'ai', 'eps', 'sqlite', 'wasm', 'parquet', 'avro', 'webarchive', 'bin', 'hex', 'elf', 'exe', 'dll', 'class', 'macho']
} as const;

export type FileViewerCategory = keyof typeof FILE_VIEWER_FORMATS;

/** Category by extension, without the leading dot. */
export const FILE_VIEWER_CATEGORY_BY_EXTENSION: ReadonlyMap<string, FileViewerCategory> = new Map(
	(Object.entries(FILE_VIEWER_FORMATS) as [FileViewerCategory, readonly string[]][]).flatMap(
		([category, extensions]) => extensions.map((extension) => [extension, category] as const)
	)
);

/**
 * Categories whose files are source text Clopen already shows best itself:
 * code in the editor, Markdown in its own preview (relative file links,
 * scroll kept in step with the source). File Viewer only highlights them.
 */
export const EDITOR_OWNED_CATEGORIES: ReadonlySet<FileViewerCategory> = new Set(['code', 'markdown']);

/**
 * Code-category formats File Viewer does more with than highlight: a diff
 * drawn as one, lyrics timed, a git bundle opened.
 */
export const RENDERED_CODE_EXTENSIONS: ReadonlySet<string> = new Set(['diff', 'patch', 'lrc', 'bundle', 'bdl']);

/**
 * Formats File Viewer lists but Clopen only shows as source: the drawing
 * needs a PlantUML server, so a "preview" would repeat the code beside a
 * note about configuring one.
 */
export const SOURCE_ONLY_EXTENSIONS: ReadonlySet<string> = new Set(['plantuml', 'puml']);

/**
 * Formats that can be human-readable text — written by hand or by a tool,
 * but text either way. When one turns out to be text it stays editable and
 * gets a Preview / Code switch; saved in a binary flavour (an STL, a PLY,
 * a signed message) it opens read-only in the viewer.
 */
export const TEXT_RENDERABLE_EXTENSIONS: ReadonlySet<string> = new Set([
	// Office
	'csv', 'tsv', 'rtf', 'fods',
	// Documents & e-books
	'typ', 'typst', 'fb2',
	// Mail
	'eml', 'mbox',
	// CAD, 3D, maps
	'dxf', 'gltf', 'obj', 'stl', 'ply', 'dae', 'amf', 'usda', 'step', 'stp', 'iges', 'igs', 'ifc', 'pcd', 'wrl', 'vrml', 'xyz', 'vtk', 'vtp',
	'geojson', 'kml', 'gpx',
	// Diagrams (not PlantUML: drawing it takes a PlantUML server, so its
	// "preview" would only repeat the source)
	'excalidraw', 'drawio', 'dio', 'mermaid', 'mmd', 'bpmn',
	// Images
	'svg',
	// Signatures, design exchange, PostScript
	'asc', 'sig', 'jws', 'hex', 'icml', 'idms', 'inx', 'ps', 'eps',
	// Code the viewer renders
	'diff', 'patch', 'lrc'
]);

/**
 * Markup people write rather than read: these open on their source, the rest
 * of the text formats open on their rendered view.
 */
export const OPENS_ON_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
	'md', 'markdown', 'mdx', 'html', 'htm', 'xhtml', 'typ', 'typst', 'mermaid', 'mmd', 'ps', 'eps', 'hex'
]);

/**
 * Extensions to give a file whose name says nothing, from the MIME type its
 * bytes were sniffed as — File Viewer picks its renderer by extension.
 */
export const FILE_VIEWER_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
	'application/pdf': 'pdf',
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/gif': 'gif',
	'image/webp': 'webp',
	'image/avif': 'avif',
	'image/bmp': 'bmp',
	'image/tiff': 'tiff',
	'image/heic': 'heic',
	'image/heif': 'heif',
	'image/jxl': 'jxl',
	'image/x-icon': 'ico',
	'image/vnd.adobe.photoshop': 'psd',
	'application/dicom': 'dcm',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
	'application/vnd.oasis.opendocument.text': 'odt',
	'application/vnd.oasis.opendocument.spreadsheet': 'ods',
	'application/vnd.oasis.opendocument.presentation': 'odp',
	'application/x-cfb': 'doc',
	'application/rtf': 'rtf',
	'application/epub+zip': 'epub',
	'application/zip': 'zip',
	'application/java-archive': 'jar',
	'application/vnd.android.package-archive': 'apk',
	'application/x-tar': 'tar',
	'application/gzip': 'gz',
	'application/x-bzip2': 'bz2',
	'application/x-xz': 'xz',
	'application/zstd': 'zst',
	'application/x-7z-compressed': '7z',
	'application/x-rar-compressed': 'rar',
	'application/vnd.rar': 'rar',
	'application/vnd.ms-cab-compressed': 'cab',
	'application/x-iso9660-image': 'iso',
	'application/x-unix-archive': 'ar',
	'application/x-cpio': 'cpio',
	'application/x-xar': 'xar',
	'application/x-lzh-compressed': 'lzh',
	'font/ttf': 'ttf',
	'font/otf': 'otf',
	'font/woff': 'woff',
	'font/woff2': 'woff2',
	'application/x-sqlite3': 'sqlite',
	'application/wasm': 'wasm',
	'application/vnd.apache.parquet': 'parquet',
	'application/x-elf': 'elf',
	'application/x-msdownload': 'exe',
	'application/x-mach-binary': 'macho',
	'application/java-vm': 'class',
	'audio/mpeg': 'mp3',
	'audio/wav': 'wav',
	'audio/ogg': 'ogg',
	'audio/flac': 'flac',
	'audio/aac': 'aac',
	'audio/x-m4a': 'm4a',
	'audio/midi': 'mid',
	'video/mp4': 'mp4',
	'video/webm': 'webm',
	'model/gltf-binary': 'glb',
	'model/stl': 'stl',
	'application/vnd.ms-outlook': 'msg',
	'application/x-shapefile': 'shp',
	'application/postscript': 'ps',
	'application/x-indesign': 'indd',
	'application/vnd.ms-htmlhelp': 'chm',
	'application/x-xmind': 'xmind'
};

/**
 * Formats File Viewer handles under another name: app bundles, packages and
 * extensions that are ZIP archives inside, and SQLite's other extensions.
 */
export const FILE_VIEWER_EXTENSION_ALIASES: Readonly<Record<string, string>> = {
	aab: 'zip',
	aar: 'zip',
	apks: 'zip',
	xapk: 'zip',
	ipa: 'zip',
	xpi: 'zip',
	vsix: 'zip',
	nupkg: 'zip',
	whl: 'zip',
	egg: 'zip',
	appx: 'zip',
	msix: 'zip',
	sketch: 'zip',
	sqlite3: 'sqlite',
	db3: 'sqlite',
	db: 'sqlite'
};
