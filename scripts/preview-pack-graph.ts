/**
 * Which build outputs belong to the preview pack (shared/constants/preview-pack.ts).
 *
 * The bundle keeps everything reachable from its entry without crossing
 * into a pack renderer: static imports always (they load together), dynamic
 * imports unless the module they load belongs to the pack. Assets — workers,
 * WebAssembly, the files a worker loads in turn — go with whoever names
 * them: an asset any kept file references stays, one only pack files
 * reference moves. What nothing references stays, so an unknown file is
 * never taken away from the bundle.
 */

export interface GraphChunk {
	fileName: string;
	imports: string[];
	dynamicImports: string[];
	/** The module a dynamic chunk was split off for. */
	facadeModuleId: string | null;
	/** Every module bundled into the chunk. */
	moduleIds: string[];
	/** Code, for finding the asset files it names. */
	code: string;
}

export interface GraphAsset {
	fileName: string;
	/** Text of a JavaScript asset (a worker); null for binaries. */
	code: string | null;
}

export interface BundleGraph {
	entries: string[];
	chunks: GraphChunk[];
	assets: GraphAsset[];
	/** Modules that dynamically import `moduleId`. */
	dynamicImportersOf(moduleId: string): readonly string[];
}

/**
 * Whether a module id lives in one of the pack's packages. A package name
 * takes the whole package; a path below one (`pkg/dist/bpmn`) takes only the
 * modules whose path starts with it.
 */
export function packModuleMatcher(packages: readonly string[]): (moduleId: string) => boolean {
	const markers = packages.map((name) => {
		const segments = name.split('/');
		const isPath = segments.length > (name.startsWith('@') ? 2 : 1);
		return isPath ? `/node_modules/${name}` : `/node_modules/${name}/`;
	});
	return (moduleId) => {
		const normalized = moduleId.replace(/\\/g, '/');
		return markers.some((marker) => normalized.includes(marker));
	};
}

const FILE_NAME_PATTERN = /[\w@.+~-]+\.(?:m?js|wasm|css|json|data|bin|woff2?|ttf|otf|bcmap|pfb|icc)\b/g;

/** Base names of the files a piece of code mentions. */
function mentionedNames(code: string): Set<string> {
	return new Set(code.match(FILE_NAME_PATTERN) ?? []);
}

function baseName(fileName: string): string {
	return fileName.slice(fileName.lastIndexOf('/') + 1);
}

export function packOutputFiles(graph: BundleGraph, isPackModule: (moduleId: string) => boolean): string[] {
	const chunks = new Map(graph.chunks.map((chunk) => [chunk.fileName, chunk]));
	const assetsByName = new Map<string, GraphAsset[]>();
	for (const asset of graph.assets) {
		const name = baseName(asset.fileName);
		assetsByName.set(name, [...(assetsByName.get(name) ?? []), asset]);
	}

	/** A dynamic import that only pack code makes, or that loads pack code. */
	const crossesIntoPack = (target: GraphChunk): boolean => {
		const facade = target.facadeModuleId;
		if (!facade) {
			// Rollup merges an entry other chunks share into one chunk with no
			// facade; it is the pack's when every real module in it is.
			const real = target.moduleIds.filter((id) => !id.startsWith('\0'));
			return real.length > 0 && real.every(isPackModule);
		}
		if (isPackModule(facade)) return true;
		const importers = graph.dynamicImportersOf(facade);
		return importers.length > 0 && importers.every(isPackModule);
	};

	const kept = new Set<string>();
	const queue: string[] = [];
	const keep = (fileName: string) => {
		if (kept.has(fileName)) return;
		kept.add(fileName);
		queue.push(fileName);
	};
	graph.entries.forEach(keep);

	while (queue.length > 0) {
		const fileName = queue.shift()!;
		const chunk = chunks.get(fileName);
		const code = chunk?.code ?? graph.assets.find((asset) => asset.fileName === fileName)?.code ?? null;
		if (chunk) {
			chunk.imports.forEach(keep);
			for (const target of chunk.dynamicImports) {
				const dynamicChunk = chunks.get(target);
				if (dynamicChunk && !crossesIntoPack(dynamicChunk)) keep(target);
			}
		}
		if (code) {
			for (const name of mentionedNames(code)) {
				for (const asset of assetsByName.get(name) ?? []) keep(asset.fileName);
			}
		}
	}

	// Assets no code names at all — index.html's own, copied files — stay.
	const named = new Set<string>();
	for (const source of [...graph.chunks.map((chunk) => chunk.code), ...graph.assets.map((asset) => asset.code)]) {
		if (source) for (const name of mentionedNames(source)) named.add(name);
	}

	const pack: string[] = [];
	for (const chunk of graph.chunks) {
		if (!kept.has(chunk.fileName)) pack.push(chunk.fileName);
	}
	for (const asset of graph.assets) {
		if (!kept.has(asset.fileName) && named.has(baseName(asset.fileName))) pack.push(asset.fileName);
	}
	return pack.sort();
}
