<script lang="ts">
	import { untrack } from 'svelte';
	import { fade, scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { portal } from '$frontend/utils/portal';
	import { openOverlayLayer } from '$frontend/utils/overlay-layers';
	import { isMac } from '$frontend/utils/platform';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import {
		commandPaletteState,
		closeCommandPalette,
		toggleCommandPalette
	} from '$frontend/stores/ui/command-palette.svelte';
	import { projectState, setCurrentProject } from '$frontend/stores/core/projects.svelte';
	import { getProjectGroup } from '$frontend/stores/ui/project-groups.svelte';
	import { openSessionAtMatch } from '$frontend/stores/ui/chat-search.svelte';
	import { showPanel } from '$frontend/stores/ui/workspace.svelte';
	import { openSettingsModal, settingsSections } from '$frontend/stores/ui/settings-modal.svelte';
	import { getCommandActions, type CommandControl } from '$frontend/config/command-registry';
	import { revealFile, revealFolder } from '$frontend/stores/ui/file-peek.svelte';
	import { openNote } from '$frontend/stores/features/notes.svelte';
	import { openNotesDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import { searchScore } from '$shared/utils/fuzzy';
	import { usageBoost, recordCommandUsage } from '$frontend/stores/ui/command-usage.svelte';
	import ws from '$frontend/utils/ws';
	import { debug } from '$shared/utils/logger';
	import { parseSnippet } from '$frontend/utils/fts-snippet';
	import type { ChatSession, NoteScope, Project } from '$shared/types/database/schema';
	import type { IconName } from '$shared/types/ui/icons';

	/** ChatSession plus a highlighted match snippet — set only for content matches. */
	type SessionSearchResult = ChatSession & { matchSnippet?: string; matchMessageId?: string };

	type ResultKind = 'project' | 'action' | 'control' | 'setting' | 'note' | 'session' | 'file';

	/** A note or a task found by its title (from `notes:search`). */
	interface NoteHit {
		id: string;
		title: string;
		scope: NoteScope;
		collection: string;
		/** Its board column; null for a plain note. */
		column: string | null;
	}

	/** A file or folder match within the current project (from `files:search-files`). */
	interface FileHit {
		name: string;
		path: string;
		relativePath: string;
		type: 'file' | 'directory';
	}

	/** One icon+text chip in a PaletteItem's meta row (e.g. project, last active, message count). */
	interface PaletteItemMeta {
		icon: IconName;
		text: string;
	}

	interface PaletteItem {
		kind: ResultKind;
		id: string;
		label: string;
		description?: string;
		/** Trailing meta chips (project, last active, message count) — sessions only. */
		meta?: PaletteItemMeta[];
		/** Raw FTS snippet with sentinel markers around the matched text. */
		snippet?: string;
		icon: IconName;
		/** Inline switch/choice/slider — set on Quick Settings rows instead of `run`. */
		control?: CommandControl;
		run: () => void | Promise<void>;
	}

	/** Mirrors HistoryModal.svelte's getRelativeTime — kept local since it's a small, one-off formatter. */
	function getRelativeTime(dateString: string): string {
		const diffMs = Date.now() - new Date(dateString).getTime();
		const diffMins = Math.floor(diffMs / 1000 / 60);
		const diffHours = Math.floor(diffMins / 60);
		const diffDays = Math.floor(diffHours / 24);

		if (diffMins < 1) return 'Just now';
		if (diffMins < 60) return `${diffMins}m ago`;
		if (diffHours < 24) return `${diffHours}h ago`;
		if (diffDays < 7) return `${diffDays}d ago`;
		if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
		if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo ago`;
		return `${Math.floor(diffDays / 365)}y ago`;
	}

	let query = $state('');
	let selectedIndex = $state(0);
	let inputEl = $state<HTMLInputElement>();
	let paletteEl = $state<HTMLDivElement>();
	let resultsEl = $state<HTMLElement>();
	let sessionResults = $state<SessionSearchResult[]>([]);
	let sessionsLoading = $state(false);
	let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let fileResults = $state<FileHit[]>([]);
	let filesLoading = $state(false);
	let noteResults = $state<NoteHit[]>([]);
	let fileDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	// Pointer-vs-list arbitration for the result rows — see handleItemMouseEnter.
	// Plain `let`: nothing in the markup reads these, so they don't need to be reactive.
	let listMovedUnderPointer = false;
	let lastPointerX = -1;
	let lastPointerY = -1;

	const modifierLabel = isMac() ? '⌘' : 'Ctrl+';

	// Reset transient state every time the palette opens, and focus the input.
	$effect(() => {
		if (commandPaletteState.isOpen) {
			query = '';
			selectedIndex = 0;
			sessionResults = [];
			fileResults = [];
			noteResults = [];
			listMovedUnderPointer = false;
		}
	});

	// Its keys are taken on the capture phase below, so the layer needs no handler.
	$effect(() => {
		const element = paletteEl;
		if (!commandPaletteState.isOpen || !element) return;
		return untrack(() => openOverlayLayer(element, { initialFocus: () => inputEl }));
	});

	// `@` prefix scopes the palette to file results only; otherwise everything is
	// searched together and ranked. `effectiveQuery` strips the prefix so the
	// remaining categories still match naturally.
	const fileOnly = $derived(query.trimStart().startsWith('@'));
	const effectiveQuery = $derived((fileOnly ? query.trimStart().slice(1) : query).trim());

	function triggerSessionSearch(q: string) {
		clearTimeout(searchDebounceTimer);
		if (q.trim().length < 2) {
			sessionResults = [];
			sessionsLoading = false;
			return;
		}
		sessionsLoading = true;
		searchDebounceTimer = setTimeout(async () => {
			try {
				const result = await ws.http('sessions:search-global', { query: q.trim() });
				sessionResults = result.sessions;
			} catch (err) {
				debug.error('session', 'Global session search failed:', err);
				sessionResults = [];
			} finally {
				sessionsLoading = false;
			}
		}, 150);
	}

	$effect(() => {
		if (commandPaletteState.isOpen) triggerSessionSearch(fileOnly ? '' : effectiveQuery);
	});

	// Each lookup gets a number; only the newest may write the list. Without it
	// a slow reply for "vie" could land after the one for "views" and win.
	let fileSearchSeq = 0;

	function triggerFileSearch(q: string) {
		clearTimeout(fileDebounceTimer);
		const seq = ++fileSearchSeq;
		const project = projectState.currentProject;
		if (!project || q.trim().length < 2) {
			fileResults = [];
			filesLoading = false;
			return;
		}
		filesLoading = true;
		fileDebounceTimer = setTimeout(async () => {
			try {
				const hits = await ws.http('files:search-files', {
					project_path: project.path,
					query: q.trim()
				});
				if (seq !== fileSearchSeq) return;
				fileResults = hits.slice(0, 8);
			} catch (err) {
				if (seq !== fileSearchSeq) return;
				debug.error('file', 'Palette file search failed:', err);
				fileResults = [];
			} finally {
				if (seq === fileSearchSeq) filesLoading = false;
			}
		}, 150);
	}

	$effect(() => {
		if (commandPaletteState.isOpen) triggerFileSearch(effectiveQuery);
	});

	// Debounced by the effect itself: its cleanup drops the lookup, and any
	// answer still on its way, when the query changes or the palette closes.
	$effect(() => {
		const q = commandPaletteState.isOpen && !fileOnly ? effectiveQuery : '';
		if (q.length < 2) {
			noteResults = [];
			return;
		}
		let stale = false;
		const timer = setTimeout(async () => {
			try {
				const { hits } = await ws.http('notes:search', { projectId: projectState.currentProject?.id ?? null, query: q });
				if (!stale) noteResults = hits;
			} catch (err) {
				debug.error('notes', 'Palette note search failed:', err);
				if (!stale) noteResults = [];
			}
		}, 150);
		return () => {
			stale = true;
			clearTimeout(timer);
		};
	});

	// Verbs people type in front of what they want ("open terminal", "turn off
	// sound"). They count when an item mentions them, but an item that doesn't
	// still matches on the rest of the query.
	const OPTIONAL_WORDS: ReadonlySet<string> = new Set([
		'open', 'show', 'go', 'goto', 'to', 'the', 'a', 'an', 'my', 'launch', 'start', 'run', 'view',
		'switch', 'toggle', 'turn', 'use', 'set', 'change', 'enable', 'disable', 'on', 'off'
	]);

	// Empty-state cap for actions — with layout presets and theme commands the
	// registry is long, so when nothing is typed we surface the most-used few
	// (usage-ranked) instead of dumping the whole list.
	const EMPTY_ACTION_LIMIT = 8;

	const matchedProjects = $derived.by(() => {
		if (fileOnly) return [];
		const q = effectiveQuery;
		if (!q) {
			const base = projectState.recentProjects.length
				? projectState.recentProjects
				: projectState.projects;
			return base.slice(0, 6);
		}
		return projectState.projects
			.map((p) => ({ p, match: searchScore(q, [p.name, p.path, getProjectGroup(p.id)?.name ?? ''], OPTIONAL_WORDS) }))
			.filter((x) => x.match > 0)
			.map((x) => ({ p: x.p, score: x.match + usageBoost(`project-${x.p.id}`) }))
			.sort((a, b) => b.score - a.score)
			.slice(0, 6)
			.map((x) => x.p);
	});

	/** A choice's option labels are searchable too — "compact" finds Message Layout. */
	function actionTexts(a: ReturnType<typeof getCommandActions>[number]): string[] {
		const texts = [a.label, a.description, ...(a.keywords ?? [])];
		if (a.control?.type === 'choice') texts.push(...a.control.options.map((o) => o.label));
		return texts;
	}

	const matchedActions = $derived.by(() => {
		if (fileOnly) return [];
		const all = getCommandActions();
		const q = effectiveQuery;
		if (!q) {
			return [...all]
				.sort((a, b) => usageBoost(`action-${b.id}`) - usageBoost(`action-${a.id}`))
				.slice(0, EMPTY_ACTION_LIMIT);
		}
		return all
			.map((a) => ({ a, match: searchScore(q, actionTexts(a), OPTIONAL_WORDS) }))
			.filter((x) => x.match > 0)
			.map((x) => ({ a: x.a, score: x.match + usageBoost(`action-${x.a.id}`) }))
			.sort((x, y) => y.score - x.score)
			.map((x) => x.a);
	});

	const matchedSettings = $derived.by(() => {
		if (fileOnly) return [];
		const q = effectiveQuery;
		if (!q) return [];
		// "settings" is a candidate on every section so "notification settings"
		// lands on Notifications rather than failing on the second word.
		return settingsSections
			.map((s) => ({
				s,
				match: searchScore(q, [s.label, s.description, 'settings', ...(s.keywords ?? [])], OPTIONAL_WORDS)
			}))
			.filter((x) => x.match > 0)
			.map((x) => ({ s: x.s, score: x.match + usageBoost(`setting-${x.s.id}`) }))
			.sort((x, y) => y.score - x.score)
			.map((x) => x.s);
	});

	async function selectProject(project: Project) {
		closeCommandPalette();
		await setCurrentProject(project);
	}

	async function selectSession(session: SessionSearchResult) {
		const query = effectiveQuery;
		closeCommandPalette();
		const project = projectState.projects.find((p) => p.id === session.project_id);
		if (project && project.id !== projectState.currentProject?.id) {
			await setCurrentProject(project);
		}
		showPanel('chat');
		await openSessionAtMatch(session, query, session.matchMessageId);
	}

	function selectFile(file: FileHit) {
		closeCommandPalette();
		if (file.type === 'directory') revealFolder(file.path);
		else revealFile(file.path);
	}

	async function selectNoteHit(hit: NoteHit) {
		closeCommandPalette();
		openNotesDialog();
		await openNote(hit.id, hit.scope);
	}

	// Flat, ordered list — drives both keyboard navigation and grouping below.
	const items = $derived.by(() => {
		const list: PaletteItem[] = [];

		for (const p of matchedProjects) {
			const group = getProjectGroup(p.id);
			list.push({
				kind: 'project',
				id: `project-${p.id}`,
				label: p.name,
				description: group ? `${group.name} · ${p.path}` : p.path,
				icon: 'lucide:folder',
				run: () => selectProject(p)
			});
		}

		// Quick Settings follow Actions in the list, so build both from one pass.
		for (const kind of ['action', 'control'] as const) {
			for (const a of matchedActions) {
				if ((a.control ? 'control' : 'action') !== kind) continue;
				list.push({
					kind,
					id: `action-${a.id}`,
					label: a.label,
					description: a.description,
					icon: a.icon,
					control: a.control,
					run: a.run ?? (() => {})
				});
			}
		}

		for (const s of matchedSettings) {
			list.push({
				kind: 'setting',
				id: `setting-${s.id}`,
				label: s.label,
				description: s.description,
				icon: s.icon,
				run: () => openSettingsModal(s.id)
			});
		}

		for (const hit of noteResults) {
			const place = hit.scope === 'global' ? `${hit.collection} (global)` : hit.collection;
			list.push({
				kind: 'note',
				id: `note-${hit.id}`,
				label: hit.title,
				description: hit.column ? `Task · ${hit.column} · ${place}` : `Note · ${place}`,
				icon: hit.column ? 'lucide:square-check' : 'lucide:sticky-note',
				run: () => selectNoteHit(hit)
			});
		}

		for (const file of fileResults) {
			const isFolder = file.type === 'directory';
			list.push({
				kind: 'file',
				id: `file-${file.path}`,
				label: isFolder ? `${file.name}/` : file.name,
				description: file.relativePath,
				icon: isFolder ? 'lucide:folder-open' : 'lucide:file',
				run: () => selectFile(file)
			});
		}

		for (const session of sessionResults) {
			const project = projectState.projects.find((p) => p.id === session.project_id);
			const lastActive = session.last_message_at || session.ended_at || session.started_at;
			const meta: PaletteItemMeta[] = [];
			if (session.pinned_at) meta.push({ icon: 'lucide:pin', text: 'Pinned' });
			if (project?.name) meta.push({ icon: 'lucide:folder', text: project.name });
			if (lastActive) meta.push({ icon: 'lucide:clock', text: getRelativeTime(lastActive) });
			if (session.message_count != null) {
				meta.push({ icon: 'lucide:message-circle', text: `${session.message_count} msgs` });
			}
			list.push({
				kind: 'session',
				id: `session-${session.id}`,
				label: session.title || session.head_title || 'Untitled session',
				description: session.matchSnippet ? undefined : session.head_summary || undefined,
				snippet: session.matchSnippet,
				meta,
				icon: 'lucide:message-square',
				run: () => selectSession(session)
			});
		}

		return list;
	});

	const indexedItems = $derived(items.map((item, index) => ({ ...item, index })));

	const groups = $derived.by(() => {
		const all = [
			{ label: 'Projects', items: indexedItems.filter((i) => i.kind === 'project') },
			{ label: 'Actions', items: indexedItems.filter((i) => i.kind === 'action') },
			{ label: 'Quick Settings', items: indexedItems.filter((i) => i.kind === 'control') },
			{ label: 'Settings', items: indexedItems.filter((i) => i.kind === 'setting') },
			{ label: 'Notes & tasks', items: indexedItems.filter((i) => i.kind === 'note') },
			{ label: 'Files & folders', items: indexedItems.filter((i) => i.kind === 'file') },
			{ label: 'Sessions', items: indexedItems.filter((i) => i.kind === 'session') }
		];
		return all.filter((g) => g.items.length > 0);
	});

	// Reset to the top row on every keystroke — the old index may still be in
	// bounds but now points at a different item after re-ranking. The container
	// scrolls back up with it, otherwise a preserved offset leaves the new top
	// row above the fold and the palette looks like it highlighted nothing.
	$effect(() => {
		void effectiveQuery;
		selectedIndex = 0;
		resultsEl?.scrollTo({ top: 0 });
	});

	// Clamp selection when async results shrink the list (sessions/files).
	$effect(() => {
		if (selectedIndex >= items.length) selectedIndex = Math.max(0, items.length - 1);
	});

	// Any reshuffle of the rows puts a different item under a stationary cursor,
	// and the browser answers that with a `mouseenter` the user never aimed —
	// re-ranking on a keystroke, async session/file results landing, a page jump
	// scrolling the list. Acting on those hands the highlight to whatever the
	// mouse happens to rest on, so the row the user navigated to and the row
	// under the cursor both look active. Treat the pointer as stale until it
	// actually moves, which we detect by comparing client coordinates rather
	// than by trusting an event to imply movement.
	$effect(() => {
		void items;
		listMovedUnderPointer = true;
	});

	function handleItemMouseEnter(index: number) {
		if (listMovedUnderPointer) return;
		selectedIndex = index;
	}

	function handleItemMouseMove(index: number, event: MouseEvent) {
		if (event.clientX === lastPointerX && event.clientY === lastPointerY) return;
		lastPointerX = event.clientX;
		lastPointerY = event.clientY;
		listMovedUnderPointer = false;
		selectedIndex = index;
	}

	/**
	 * Change a Quick Settings control. The palette stays open — settings are
	 * adjusted in passes (a bit bigger, a bit more) and closing after each
	 * one would mean reopening and retyping for the next.
	 */
	function adjustControl(item: PaletteItem, direction: 'next' | 'prev' | 'enter') {
		const control = item.control;
		if (!control) return;
		recordCommandUsage(item.id);
		if (control.type === 'toggle') {
			if (control.disabled) return;
			const on = direction === 'enter' ? !control.checked : direction === 'next';
			if (on !== control.checked) control.set(on);
		} else if (control.type === 'choice') {
			const index = control.options.findIndex((o) => o.value === control.value);
			const count = control.options.length;
			// Enter wraps around so it can cycle; arrows stop at the ends like a slider.
			const nextIndex =
				direction === 'enter'
					? (index + 1) % count
					: Math.min(count - 1, Math.max(0, index + (direction === 'next' ? 1 : -1)));
			if (nextIndex !== index) control.set(control.options[nextIndex].value);
		} else if (direction !== 'enter') {
			const delta = direction === 'next' ? control.step : -control.step;
			const value = Math.min(control.max, Math.max(control.min, control.value + delta));
			if (value !== control.value) control.set(value);
		}
	}

	function setRange(item: PaletteItem, value: number) {
		if (item.control?.type !== 'range') return;
		recordCommandUsage(item.id);
		item.control.set(value);
	}

	/** Pointer edits move focus off the query; hand it back so typing still searches. */
	function refocusQuery() {
		inputEl?.focus();
	}

	async function activate(item: PaletteItem) {
		if (item.control) {
			adjustControl(item, 'enter');
			return;
		}
		// Track usage so frequent/recent entries rank higher next time.
		recordCommandUsage(item.id);
		await item.run();
		if (item.kind === 'action' || item.kind === 'setting') {
			closeCommandPalette();
		}
	}

	/**
	 * Keep the highlighted row visible as keyboard navigation moves past the
	 * fold. Only scrolls when the row is actually out of view, and `nearest`
	 * moves the minimum distance to bring it back — so alternating Down/Up
	 * presses on a still-visible row don't yank it between edges. A page jump
	 * lands many rows away, so it scrolls smoothly; single steps snap.
	 */
	function scrollSelectedIntoView(opts: { smooth?: boolean } = {}) {
		requestAnimationFrame(() => {
			const el = resultsEl?.querySelector(`[data-index="${selectedIndex}"]`) as HTMLElement | null;
			if (!resultsEl || !el) return;
			const containerRect = resultsEl.getBoundingClientRect();
			const elRect = el.getBoundingClientRect();
			if (elRect.bottom > containerRect.bottom || elRect.top < containerRect.top) {
				el.scrollIntoView({ block: 'nearest', behavior: opts.smooth ? 'smooth' : 'auto' });
			}
		});
	}

	/** Rows per PageUp/PageDown — one viewport, minus a row of overlap for context. */
	function getPageSize(): number {
		const firstItem = resultsEl?.querySelector('[data-index]') as HTMLElement | null;
		const itemHeight = firstItem?.offsetHeight ?? 0;
		// Before the list has rendered there's nothing to measure; 8 rows is
		// roughly a viewport at the palette's max height.
		if (!resultsEl || itemHeight <= 0) return 8;
		return Math.max(1, Math.floor(resultsEl.clientHeight / itemHeight) - 1);
	}

	/** Don't steal Ctrl/Cmd+K from the terminal — readline binds it to kill-line. */
	function isTerminalFocused(): boolean {
		const active = document.activeElement as HTMLElement | null;
		return !!active?.closest('.xterm');
	}

	// Registered on the capture phase (see onkeydowncapture below) so the
	// shortcut still reaches us even when focus is inside another modal —
	// Modal.svelte's content wrapper calls stopPropagation() on keydown during
	// the bubble phase, which would otherwise block a normal bubble listener.
	// When we do act on a key, we also stopPropagation() so it doesn't leak
	// through to whatever modal is open underneath the palette.
	function handleGlobalKeydown(event: KeyboardEvent) {
		const modifierPressed = isMac() ? event.metaKey : event.ctrlKey;

		if (!commandPaletteState.isOpen) {
			if (modifierPressed && event.key.toLowerCase() === 'k' && !isTerminalFocused()) {
				event.preventDefault();
				event.stopPropagation();
				toggleCommandPalette();
			}
			return;
		}

		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closeCommandPalette();
			return;
		}

		if (event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			if (items.length > 0) {
				listMovedUnderPointer = true;
				selectedIndex = (selectedIndex + 1) % items.length;
				scrollSelectedIntoView();
			}
			return;
		}

		if (event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			if (items.length > 0) {
				listMovedUnderPointer = true;
				selectedIndex = (selectedIndex - 1 + items.length) % items.length;
				scrollSelectedIntoView();
			}
			return;
		}

		// Page keys clamp instead of wrapping — a page jump that teleports from
		// the last row back to the first reads as a scroll glitch, not navigation.
		// Home/End are deliberately not bound: focus lives in the query input for
		// the palette's whole lifetime, so claiming them would break jumping the
		// text caret to the start or end of what the user typed.
		if (event.key === 'PageDown' || event.key === 'PageUp') {
			event.preventDefault();
			event.stopPropagation();
			if (items.length > 0) {
				listMovedUnderPointer = true;
				const page = event.key === 'PageDown' ? getPageSize() : -getPageSize();
				selectedIndex = Math.min(items.length - 1, Math.max(0, selectedIndex + page));
				scrollSelectedIntoView({ smooth: true });
			}
			return;
		}

		// ←/→ adjust the highlighted control. Only on control rows, so the
		// arrows keep moving the caret in the query everywhere else.
		if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
			const item = items[selectedIndex];
			if (item?.control) {
				event.preventDefault();
				event.stopPropagation();
				adjustControl(item, event.key === 'ArrowRight' ? 'next' : 'prev');
			}
			return;
		}

		if (event.key === 'Enter') {
			event.preventDefault();
			event.stopPropagation();
			const item = items[selectedIndex];
			if (item) activate(item);
			return;
		}

		if (modifierPressed && event.key.toLowerCase() === 'k') {
			event.preventDefault();
			event.stopPropagation();
			closeCommandPalette();
		}
	}

	const selectedControl = $derived(items[selectedIndex]?.control);

	function rowClass(index: number): string {
		return `flex items-center gap-3 w-[calc(100%-1rem)] mx-2 px-2.5 py-2 rounded-lg text-left ${
			index === selectedIndex ? 'bg-violet-500/10 text-slate-900 dark:text-slate-100' : 'text-slate-700 dark:text-slate-300'
		}`;
	}

	function rangePercent(control: { value: number; min: number; max: number }): number {
		return ((control.value - control.min) / (control.max - control.min)) * 100;
	}

	function handleBackdropClick(event: MouseEvent) {
		if (event.target === event.currentTarget) closeCommandPalette();
	}
</script>

<svelte:window onkeydowncapture={handleGlobalKeydown} />

{#snippet rowBody(item: PaletteItem & { index: number })}
	<Icon
		name={item.icon}
		class="w-4 h-4 shrink-0 {item.index === selectedIndex
			? 'text-violet-600 dark:text-violet-400'
			: 'text-slate-400 dark:text-slate-500'}"
	/>
	<div class="flex-1 min-w-0">
		<span class="block text-sm font-medium truncate">{item.label}</span>
		{#if item.snippet}
			<p class="text-xs text-slate-400 dark:text-slate-500 truncate">
				{#each parseSnippet(item.snippet) as part}
					{#if part.hl}<mark class="bg-transparent text-violet-600 dark:text-violet-400 font-semibold">{part.text}</mark>{:else}{part.text}{/if}
				{/each}
			</p>
		{:else if item.description}
			<span class="block text-xs text-slate-400 dark:text-slate-500 truncate">{item.description}</span>
		{/if}
		{#if item.meta && item.meta.length > 0}
			<div class="flex items-center gap-1.5 text-3xs font-medium text-slate-500 dark:text-slate-400 truncate mt-0.5">
				{#each item.meta as m, i (m.icon + m.text)}
					{#if i > 0}<span class="opacity-40">·</span>{/if}
					<span class="flex items-center gap-1 truncate">
						<Icon name={m.icon} class="w-2.5 h-2.5 shrink-0" />
						<span class="truncate">{m.text}</span>
					</span>
				{/each}
			</div>
		{/if}
	</div>
{/snippet}


{#if commandPaletteState.isOpen}
	<!-- Above Dialog's z-10000: the palette is reachable from anywhere, including
	     from behind an open dialog. -->
	<div
		bind:this={paletteEl}
		tabindex="-1"
		use:portal
		class="fixed inset-0 z-[10100] bg-black/50 dark:bg-slate-950/70 backdrop-blur-sm flex items-start justify-center pt-[12vh] px-4"
		role="dialog"
		aria-modal="true"
		aria-label="Command palette"
		onclick={handleBackdropClick}
		in:fade={{ duration: 150, easing: cubicOut }}
		out:fade={{ duration: 100, easing: cubicOut }}
	>
		<div
			class="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[70vh]"
			in:scale={{ duration: 150, easing: cubicOut, start: 0.97 }}
			out:scale={{ duration: 100, easing: cubicOut, start: 0.97 }}
		>
			<!-- Search Input -->
			<div class="flex items-center gap-3 px-4 py-3.5 border-b border-slate-200 dark:border-slate-800 shrink-0">
				<Icon name="lucide:search" class="w-4.5 h-4.5 text-slate-400 dark:text-slate-500 shrink-0" />
				<input
					bind:this={inputEl}
					bind:value={query}
					type="text"
					placeholder="Search projects, files, folders, actions, settings, notes, sessions..."
					class="flex-1 bg-transparent border-none outline-none text-slate-900 dark:text-slate-100 text-sm placeholder:text-slate-400 dark:placeholder:text-slate-500"
				/>
				{#if sessionsLoading || filesLoading}
					<div class="w-3.5 h-3.5 border-2 border-slate-300 border-t-violet-500 rounded-full animate-spin shrink-0"></div>
				{/if}
				<kbd class="text-3xs font-mono text-slate-400 dark:text-slate-500 border border-slate-200 dark:border-slate-700 rounded px-1.5 py-0.5 shrink-0">Esc</kbd>
			</div>

			<!-- Results -->
			<div bind:this={resultsEl} class="flex-1 overflow-y-auto py-2">
				{#if items.length === 0}
					<div class="flex flex-col items-center gap-2 py-10 text-slate-500 dark:text-slate-500 text-sm">
						<Icon name="lucide:search-x" class="w-8 h-8 opacity-40" />
						<p>No results found</p>
					</div>
				{:else}
					{#each groups as group (group.label)}
						<div class="px-4 py-1 text-3xs font-semibold text-slate-500 dark:text-slate-500 uppercase tracking-wider mt-1.5 first:mt-0">
							{group.label}
						</div>
						{#each group.items as item (item.id)}
							{@const control = item.control}
							{#if control?.type === 'toggle'}
								<!-- The whole row is the switch's label, so clicking anywhere on it flips. -->
								<label
									data-index={item.index}
									class="{rowClass(item.index)} {control.disabled ? 'cursor-default' : 'cursor-pointer'}"
									onmouseenter={() => handleItemMouseEnter(item.index)}
									onmousemove={(event) => handleItemMouseMove(item.index, event)}
								>
									{@render rowBody(item)}
									<input
										type="checkbox"
										role="switch"
										class="sr-only"
										checked={control.checked}
										disabled={control.disabled}
										onchange={() => {
											adjustControl(item, 'enter');
											refocusQuery();
										}}
									/>
									<span
										class="relative w-8 h-4.5 shrink-0 rounded-full transition-colors duration-150
											{control.checked ? 'bg-violet-600' : 'bg-slate-300 dark:bg-slate-700'}
											{control.disabled ? 'opacity-50' : ''}"
									>
										<span
											class="absolute top-0.5 left-0.5 w-3.5 h-3.5 rounded-full bg-white shadow-sm transition-transform duration-150
												{control.checked ? 'translate-x-3.5' : ''}"
										></span>
									</span>
								</label>
							{:else if control}
								<div
									data-index={item.index}
									role="group"
									aria-label={item.label}
									class={rowClass(item.index)}
									onmouseenter={() => handleItemMouseEnter(item.index)}
									onmousemove={(event) => handleItemMouseMove(item.index, event)}
								>
									{@render rowBody(item)}
									{#if control.type === 'choice'}
										<div class="flex items-center gap-0.5 p-0.5 rounded-md bg-slate-100 dark:bg-slate-800 shrink-0">
											{#each control.options as option (option.value)}
												<!-- mousedown is cancelled so focus stays in the query input. -->
												<button
													type="button"
													class="flex items-center gap-1 px-2 py-1 rounded text-xs font-medium border-none cursor-pointer transition-colors duration-150
														{option.value === control.value
														? 'bg-white dark:bg-slate-700 text-violet-600 dark:text-violet-300 shadow-sm'
														: 'bg-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'}"
													aria-pressed={option.value === control.value}
													onmousedown={(event) => event.preventDefault()}
													onclick={() => {
														recordCommandUsage(item.id);
														control.set(option.value);
													}}
												>
													{#if option.icon}<Icon name={option.icon} class="w-3.5 h-3.5" />{/if}
													{option.label}
												</button>
											{/each}
										</div>
									{:else}
										<div class="flex items-center gap-2 shrink-0">
											<div class="relative w-28 h-1.5">
												<div class="absolute inset-0 bg-slate-300 dark:bg-slate-700 rounded-full"></div>
												<div
													class="absolute inset-y-0 left-0 bg-gradient-to-r from-violet-500 to-purple-500 rounded-full"
													style="width: {rangePercent(control)}%"
												></div>
												<input
													type="range"
													aria-label={item.label}
													min={control.min}
													max={control.max}
													step={control.step}
													value={control.value}
													oninput={(event) => setRange(item, Number(event.currentTarget.value))}
													onchange={refocusQuery}
													class="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
												/>
												<div
													class="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 bg-white border-2 border-violet-500 rounded-full shadow-sm pointer-events-none"
													style="left: calc({rangePercent(control)}% - {(rangePercent(control) / 100) * 14}px)"
												></div>
											</div>
											<span class="w-10 text-right text-xs font-semibold tabular-nums text-violet-600 dark:text-violet-400">
												{control.format(control.value)}
											</span>
											<!-- Fixed slot so the slider doesn't shift when the reset button appears. -->
											<span class="w-5 h-5 flex items-center justify-center">
												{#if control.defaultValue !== undefined && control.value !== control.defaultValue}
													<button
														type="button"
														class="flex items-center justify-center w-5 h-5 rounded bg-transparent border-none cursor-pointer text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
														title="Reset to {control.format(control.defaultValue)}"
														aria-label="Reset {item.label}"
														onmousedown={(event) => event.preventDefault()}
														onclick={() => setRange(item, control.defaultValue ?? control.value)}
													>
														<Icon name="lucide:rotate-ccw" class="w-3.5 h-3.5" />
													</button>
												{/if}
											</span>
										</div>
									{/if}
								</div>
							{:else}
								<button
									type="button"
									data-index={item.index}
									class="{rowClass(item.index)} bg-transparent border-none cursor-pointer"
									onmouseenter={() => handleItemMouseEnter(item.index)}
									onmousemove={(event) => handleItemMouseMove(item.index, event)}
									onclick={() => activate(item)}
								>
									{@render rowBody(item)}
								</button>
							{/if}
						{/each}
					{/each}
				{/if}
			</div>

			<!-- Footer Hints -->
			<div class="flex items-center gap-3 px-4 py-2 border-t border-slate-200 dark:border-slate-800 text-3xs text-slate-400 dark:text-slate-500 shrink-0">
				<span class="flex items-center gap-1"><kbd class="border border-slate-200 dark:border-slate-700 rounded px-1">↑↓</kbd> Navigate</span>
				{#if selectedControl}
					{#if selectedControl.type !== 'range'}
						<span class="flex items-center gap-1"><kbd class="border border-slate-200 dark:border-slate-700 rounded px-1">↵</kbd> {selectedControl.type === 'toggle' ? 'Toggle' : 'Next'}</span>
					{/if}
					<span class="flex items-center gap-1"><kbd class="border border-slate-200 dark:border-slate-700 rounded px-1">←→</kbd> Adjust</span>
				{:else}
					<span class="flex items-center gap-1"><kbd class="border border-slate-200 dark:border-slate-700 rounded px-1">↵</kbd> Select</span>
				{/if}
				<span class="ml-auto flex items-center gap-1"><kbd class="border border-slate-200 dark:border-slate-700 rounded px-1">{modifierLabel}K</kbd> Toggle</span>
			</div>
		</div>
	</div>
{/if}
