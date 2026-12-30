<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	import { onMount } from 'svelte';
	import type { editor } from 'monaco-editor';
	import { themeStore } from '$frontend/stores/ui/theme.svelte';
	import { debug } from '$shared/utils/logger';
	import {
		initMonaco,
		getOrCreateCachedModel,
		saveModelViewState,
		getModelViewState
	} from './monaco-loader';
	import { THEMES, getThemeName, registerThemes } from './monaco-themes';
	import { detectLanguageFromFilename as detectLang } from './monaco-languages';
	import { EDITOR_CHROME, editorFontMetrics } from './editor-options';
	import { addMentionAction } from './mention-selection';
	import { setGutterWidth } from './gutter-width';
	import { isUntitledPath } from '$frontend/utils/editor-tabs';
	import MentionSelectionButton from './MentionSelectionButton.svelte';

	interface Props {
		value: string;
		language: string;
		path?: string;
		readonly?: boolean;
		disableMouseWheelZoom?: boolean;
		onChange?: (value: string) => void;
		onEditorMount?: (editor: editor.IStandaloneCodeEditor) => void;
		forceSync?: number;
		options?: editor.IStandaloneEditorConstructionOptions;
		width?: string;
		height?: string;
	}

	let {
		value = $bindable(''),
		language = 'javascript',
		path,
		readonly = false,
		disableMouseWheelZoom = false,
		onChange,
		onEditorMount,
		forceSync = 0,
		options = {},
		width = '100%',
		height = '100%',
	}: Props = $props();

	const isDark = $derived(themeStore.isDark);
	const currentTheme = $derived(getThemeName(isDark));
	let lastTheme = $state('');
	/** Sends the selection to the chat while there is one. */
	let mentionSelection = $state<(() => void) | null>(null);
	let isInitialized = $state(false);

	let container: HTMLDivElement;
	let monacoEditor: editor.IStandaloneCodeEditor;
	let monaco: typeof import('monaco-editor');
	let ownedModel: editor.ITextModel | null = null;
	// True when the model is shared via the per-path registry (do NOT dispose it
	// on unmount — its undo stack must survive for the next mount of this file).
	let modelIsCached = false;
	// Snapshot of `path` taken at mount. cleanup() must NOT read the reactive
	// `path` prop directly: during teardown the parent's `file` can already be
	// null, so `path={file.path}` throws — and a throw in teardown kills Svelte's
	// scheduler (whole UI freezes). Read this captured copy instead.
	let modelPath: string | undefined = undefined;
	// True once this mount restored a real (scroll/cursor/fold) view state, so the
	// parent knows not to fight it with its own coarser scroll restore.
	let restoredViewState = false;
	let resizeObserver: ResizeObserver | null = null;

	/** Below this width (a phone, a squeezed panel) the gutter gives up its spare digits. */
	const NARROW_WIDTH = $derived(rem(37));
	let gutterIsNarrow: boolean | null = null;

	const EDITOR_CONFIG: editor.IStandaloneEditorConstructionOptions = {
		lineNumbers: 'on',
		glyphMargin: false,
		wordWrap: 'on',
		automaticLayout: true,
		tabSize: 2,
		insertSpaces: true,
		renderWhitespace: 'boundary',
		renderControlCharacters: true,
		folding: true,
		foldingStrategy: 'indentation',
		showFoldingControls: 'always',
		matchBrackets: 'always',
		autoIndent: 'full',
		formatOnPaste: true,
		formatOnType: true,
		contextmenu: true,
		mouseWheelZoom: true,
		multiCursorModifier: 'ctrlCmd',
		accessibilitySupport: 'auto',
		stickyScroll: {
			enabled: false,
		},
		suggest: {
			showKeywords: true,
			showSnippets: true,
			showFunctions: true,
			showConstructors: true,
			showFields: true,
			showVariables: true,
			showClasses: true,
			showStructs: true,
			showInterfaces: true,
			showModules: true,
			showProperties: true,
			showEvents: true,
			showOperators: true,
			showUnits: true,
			showValues: true,
			showConstants: true,
			showEnums: true,
			showEnumMembers: true,
			showColors: true,
			showFiles: true,
			showReferences: true,
			showFolders: true,
			showTypeParameters: true,
			showIssues: true,
			showUsers: true,
			showWords: true,
		},
		// Inside prose and string literals the word list is guesswork, and on a
		// phone the widget covers the very line being typed.
		quickSuggestions: {
			other: true,
			comments: false,
			strings: false,
		},
		parameterHints: { enabled: true },
		hover: { enabled: true },
	};

	const createEditorOptions = (
		model: editor.ITextModel,
		theme: string
	): editor.IStandaloneEditorConstructionOptions => ({
		...EDITOR_CONFIG,
		...EDITOR_CHROME,
		...editorFontMetrics(),
		model,
		theme,
		readOnly: readonly,
		mouseWheelZoom: !disableMouseWheelZoom,
		...options,
	});

	$effect(() => {
		if (monacoEditor && monaco) {
			const model = monacoEditor.getModel();
			if (model) {
				monaco.editor.setModelLanguage(model, language);
			}
		}
	});

	$effect(() => {
		if (monacoEditor && monacoEditor.getValue() !== value) {
			monacoEditor.setValue(value);
		}
	});

	$effect(() => {
		void forceSync;
		if (monacoEditor) {
			monacoEditor.setValue(value);
		}
	});

	$effect(() => {
		if (monaco && monacoEditor && isInitialized && currentTheme !== lastTheme) {
			recreateEditorWithTheme();
			lastTheme = currentTheme;
		}
	});

	const recreateEditorWithTheme = () => {
		if (!monaco || !monacoEditor || !container || !container.parentNode) return;

		const existingModel = monacoEditor.getModel();
		const savedViewState = monacoEditor.saveViewState();

		monacoEditor.dispose();

		if (!existingModel) return;

		monacoEditor = monaco.editor.create(
			container,
			createEditorOptions(existingModel, currentTheme)
		);

		// Preserve scroll/cursor/selection/folds across the theme rebuild.
		if (savedViewState) {
			monacoEditor.restoreViewState(savedViewState);
		}

		setupEditorEventHandlers();

		if (onEditorMount) {
			onEditorMount(monacoEditor);
		}
	};

	const setupEditorEventHandlers = () => {
		if (!monacoEditor) return;

		addMentionAction(monacoEditor, () => ({ path: isUntitledPath(path) ? undefined : path, language }), (mention) => (mentionSelection = mention));

		monacoEditor.onDidChangeModelContent(() => {
			const newValue = monacoEditor.getValue();
			if (newValue !== value) {
				value = newValue;
				if (onChange) {
					onChange(newValue);
				}
			}
		});

		if (resizeObserver) {
			resizeObserver.disconnect();
		}
		resizeObserver = new ResizeObserver(() => {
			fitGutter();
			monacoEditor.layout();
		});
		// A fresh editor (first mount or a theme rebuild) starts at the default gutter.
		gutterIsNarrow = null;
		fitGutter();
		resizeObserver.observe(container);
	};

	function fitGutter() {
		if (!monacoEditor || !container) return;
		const narrow = container.clientWidth > 0 && container.clientWidth < NARROW_WIDTH;
		if (narrow === gutterIsNarrow) return;
		gutterIsNarrow = narrow;
		setGutterWidth(monacoEditor, { digits: narrow ? 3 : 5 });
	}

	$effect(() => {
		if (monacoEditor) {
			monacoEditor.updateOptions({ readOnly: readonly });
		}
	});

	$effect(() => {
		// Read inside the effect so a font-size change re-runs it.
		const metrics = editorFontMetrics();
		if (monacoEditor && isInitialized) {
			monacoEditor.updateOptions(metrics);
		}
	});

	function cleanup() {
		if (resizeObserver) {
			resizeObserver.disconnect();
			resizeObserver = null;
		}
		// Persist scroll/cursor/folds for this file before tearing down so the
		// next mount restores them. Use the captured modelPath, never the reactive
		// `path` prop (see modelPath declaration).
		if (monacoEditor && modelIsCached) {
			saveModelViewState(modelPath, monacoEditor.saveViewState());
		}
		if (monacoEditor) {
			monacoEditor.dispose();
		}
		// Only dispose models we own outright. Cached (per-path) models are kept
		// alive by the registry so their undo stack survives the next mount.
		if (ownedModel && !modelIsCached) {
			ownedModel.dispose();
		}
		ownedModel = null;
	}

	onMount(() => {
		const initEditor = async () => {
			try {
				monaco = await initMonaco();

				if (!container || !container.parentNode) {
					debug.warn('session', 'Monaco container removed before editor init, skipping');
					return;
				}

				registerThemes(monaco);

				// Reuse a cached per-path model so undo/redo survives remounts when
				// previewing other files. Content-loss-safe: reuse only on a content
				// match, else a fresh model is created.
				const result = getOrCreateCachedModel(monaco, value, language, path);
				ownedModel = result.model;
				modelIsCached = result.cached;
				modelPath = path;

				monacoEditor = monaco.editor.create(
					container,
					createEditorOptions(ownedModel, currentTheme)
				);

				// Restore scroll/cursor/selection/folds from the last time this file
				// was open (captured on unmount). Only meaningful once the model has
				// real content (the editor is gated on isLoading upstream, so it is).
				if (modelIsCached) {
					const vs = getModelViewState(path);
					if (vs && (ownedModel?.getValueLength() ?? 0) > 0) {
						monacoEditor.restoreViewState(vs);
						restoredViewState = true;
					}
				}

				monaco.editor.setTheme(currentTheme);
				isInitialized = true;
				lastTheme = currentTheme;

				setupEditorEventHandlers();

				if (onEditorMount) {
					onEditorMount(monacoEditor);
				}

				return cleanup;
			} catch (error) {
				debug.error('session', 'Failed to initialize Monaco Editor:', error);
			}
		};

		initEditor();
		return cleanup;
	});

	export function getEditor() {
		return monacoEditor;
	}

	export const getValue = () => monacoEditor?.getValue() || '';
	export const setValue = (newValue: string) => monacoEditor?.setValue(newValue);
	export const getLanguage = () => monacoEditor?.getModel()?.getLanguageId() || language;
	export const setLanguage = (newLanguage: string) => {
		language = newLanguage;
		if (monacoEditor && monaco) {
			const model = monacoEditor.getModel();
			if (model) {
				monaco.editor.setModelLanguage(model, newLanguage);
			}
		}
	};
	export const detectLanguageFromFilename = (filename: string) => {
		const detectedLanguage = detectLang(filename, language);
		setLanguage(detectedLanguage);
		return detectedLanguage;
	};
	export const focus = () => monacoEditor?.focus();
	export const layout = () => monacoEditor?.layout();
	export const getScrollTop = () => monacoEditor?.getScrollTop() ?? 0;
	export const setScrollTop = (top: number) => monacoEditor?.setScrollTop(top);
	// Whether this mount already restored scroll/cursor/folds from saved view
	// state — the parent uses this to avoid clobbering it with a plain scrollTop.
	export const hasRestoredViewState = () => restoredViewState;
	export const onDidScrollChange = (cb: (top: number) => void) => {
		if (!monacoEditor) return () => {};
		const disposable = monacoEditor.onDidScrollChange((e) => {
			if (e.scrollTopChanged) cb(e.scrollTop);
		});
		return () => disposable.dispose();
	};
</script>

<div class="relative" style="width: {width}; height: {height};">
	<div
		bind:this={container}
		class="w-full h-full overflow-hidden transition-colors duration-200 ease-linear {isDark ? 'dark' : 'light'}"
		style="background-color: {THEMES[isDark ? 'dark' : 'light'].colors.background};"
	></div>
	{#if mentionSelection}
		<MentionSelectionButton onclick={mentionSelection} class="absolute top-2 right-6" />
	{/if}
</div>

<style>
	:global(.monaco-editor) {
		font-family: 'SF Mono', Monaco, Inconsolata, 'Roboto Mono', Consolas, 'Courier New', monospace !important;
	}
</style>
