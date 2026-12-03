/**
 * The preview pack: File Viewer's rarely needed renderers, kept out of the
 * Clopen package and installed on demand.
 *
 * One `vite build` produces every renderer. scripts/split-preview-pack.ts
 * then moves the chunks and runtime assets only these packages reach into a
 * second npm package, published with each Clopen release at the same
 * version. Clopen installs it into its stack directory the first time a
 * file needs it, and serves those files at the URLs the build gave them —
 * so the bundle loads them like any of its own chunks.
 *
 * What stays in Clopen: PDF, Word, Excel, PowerPoint, HEIC/TIFF images,
 * diagrams and the binary inspector. Images, media, archives, CSV, fonts,
 * SQLite on the server and diffs are drawn by Clopen itself.
 */

export const PREVIEW_PACK_PACKAGE = '@myrialabs/clopen-preview-pack';

/**
 * Packages whose code and assets ship in the pack. An entry with a path
 * below the package (`…/dist/bpmn`) takes only the modules under it.
 */
export const PREVIEW_PACK_PACKAGES = [
	'@file-viewer/renderer-3d',
	'@file-viewer/geometry-engine',
	'@file-viewer/renderer-archive',
	'@file-viewer/renderer-cad',
	'@file-viewer/renderer-chm',
	'@file-viewer/renderer-data',
	'@file-viewer/renderer-design',
	'@file-viewer/renderer-dicom',
	'@file-viewer/renderer-eda',
	'@file-viewer/eda-layout',
	'@file-viewer/eda-orcad',
	'@file-viewer/renderer-email',
	'@file-viewer/renderer-epub',
	'@file-viewer/renderer-geo',
	'@file-viewer/renderer-hangul',
	'@file-viewer/renderer-iwork',
	'@file-viewer/renderer-media',
	'@file-viewer/renderer-mindmap',
	'@file-viewer/renderer-ofd',
	'@file-viewer/renderer-signature',
	'@file-viewer/renderer-text',
	'@file-viewer/renderer-typst',
	'@file-viewer/renderer-wordperfect',
	'@file-viewer/capability-drawio-official',
	'@file-viewer/capability-midi',
	'@file-viewer/capability-rtf',
	'@file-viewer/capability-streaming-media',
	'@file-viewer/capability-text-tools',
	// BPMN: the drawing renderer's opt-in entry and the bpmn.io viewer behind it.
	'@file-viewer/renderer-drawing/dist/bpmn',
	'bpmn-js',
	'diagram-js',
	'bpmn-moddle',
	'moddle',
	'moddle-xml'
] as const;

/**
 * Runtime files outside File Viewer's own asset manifest that ship in the
 * pack: the official diagrams.net viewer, which draws draw.io files exactly
 * as diagrams.net does once the pack is installed (scripts/vite-file-viewer-assets.ts).
 */
export const PREVIEW_PACK_VENDOR_DIRECTORIES = ['vendor/file-viewer/vendor/drawio'] as const;

/**
 * Extensions whose renderer ships in the pack. Clopen's own viewers come
 * first (an MP4, a ZIP, a font), so only what they don't cover reaches it.
 * RTF is drawn by the bundled Word renderer through the pack's RTF parser,
 * draw.io by the official diagrams.net viewer the pack carries and BPMN by
 * the drawing package's opt-in entry.
 * `preview-pack.test.ts` keeps this equal to the renderer definitions.
 */
export const PREVIEW_PACK_EXTENSIONS: ReadonlySet<string> = new Set([
	// Office & documents
	'pages', 'numbers', 'key', 'wpd', 'wp', 'wp5', 'wp6', 'hwp', 'hwpx', 'ofd', 'typ', 'typst', 'rtf',
	// Archives
	'zip', 'zipx', '7z', 'rar', 'tar', 'gz', 'gzip', 'tgz', 'bz2', 'bzip2', 'tbz', 'tbz2', 'xz', 'txz', 'lzma',
	'zst', 'tzst', 'cab', 'ar', 'cpio', 'iso', 'xar', 'lha', 'lzh', 'jar', 'war', 'ear', 'apk', 'cbz', 'cbr',
	// E-books, mail
	'chm', 'epub', 'fb2', 'umd', 'eml', 'msg', 'mbox',
	// Engineering, 3D, maps
	'olb', 'dra', 'gds', 'oas', 'oasis', 'dxf', 'dwg', 'dwf', 'dwfx', 'xps',
	'glb', 'gltf', 'obj', 'stl', 'ply', 'fbx', 'dae', '3ds', '3mf', 'amf', 'usd', 'usda', 'usdc', 'usdz', 'kmz',
	'step', 'stp', 'iges', 'igs', 'ifc', '3dm', 'brep', 'pcd', 'wrl', 'vrml', 'xyz', 'vtk', 'vtp',
	'geojson', 'kml', 'gpx', 'shp', 'xmind', 'bpmn', 'drawio', 'dio',
	// Medical, signatures
	'dcm', 'dicom',
	'p7m', 'p7s', 'p7c', 'p7b', 'pkcs7', 'cms', 'cmsc', 'tsd', 'tst', 'tsq', 'tsr', 'asics', 'scs', 'asice', 'sce',
	'ers', 'asc', 'sig', 'pgp', 'gpg', 'jws',
	// Text the viewer renders, media it plays
	'md', 'markdown', 'txt', 'lrc', 'json', 'js', 'mjs', 'cjs', 'css', 'java', 'py', 'html', 'htm', 'jsx', 'ts', 'tsx',
	'xml', 'log', 'vue', 'yaml', 'yml', 'ini', 'sh', 'bash', 'sql', 'go', 'rs', 'php', 'c', 'cpp', 'cc', 'h', 'hpp',
	'cs', 'diff', 'patch', 'bundle', 'bdl', 'jsonc', 'json5', 'ipynb', 'toml', 'proto', 'hcl', 'tex', 'gv', 'http',
	'react', 'rb', 'swift', 'kt',
	'mp4', 'webm', 'm3u8', 'mp3', 'mpeg', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba', 'midi', 'mid',
	// Design files, fonts and data
	'psb', 'pdd', 'psdt', 'ait', 'idml', 'icml', 'idms', 'inx', 'fla', 'xfl', 'xd', 'indd', 'indt', 'ps', 'ase', 'aco',
	'abr', 'csh', 'pat', 'grd', 'asl', 'ttf', 'otf', 'woff', 'woff2', 'psd', 'ai', 'eps', 'sqlite', 'wasm', 'parquet',
	'avro', 'webarchive'
]);

/** URL prefixes the pack's files live under, inside dist/ and inside the installed pack. */
export const PREVIEW_PACK_PATH_PREFIXES = ['assets/', 'vendor/file-viewer/'] as const;
