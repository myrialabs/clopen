/**
 * Vite build plugin: record which outputs belong to the preview pack.
 *
 * Writes `dist/.vite/preview-pack.json` — the chunks and assets only the
 * pack's renderers reach (scripts/preview-pack-graph.ts). Nothing moves here:
 * scripts/split-preview-pack.ts does that after the build, once the
 * compressed copies exist too.
 */

import type { Plugin } from 'vite';
import { PREVIEW_PACK_PACKAGES } from '../shared/constants/preview-pack';
import { packModuleMatcher, packOutputFiles, type GraphAsset, type GraphChunk } from './preview-pack-graph';

export const PREVIEW_PACK_GRAPH_FILE = '.vite/preview-pack.json';

const TEXT_ASSET = /\.(?:m?js|css|json)$/;

export function previewPackGraph(): Plugin {
	return {
		name: 'clopen-preview-pack-graph',
		apply: 'build',
		generateBundle(_options, bundle) {
			const chunks: GraphChunk[] = [];
			const assets: GraphAsset[] = [];
			const entries: string[] = [];
			for (const output of Object.values(bundle)) {
				if (output.type === 'chunk') {
					if (output.isEntry) entries.push(output.fileName);
					chunks.push({
						fileName: output.fileName,
						imports: output.imports,
						dynamicImports: output.dynamicImports,
						facadeModuleId: output.facadeModuleId,
						moduleIds: output.moduleIds,
						code: output.code
					});
				} else {
					const code = TEXT_ASSET.test(output.fileName)
						? typeof output.source === 'string'
							? output.source
							: new TextDecoder().decode(output.source)
						: null;
					assets.push({ fileName: output.fileName, code });
				}
			}
			const files = packOutputFiles(
				{
					entries,
					chunks,
					assets,
					dynamicImportersOf: (moduleId) => this.getModuleInfo(moduleId)?.dynamicImporters ?? []
				},
				packModuleMatcher(PREVIEW_PACK_PACKAGES)
			);
			this.emitFile({
				type: 'asset',
				fileName: PREVIEW_PACK_GRAPH_FILE,
				source: JSON.stringify({ files }, null, '\t')
			});
		}
	};
}
