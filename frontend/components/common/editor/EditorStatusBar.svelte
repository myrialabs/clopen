<!--
  The line under a code editor: where the cursor is, and the file's language,
  indentation and line endings — each one a button that changes it. On a
  narrow panel only the position and the language stay; the rest is rarely
  changed and a phone needs the room. Where the file has git history, Blame
  on the left shows who last changed every line.
-->
<script lang="ts">
	import type { editor } from 'monaco-editor';
	import MenuSurface from '$frontend/components/common/overlay/MenuSurface.svelte';
	import { clickOutside } from '$frontend/utils/click-outside';
	import ChoiceRows from './ChoiceRows.svelte';
	import type { HeaderChoice } from './header-actions';
	import { initMonaco } from './monaco-loader';
	import Icon from '$frontend/components/common/display/Icon.svelte';

	interface Props {
		/** The editor to report on; null until it has mounted. */
		editor: editor.IStandaloneCodeEditor | null;
		/** The language the file name gives, for the "Auto-detect" row. */
		detectedLanguage: string;
		/** A language picked by hand, or null to follow the file name. */
		languageOverride: string | null;
		onLanguage: (language: string | null) => void;
		readonly?: boolean;
		/** The blame column switch; absent where blame does not apply. */
		blame?: { available: boolean; on: boolean; onToggle: () => void };
	}

	const { editor: target, detectedLanguage, languageOverride, onLanguage, readonly = false, blame }: Props = $props();

	let line = $state(1);
	let column = $state(1);
	let selected = $state(0);
	let insertSpaces = $state(true);
	let tabSize = $state(2);
	let eol = $state<'LF' | 'CRLF'>('LF');
	let languageId = $state('plaintext');
	let languages = $state<Array<{ id: string; label: string }>>([]);
	let openMenu = $state<'language' | 'indent' | 'eol' | null>(null);

	$effect(() => {
		const instance = target;
		if (!instance) return;
		const read = () => {
			const model = instance.getModel();
			const selection = instance.getSelection();
			if (!model || !selection) return;
			line = selection.positionLineNumber;
			column = selection.positionColumn;
			selected = selection.isEmpty() ? 0 : model.getValueLengthInRange(selection);
			const options = model.getOptions();
			insertSpaces = options.insertSpaces;
			tabSize = options.tabSize;
			eol = model.getEOL() === '\r\n' ? 'CRLF' : 'LF';
			languageId = model.getLanguageId();
		};
		read();
		const subscriptions = [
			instance.onDidChangeCursorSelection(read),
			instance.onDidChangeModel(read),
			instance.onDidChangeModelLanguage(read),
			instance.onDidChangeModelOptions(read),
			instance.onDidChangeModelContent(read)
		];
		return () => {
			for (const subscription of subscriptions) subscription.dispose();
		};
	});

	// Monaco is already loaded once an editor exists; this only reads its list.
	$effect(() => {
		if (!target || languages.length > 0) return;
		void initMonaco().then((monaco) => {
			languages = monaco.languages
				.getLanguages()
				.map((language) => ({ id: language.id, label: language.aliases?.[0] ?? language.id }))
				.sort((a, b) => a.label.localeCompare(b.label));
		});
	});

	const languageLabel = $derived(languages.find((language) => language.id === languageId)?.label ?? languageId);

	function run(actionId: string) {
		target?.focus();
		void target?.getAction(actionId)?.run();
	}

	function setIndentation(spaces: boolean, size: number) {
		target?.getModel()?.updateOptions({ insertSpaces: spaces, tabSize: size, indentSize: size });
	}

	function setEol(next: 'LF' | 'CRLF') {
		const model = target?.getModel();
		if (!model || next === eol) return;
		// pushEOL rather than setEOL: it lands on the undo stack, and the buffer
		// turns dirty like any other edit.
		void initMonaco().then((monaco) => {
			model.pushEOL(next === 'CRLF' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
		});
	}

	const indentChoices = $derived.by<HeaderChoice[]>(() => {
		const sizes = [2, 4, 8];
		const choices: HeaderChoice[] = [
			{ kind: 'subheading', label: 'Spaces' },
			...sizes.map((size): HeaderChoice => ({ label: `${size} spaces`, checked: insertSpaces && tabSize === size, onSelect: () => setIndentation(true, size) })),
			{ kind: 'subheading', label: 'Tabs' },
			...sizes.map((size): HeaderChoice => ({ label: `Tab width ${size}`, checked: !insertSpaces && tabSize === size, onSelect: () => setIndentation(false, size) }))
		];
		if (!readonly) {
			choices.push(
				{ kind: 'separator' },
				{ label: 'Convert indentation to spaces', onSelect: () => run('editor.action.indentationToSpaces') },
				{ label: 'Convert indentation to tabs', onSelect: () => run('editor.action.indentationToTabs') }
			);
		}
		return choices;
	});

	const eolChoices = $derived<HeaderChoice[]>([
		{ label: 'LF (Linux, macOS)', checked: eol === 'LF', onSelect: () => setEol('LF') },
		{ label: 'CRLF (Windows)', checked: eol === 'CRLF', onSelect: () => setEol('CRLF') }
	]);

	const languageChoices = $derived<HeaderChoice[]>([
		{ label: 'Auto-detect', prefix: languages.find((language) => language.id === detectedLanguage)?.label ?? detectedLanguage, checked: languageOverride === null, onSelect: () => onLanguage(null) },
		{ kind: 'separator' },
		...languages.map((language): HeaderChoice => ({
			label: language.label,
			checked: languageOverride === language.id,
			onSelect: () => onLanguage(language.id)
		}))
	]);

	const ITEM =
		'inline-flex items-center h-full px-1.5 rounded hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-700 dark:hover:text-slate-200 transition-colors whitespace-nowrap';
</script>

{#snippet menu(id: 'language' | 'indent' | 'eol', label: string, title: string, choices: HeaderChoice[], extra = '')}
	<div class="relative h-full {extra}" use:clickOutside={() => { if (openMenu === id) openMenu = null; }}>
		<button
			type="button"
			class={ITEM}
			{title}
			aria-haspopup="menu"
			aria-expanded={openMenu === id}
			onclick={() => (openMenu = openMenu === id ? null : id)}
		>
			{label}
		</button>
		{#if openMenu === id}
			<MenuSurface width="w-56" class="py-1" sheetOnTouch onClose={() => (openMenu = null)} label={title}>
				<ChoiceRows {choices} onPick={() => (openMenu = null)} />
			</MenuSurface>
		{/if}
	</div>
{/snippet}

<div class="@container shrink-0 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60">
	<div class="flex items-center justify-end gap-1 h-6 px-2 text-2xs text-slate-500 dark:text-slate-400 tabular-nums">
		{#if blame}
			<button
				type="button"
				class="{ITEM} mr-auto gap-1 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent {blame.on && blame.available ? 'text-violet-600 dark:text-violet-400' : ''}"
				title={blame.available
					? (blame.on ? 'Hide who changed each line' : 'Show who changed each line')
					: 'Git has no history of this file'}
				aria-pressed={blame.on}
				disabled={!blame.available}
				onclick={blame.onToggle}
			>
				<Icon name="lucide:user-pen" class="w-3 h-3" />
				Blame
			</button>
		{/if}
		<button type="button" class={ITEM} title="Go to line" onclick={() => run('editor.action.gotoLine')}>
			Ln {line}, Col {column}{selected > 0 ? ` (${selected} selected)` : ''}
		</button>
		{@render menu('indent', insertSpaces ? `Spaces: ${tabSize}` : `Tab size: ${tabSize}`, 'Indentation', indentChoices, '@max-[28rem]:hidden')}
		{#if readonly}
			<span class="{ITEM} hover:bg-transparent dark:hover:bg-transparent @max-[28rem]:hidden">{eol}</span>
		{:else}
			{@render menu('eol', eol, 'Line endings', eolChoices, '@max-[28rem]:hidden')}
		{/if}
		{@render menu('language', languageLabel, 'Language', languageChoices)}
	</div>
</div>
