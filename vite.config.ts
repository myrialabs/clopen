import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'path';
import { precompress } from './scripts/vite-precompress';
import { fileViewerAssets } from './scripts/vite-file-viewer-assets';
import { previewPackGraph } from './scripts/vite-preview-pack';
import { DEFAULT_DEV_PORT, DEV_BACKEND_OFFSET } from './shared/constants/ports';

// scripts/dev.ts settles CLOPEN_PORT on a port free with the one behind it.
const frontendPort = process.env.CLOPEN_PORT ? parseInt(process.env.CLOPEN_PORT) : DEFAULT_DEV_PORT;
const backendPort = frontendPort + DEV_BACKEND_OFFSET;

export default defineConfig({
	plugins: [tailwindcss(), svelte(), ...fileViewerAssets(), previewPackGraph(), precompress()],
	publicDir: 'static',
	server: {
		port: frontendPort,
		// Moving would leave the backend's idea of the page's port behind.
		strictPort: true,
		allowedHosts: true,
		proxy: {
			'/api': {
				target: `http://127.0.0.1:${backendPort}`,
				changeOrigin: true,
			},
			'/ws': {
				target: `ws://127.0.0.1:${backendPort}`,
				ws: true,
			},
		},
	},
	// Renderers such as File Viewer's signature inspector start module workers
	// that code-split; the default IIFE worker format can't.
	worker: { format: 'es' },
	build: {
		outDir: 'dist',
		// Read by scripts/split-preview-pack.ts to tell the preview pack's files apart.
		manifest: true,
		emptyOutDir: true,
		chunkSizeWarningLimit: 2500,
		rollupOptions: {
			input: {
				main: resolve(__dirname, 'index.html')
			},
			onwarn(warning, defaultHandler) {
				// Suppress mixed dynamic/static import warnings — intentional for circular dep avoidance
				if (warning.message?.includes('dynamic import will not move module')) return;
				// Suppress @__PURE__ annotation warnings from Svelte compiled output
				if (warning.message?.includes('contains an annotation that Rollup cannot interpret')) return;
				defaultHandler(warning);
			}
		}
	},
	resolve: {
		alias: {
			$backend: resolve(__dirname, './backend'),
			$frontend: resolve(__dirname, './frontend'),
			$shared: resolve(__dirname, './shared')
		}
	},
	optimizeDeps: {
		// The Wasm engine locates its .wasm binary relative to `import.meta.url`.
		// Pre-bundling rewrites that URL to the `.vite/deps` cache dir, where the
		// binary doesn't exist — the request 404s to Vite's SPA fallback (index.html)
		// instead of the wasm file. Excluding it keeps `import.meta.url` pointing at
		// its real location in node_modules.
		exclude: ['@myrialabs/zipkit']
	}
});
