<script lang="ts">
	import Toolbar from './components/Toolbar.svelte';
	import BrowsingDataModal from './components/BrowsingDataModal.svelte';
	import DiagnosticsModal from './components/DiagnosticsModal.svelte';
	import Container from './components/Container.svelte';
	import SelectDropdown from './components/SelectDropdown.svelte';
	import ContextMenu from './components/ContextMenu.svelte';
	import NativePicker from './components/NativePicker.svelte';
	import ConsolePanel from './components/ConsolePanel.svelte';
	import DialogOverlay from './components/DialogOverlay.svelte';
	import PermissionPrompt from './components/PermissionPrompt.svelte';
	import ScreenshotEditor from './components/ScreenshotEditor.svelte';
	import { viewport as screen } from '$frontend/stores/ui/viewport.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import type {
		BrowserSelectInfo,
		BrowserContextMenuInfo,
		BrowserConsoleMessage,
		BrowserDialogEvent,
		BrowserNativePickerInfo,
		PendingPermission
	} from '$frontend/utils/native-ui';
	import { fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { onMount, onDestroy, untrack } from 'svelte';
	import { resolveViewport, type DeviceSize, type PreviewZoom, type Rotation, type ViewportSize } from '$frontend/utils/preview-constants';
	import { debug } from '$shared/utils/logger';
	import { createBrowserCoordinator } from './core/coordinator.svelte';
	import { cancelBrowserLaunch } from './core/tab-operations.svelte';
	import { setDisplayScale, goHistory, setInteractionTabId } from './core/interactions.svelte';
	import { createScreenshotController } from './core/screenshot-controller.svelte';
	import { hasDeviceFrame } from '$shared/utils/device-frame';
	import { hasOpenChat } from '$frontend/services/preview/browser/screenshot.service';
	import { previewHostBridge } from '$frontend/services/preview/browser/host-bridge.service';
	import { browserConsoleService } from '$frontend/services/preview/browser/browser-console.service';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import {
		getMcpActivity,
		getMcpCursor,
		getPageColors,
		getScreenshotShutter,
		isBackendTabFullscreen,
		isBackendTabSleeping
	} from '$frontend/stores/features/preview-tabs-workspace.svelte';
	import ws from '$frontend/utils/ws';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { appState } from '$frontend/stores/core/app.svelte';
	import { isPanelLoading } from '$frontend/stores/ui/project-workspace.svelte';

	let {
		url = $bindable(''),
		isOpen = $bindable(false),
		mode = $bindable<'split' | 'tab'>('split'),
		deviceSize = $bindable<DeviceSize>('laptop'),
		rotation = $bindable<Rotation>('portrait'),
		/** The active tab's exact size; null for its class default. */
		viewport = $bindable(null as ViewportSize | null),
		/** The active tab's device model; null for its class default. */
		deviceModel = $bindable(null as string | null),
		showFrame = $bindable(true),
		zoom = $bindable('fit' as PreviewZoom),
		previewDimensions = $bindable<any>({ scale: 1 })
	} = $props();

	// Get projectId from project state (REQUIRED for project isolation)
	const projectId = $derived(projectState.currentProject?.id || '');

	// URL input state - separate from actual preview URL
	let urlInput = $state('');

	// UI state
	let isLoading = $state(false);
	let isLaunchingBrowser = $state(false);
	/** Whether the active tab's load was stopped before it produced a page. */
	let loadStopped = $state(false);
	let isNavigating = $state(false);
	let isReconnecting = $state(false); // True during fast reconnect after navigation
	let sessionId = $state<string | null>(null);
	let sessionInfo = $state<any>(null);
	let isConnected = $state(false);
	let isStreamReady = $state(false);
	let errorMessage = $state<string | null>(null);
	let isConsoleOpen = $state(false);
	let consoleDock = $state<'bottom' | 'right'>('bottom');
	let consoleHeight = $state(240);
	let consoleWidth = $state(380);
	/** Panel width, which decides whether the console may dock to the side. */
	let panelWidth = $state(0);
	let consoleLogs = $state<BrowserConsoleMessage[]>([]);

	// Navigation affordances, pushed by the backend after every navigation
	let canGoBack = $state(false);
	let canGoForward = $state(false);

	/**
	 * Native UI answered by the viewer, keyed by the backend tab that raised it.
	 *
	 * A dialog or permission prompt belongs to one page. Holding a single global
	 * slot meant a prompt raised by tab 1 followed the user to tab 2 and appeared
	 * to be asking on that page's behalf — and answering it there granted access
	 * to a page they were not looking at. Pending requests now stay with their
	 * tab and reappear when the user returns to it.
	 */
	let dialogsByTab = $state<Record<string, BrowserDialogEvent>>({});
	let permissionsByTab = $state<Record<string, PendingPermission[]>>({});
	let pendingFilePick = $state<PendingPermission | null>(null);
	let filePickerElement = $state<HTMLInputElement | undefined>();

	const currentDialog = $derived(sessionId ? (dialogsByTab[sessionId] ?? null) : null);
	const pendingPermission = $derived(
		sessionId ? (permissionsByTab[sessionId]?.[0] ?? null) : null
	);

	function queuePermission(request: PendingPermission) {
		const queue = permissionsByTab[request.tabId] ?? [];
		permissionsByTab = { ...permissionsByTab, [request.tabId]: [...queue, request] };
	}

	function dequeuePermission(request: PendingPermission) {
		const queue = (permissionsByTab[request.tabId] ?? []).filter(
			(entry) => entry.requestId !== request.requestId
		);
		permissionsByTab = { ...permissionsByTab, [request.tabId]: queue };
	}

	// Bounds the context menu and select popup are kept inside
	let panelElement = $state<HTMLDivElement | undefined>();
	let panelBounds = $state<DOMRect | null>(null);

	const isMobile = $derived(screen.isCompact);

	/** Errors and warnings drive the badge on the console button. */
	const consoleIssueCount = $derived(
		consoleLogs.reduce(
			(total, entry) =>
				entry.type === 'error' || entry.type === 'warn' ? total + (entry.count ?? 1) : total,
			0
		)
	);

	// Virtual cursors
	let virtualCursor = $state<{x: number, y: number, visible: boolean, clicking?: boolean}>({
		x: 0, y: 0, visible: false, clicking: false
	});
	/**
	 * The agent's pointer on the tab being shown, in *page* coordinates.
	 *
	 * Read from the dock store rather than accumulated here: the store records
	 * every controlled tab's pointer whether or not this panel is mounted or
	 * happens to be showing it, so switching to the tab an agent is working on
	 * picks up its live position immediately. Kept in page space all the way
	 * down to the Container, which owns the projection.
	 *
	 * Position only — never visibility. Whether the pointer is drawn follows
	 * from the lock, which the Container reads directly.
	 */
	const mcpCursorPage = $derived(getMcpCursor(sessionId));

	// Native UI state
	let currentSelectInfo = $state<BrowserSelectInfo | null>(null);
	let currentContextMenuInfo = $state<BrowserContextMenuInfo | null>(null);
	let currentNativePicker = $state<BrowserNativePickerInfo | null>(null);

	// Canvas and preview state
	let canvasAPI = $state<any>(null);
	/** Whether the canvas has a picture on it — see Canvas's own prop. */
	let hasPaintedContent = $state(false);
	let toolbarRef = $state<any>(null);

	// Flag to prevent URL watcher from double-launching during MCP session creation
	const mcpLaunchInProgress = $state(false);

	// Touch interaction mode for canvas
	let touchMode = $state<'scroll' | 'cursor'>('scroll');

	// Create browser coordinator with projectId
	const coordinator = createBrowserCoordinator({
		projectId: () => projectId, // Pass projectId as getter function
		canvasAPI: () => canvasAPI,
		onUrlChange: (newUrl) => {
			url = newUrl;
		},
		onUrlInputChange: (newUrlInput) => {
			urlInput = newUrlInput;
		},
		onSessionChange: (newSessionId) => {
			sessionId = newSessionId;
		},
		onLoadingChange: (loading) => {
			isLoading = loading;
		},
		onErrorChange: (error) => {
			errorMessage = error;
		},
		onSelectOpen: (selectInfo) => {
			refreshPanelBounds();
			currentSelectInfo = selectInfo;
		},
		onContextMenuOpen: (menuInfo) => {
			refreshPanelBounds();
			currentContextMenuInfo = menuInfo;
		},
		onNativePickerOpen: (picker) => {
			refreshPanelBounds();
			currentNativePicker = picker;
		},
		onDialogOpen: (dialogEvent) => {
			dialogsByTab = { ...dialogsByTab, [dialogEvent.sessionId]: dialogEvent };
		},
		onDialogClose: (closed) => {
			if (!closed) return;
			// Keyed by dialog id as well as tab: a stale close must not clear a
			// second dialog the page raised straight after the first.
			const current = dialogsByTab[closed.sessionId];
			if (!current || current.dialogId !== closed.dialogId) return;

			const next = { ...dialogsByTab };
			delete next[closed.sessionId];
			dialogsByTab = next;
		},
		onOpenInspector: () => {
			isConsoleOpen = true;
		},
		onOpenUrlInHostBrowser: (targetUrl) => {
			window.open(targetUrl, '_blank', 'noopener');
		},
		onVirtualCursorUpdate: (x, y, clicking) => {
			virtualCursor = { x, y, visible: true, clicking: clicking || false };
			if (clicking) {
				setTimeout(() => {
					virtualCursor = { ...virtualCursor, clicking: false };
				}, 300);
			}
		},
		onVirtualCursorHide: () => {
			virtualCursor = { ...virtualCursor, visible: false };
		},
		transformBrowserToDisplayCoordinates: (browserX, browserY) => {
			return transformBrowserToDisplayCoordinates(browserX, browserY);
		}
	});

	const { tabManager, streamHandler, nativeUIHandler, mcpHandler } = coordinator;

	/** The page the screenshot controls act on: the tab on screen, as it is emulated. */
	const screenshotViewport = $derived(resolveViewport(deviceSize as DeviceSize, rotation as Rotation, viewport));
	const screenshots = createScreenshotController({
		context: () =>
			sessionId
				? { tabId: sessionId, deviceSize: deviceSize as DeviceSize, deviceModel, viewport: screenshotViewport }
				: null,
		pageColors: () => getPageColors(sessionId),
		isAgentHolding: () => mcpHandler.isCurrentTabMcpControlled()
	});
	const screenshotShutter = $derived(getScreenshotShutter(sessionId));
	const screenshotFrameAvailable = $derived(
		hasDeviceFrame({ deviceSize: deviceSize as DeviceSize, viewport: screenshotViewport, deviceModel })
	);

	// Derived states from tab manager
	const tabs = $derived(tabManager.tabs);

	/**
	 * Frontend ids of the tabs whose page is asleep.
	 *
	 * Mapped here rather than stored that way: the server speaks in backend tab
	 * ids, and the strip is drawn from the frontend's own slots — the same
	 * translation the agent lock goes through.
	 */
	/** Whether the "what this preview remembers" panel is open. */
	let isBrowsingDataOpen = $state(false);
	let isDiagnosticsOpen = $state(false);

	const sleepingTabIds = $derived(
		new Set(tabs.filter((tab) => isBackendTabSleeping(tab.sessionId)).map((tab) => tab.id))
	);
	const activeTabId = $derived(tabManager.activeTabId);
	const activeTab = $derived(tabManager.activeTab);

	// Initialize event listeners. Tab recovery itself is driven by the
	// preview-tabs dock's load() inside the workspace switch barrier — we just
	// adopt the singleton state below.
	let stopHostBridge: (() => void) | null = null;

	onMount(() => {
		coordinator.initialize();

		const syncLayout = () => {
			const rect = panelElement?.getBoundingClientRect() ?? null;
			panelBounds = rect;
			panelWidth = rect?.width ?? 0;
		};
		syncLayout();
		window.addEventListener('resize', syncLayout);

		// The panel is resizable independently of the window, so its own width has
		// to be observed rather than inferred from the viewport.
		const observer =
			typeof ResizeObserver !== 'undefined'
				? new ResizeObserver((entries) => {
						for (const entry of entries) panelWidth = entry.contentRect.width;
					})
				: null;
		if (panelElement && observer) observer.observe(panelElement);

		// The bridge answers the page's requests for the viewer's own devices, so
		// it lives for as long as the panel is mounted rather than per tab.
		stopHostBridge = previewHostBridge.start({
			onPermissionRequest: (request) => {
				queuePermission(request);
			},
			onFilePickRequest: (request) => {
				// Routed through the same prompt as the other capabilities rather
				// than opening the picker straight away: browsers only raise a file
				// dialog for a page that just received a user gesture, and a
				// WebSocket event is not one. The Choose button supplies it.
				pendingFilePick = request;
				queuePermission(request);
			},
			onRequestSettled: ({ tabId, requestId }) => {
				// Answered somewhere — possibly on another device. The page has its
				// answer either way, so this prompt is now asking about nothing.
				const queue = permissionsByTab[tabId];
				if (queue?.some((entry) => entry.requestId === requestId)) {
					permissionsByTab = {
						...permissionsByTab,
						[tabId]: queue.filter((entry) => entry.requestId !== requestId)
					};
				}
				if (pendingFilePick?.requestId === requestId) pendingFilePick = null;
			},
			onDownload: (event) => {
				if (event.state === 'failed') {
					addNotification({
						type: 'error',
						title: 'Could not download',
						message: event.error || `Could not download ${event.filename}`
					});
				} else if (event.state === 'completed') {
					addNotification({
						type: 'success',
						title: 'Download ready',
						message: `${event.filename} was saved to your device`
					});
				}
			},
			getTabOrigin: (tabId) => {
				const tab = tabManager.tabs.find((entry) => entry.sessionId === tabId);
				try {
					return new URL(tab?.url ?? url).origin;
				} catch {
					return tab?.url || 'This page';
				}
			}
		});

		return () => {
			window.removeEventListener('resize', syncLayout);
			observer?.disconnect();
		};
	});

	// Cleanup
	onDestroy(async () => {
		stopHostBridge?.();
		stopHostBridge = null;
		await coordinator.cleanup();
	});

	// Transient overlays belong to the page that raised them, so a tab switch
	// dismisses them rather than leaving a menu pointing at content that is no
	// longer on screen. Dialogs and permissions are queued per tab instead.
	let lastOverlayTabId: string | null = null;
	$effect(() => {
		if (sessionId === lastOverlayTabId) return;
		lastOverlayTabId = sessionId;
		currentSelectInfo = null;
		currentContextMenuInfo = null;
		currentNativePicker = null;
		// A picker is choosing something on the page that was on screen.
		untrack(() => screenshots.cancelSelection());
	});

	/** Bounds are only read when a popup opens, so refreshing then is enough. */
	function refreshPanelBounds() {
		panelBounds = panelElement?.getBoundingClientRect() ?? null;
	}

	// Watch for project changes and reload sessions.
	//
	// Bail while the preview dock is still hydrating: the singleton tabManager is
	// mid clear/restore/load during that window and adopting it now would race
	// with the dock — observed as a spurious "New Tab" or duplicated/cross-
	// project tabs once load() completes. Keying this on the dock's own loading
	// state rather than the switch barrier matters: the barrier now drops as soon
	// as the workspace is structurally correct, well before load() has finished.
	let previousProjectId = '';
	let initialRecoveryDone = false;
	$effect(() => {
		const currentProjectId = projectId;
		if (appState.isSwitching || isPanelLoading('preview')) return;

		// Initial recovery - trigger when projectId first becomes available after mount
		if (!initialRecoveryDone && currentProjectId && previousProjectId === '') {
			debug.log('preview', `🔄 Initial project loaded: ${currentProjectId}, adopting recovered tabs`);
			previousProjectId = currentProjectId;
			initialRecoveryDone = true;
			coordinator.switchProject();
			return;
		}

		// Project changed - switch to new project
		if (currentProjectId && currentProjectId !== previousProjectId && previousProjectId !== '') {
			debug.log('preview', `🔄 Project changed: ${previousProjectId} → ${currentProjectId}`);
			previousProjectId = currentProjectId;
			coordinator.switchProject();
		}
	});

	/**
	 * Address-bar ownership.
	 *
	 * The sync effect below re-runs on *any* tab mutation — a console line, a
	 * stream flag — because `updateTab` replaces the tab object. Writing
	 * `urlInput` unconditionally therefore wiped whatever was being typed, and
	 * clearing the field brought the old URL straight back. So the field is only
	 * refilled when the tab's URL genuinely changed, and never while the user has
	 * the address bar focused.
	 */
	let lastSyncedUrl = $state<string | null>(null);
	let lastSyncedTabId = $state<string | null>(null);
	let isEditingAddress = $state(false);

	// Sync state from active tab
	$effect(() => {
		const tab = activeTab;
		if (tab) {
			url = tab.url;

			// A tab switch always adopts the new tab's URL: a half-typed address
			// belongs to the tab it was typed in.
			const switchedTab = tab.id !== lastSyncedTabId;
			if (switchedTab || tab.url !== lastSyncedUrl) {
				lastSyncedTabId = tab.id;
				lastSyncedUrl = tab.url;
				if (switchedTab || !isEditingAddress) urlInput = tab.url;
			}
			sessionId = tab.sessionId;
			sessionInfo = tab.sessionInfo;
			isConnected = tab.isConnected;
			isStreamReady = tab.isStreamReady;
			isLoading = tab.isLoading;
			isLaunchingBrowser = tab.isLaunchingBrowser;
			loadStopped = tab.loadStopped;
			isNavigating = tab.isNavigating;
			errorMessage = tab.errorMessage;
			deviceSize = tab.deviceSize;
			rotation = tab.rotation;
			viewport = tab.viewport;
			deviceModel = tab.deviceModel;
			consoleLogs = tab.consoleLogs;
			canGoBack = tab.canGoBack;
			canGoForward = tab.canGoForward;
			// `canvasAPI` is deliberately not adopted from the tab. There is one
			// Canvas behind every tab and it publishes its API once per mount, so
			// a per-tab copy could only ever be the same object — or, once that
			// Canvas had unmounted and remounted, a stale one whose element is
			// gone. Adopting that stale copy left every page→screen projection
			// answering "no geometry" for good: no agent cursor, no select popup,
			// no picker, until the panel was rebuilt.
			previewDimensions = tab.previewDimensions || { scale: 1 };

			// Setup canvas after tab switch
			if (canvasAPI && canvasAPI.setupCanvas) {
				setTimeout(() => {
					canvasAPI.setupCanvas();
				}, 50);
			}
		}
	});

	// Watch for URL changes from parent (e.g., MCP integration)
	let previousUrl = '';
	$effect(() => {
		if (!url || url === previousUrl) return;
		// Ignore browser-internal error pages (e.g. DNS failure) — they are not real URLs
		// and should never trigger a new navigation attempt.
		if (url.startsWith('chrome-error://') || url.startsWith('chrome://')) {
			previousUrl = url;
			return;
		}
		if (mcpLaunchInProgress) {
			previousUrl = url;
			urlInput = url;
			return;
		}

		debug.log('preview', `📝 URL changed from parent: ${previousUrl} → ${url}`);
		previousUrl = url;
		urlInput = url;

		if (activeTabId) {
			const tab = activeTab;
			if (tab) {
				// Prevent duplicate launches - check if already launching or has session for this URL
				if (tab.isLaunchingBrowser) {
					debug.log('preview', `⏭️ Skipping launch - already launching browser for ${activeTabId}`);
					return;
				}

				// If URL hasn't changed from tab's URL, don't re-launch
				if (tab.url === url && tab.sessionId) {
					debug.log('preview', `⏭️ Skipping launch - URL unchanged and session exists`);
					return;
				}

				tabManager.updateTab(activeTabId, {
					url: url,
					errorMessage: null
				});

				if (tab.sessionId) {
					coordinator.navigateBrowserForTab(activeTabId, url);
				} else {
					coordinator.launchBrowserForTab(activeTabId, url);
				}
			}
		} else {
			coordinator.createNewTab(url);
		}
	});

	/**
	 * Adopt an address that has no browser behind it.
	 *
	 * A tab whose `url` is set but whose `sessionId` is not renders no Canvas at
	 * all — the device frame is empty and the solid overlay covers it — so no
	 * stream, and therefore no stream watchdog, ever exists to notice. The panel
	 * sits on "Loading preview…" for good while every other tab is fine, and the
	 * backend tab the agent is driving is a different one.
	 *
	 * The URL watcher above cannot close this, because it only fires when the
	 * address *changes*: a blank slot rebuilt from the workspace snapshot, or a
	 * switch to a tab whose address happens to equal the one already seen, both
	 * arrive with `url === previousUrl` and are skipped. This looks at the tab's
	 * own state instead, so it is true whenever it is true.
	 *
	 * `errorMessage` is part of the guard on purpose — a launch that failed is
	 * reported to the user and must not be retried in a loop by an effect that
	 * re-runs on every field of the tab. `loadStopped` is there for the same
	 * reason and a sharper one: a stopped tab looks exactly like one that needs
	 * launching, so without it this effect would restart the load the user just
	 * stopped, for as long as they kept stopping it.
	 */
	$effect(() => {
		const tab = activeTab;
		if (!tab || !tab.url) return;
		if (tab.sessionId || tab.isLaunchingBrowser || tab.errorMessage) return;
		if (tab.loadStopped) return;
		if (mcpLaunchInProgress) return;
		if (tab.url.startsWith('chrome-error://') || tab.url.startsWith('chrome://')) return;

		debug.log('preview', `🩹 Tab ${tab.id} has a URL but no session — launching for it`);
		previousUrl = tab.url;
		coordinator.launchBrowserForTab(tab.id, tab.url);
	});

	// Store previewDimensions in active tab. (canvasAPI is not stored: see the
	// note where the tab state is adopted.)
	$effect(() => {
		if (activeTabId && activeTab) {
			if (previewDimensions && JSON.stringify(activeTab.previewDimensions) !== JSON.stringify(previewDimensions)) {
				tabManager.updateTab(activeTabId, { previewDimensions });
			}
		}
	});

	// Sync isStreamReady back to active tab
	$effect(() => {
		if (activeTabId && activeTab && activeTab.isStreamReady !== isStreamReady) {
			tabManager.updateTab(activeTabId, { isStreamReady });
		}
	});

	// Sync isNavigating back to active tab (Canvas resets this on first frame after navigation)
	$effect(() => {
		if (activeTabId && activeTab && activeTab.isNavigating !== isNavigating) {
			tabManager.updateTab(activeTabId, { isNavigating });
		}
	});

	// Watch scale changes and send to backend.
	// Capture resolution follows the displayed size, so a resize needs the new
	// metrics — but not a capture restart, which is what sendScaleUpdate does
	// and is reserved for recovering a stuck stream.
	let lastSentScale = 1;
	$effect(() => {
		const currentScale = previewDimensions?.scale || 1;
		if (currentScale !== lastSentScale && sessionId && isStreamReady) {
			debug.log('preview', `📐 Scale changed to ${currentScale}, sending to backend`);
			setDisplayScale(currentScale);
			canvasAPI?.sendDisplayMetrics?.();
			lastSentScale = currentScale;
		}
	});

	/**
	 * Whether `candidate` already carries an explicit scheme Puppeteer can
	 * navigate to as-is.
	 *
	 * A blank tab's URL is literally the string "about:blank" — checking only
	 * for http(s)/file left it unrecognised, so it got "http://" prepended
	 * into "http://about:blank", which CDP correctly refuses as an invalid
	 * URL. This isn't a generic `scheme:` sniff on purpose: that would also
	 * match "localhost:3000", which needs the prefix, not to be mistaken for
	 * a `localhost:` scheme.
	 */
	function hasUrlScheme(candidate: string): boolean {
		return /^(https?|file|about|data|blob|chrome|chrome-error|view-source|mailto):/i.test(candidate);
	}

	// Initialize URL input
	$effect(() => {
		if (url && !hasUrlScheme(url)) {
			url = 'http://' + url;
		}
		if (url && !urlInput) {
			urlInput = url;
		}
	});

	// URL handling functions
	function handleGoClick() {
		if (!urlInput.trim()) return;

		let processedUrl = urlInput.trim();
		if (!hasUrlScheme(processedUrl)) {
			processedUrl = 'http://' + processedUrl;
		}

		if (!activeTabId) {
			coordinator.createNewTab(processedUrl);
		} else {
			const tab = activeTab;
			if (tab) {
				tabManager.updateTab(activeTabId, {
					url: processedUrl,
					errorMessage: null
				});

				if (tab.sessionId) {
					coordinator.navigateBrowserForTab(activeTabId, processedUrl);
				} else {
					coordinator.launchBrowserForTab(activeTabId, processedUrl);
				}
			}
		}
	}

	function refreshPreview() {
		if (!activeTabId) return;

		const tab = activeTab;
		if (!tab?.url) return;

		// A stopped tab has an address and no session, so there is nothing to
		// navigate — Reload has to start it, which is also the only way back
		// from a Stop.
		if (tab.sessionId) {
			coordinator.navigateBrowserForTab(activeTabId, tab.url);
		} else {
			coordinator.launchBrowserForTab(activeTabId, tab.url);
		}
	}

	/**
	 * Stop loading.
	 *
	 * Two different things can be in flight, and the button has to answer
	 * whichever it is. A tab with a session stops its own page. A tab still
	 * launching has no page to address yet — the backend is mid-navigation and
	 * will not report the tab until it finishes — so the launch is cancelled by
	 * name instead.
	 *
	 * `isLaunchingBrowser` is deliberately left alone. Clearing it used to make
	 * the button feel instant while the launch carried on regardless, and it
	 * also unlinked the slot from the tab the backend was about to deliver: the
	 * tab then arrived as a *second* tab on the same URL, seconds after the
	 * user had asked for the load to stop. The flag now clears when the launch
	 * actually returns, which the cancel makes prompt.
	 */
	function stopLoading() {
		if (!activeTabId) return;

		const tab = activeTab;

		if (tab?.launchId) {
			void cancelBrowserLaunch(tab.launchId);
		}

		if (tab?.sessionId) {
			coordinator.sendInteraction({ type: 'stop' });
		}

		tabManager.updateTab(activeTabId, {
			isLoading: false,
			isNavigating: false,
			// Only for a tab that has no page yet. Stopping a navigation inside
			// a live session leaves the page it was on, which is a perfectly
			// good preview and needs no special state.
			loadStopped: !tab?.sessionId
		});
		isLoading = false;
		isNavigating = false;
		isReconnecting = false;
	}

	async function navigateHistory(direction: 'back' | 'forward') {
		const tab = activeTab;
		if (!tab?.sessionId) return;

		// Optimistic: the arrow greys out immediately, then the authoritative
		// state arrives with the tab-meta push once the entry commits.
		if (activeTabId) {
			tabManager.updateTab(activeTabId, { isNavigating: true });
		}
		await goHistory(direction, tab.sessionId);
	}

	function handleDialogResponse(accept: boolean, promptText?: string) {
		const dialog = currentDialog;
		if (!dialog) return;

		// The overlay is dismissed by the resulting `onDialogClose`, which is the
		// same path every other viewer of this tab takes.
		nativeUIHandler.respondToDialog(dialog, accept, promptText);
	}

	function handlePermissionAllow(request: PendingPermission) {
		dequeuePermission(request);

		if (request.kind === 'file-pick') {
			if (!filePickerElement) return;
			// Reset first: re-picking the same file fires no change event otherwise.
			filePickerElement.value = '';
			filePickerElement.multiple = !!request.payload?.multiple;
			filePickerElement.click();
			return;
		}

		// Not awaited: the device API must run inside this click's task so Safari
		// still counts it as user-initiated.
		void previewHostBridge.approve(request);
	}

	function handlePermissionDeny(request: PendingPermission) {
		dequeuePermission(request);

		if (request.kind === 'file-pick') {
			pendingFilePick = null;
			// The page is blocked on an answer; an empty selection is how a
			// cancelled chooser is reported.
			void previewHostBridge.submitFiles(request, []);
			return;
		}

		previewHostBridge.deny(request);
	}

	function handleFilesPicked(event: Event) {
		const request = pendingFilePick;
		pendingFilePick = null;
		if (!request) return;

		const input = event.currentTarget as HTMLInputElement;
		void previewHostBridge.submitFiles(request, Array.from(input.files ?? []));
		input.value = '';
	}

	/**
	 * Seed the panel from the backend's buffer the first time it is opened.
	 *
	 * Live messages only start arriving once the panel mounts its listeners, so
	 * anything the page logged during load would otherwise be missing from the
	 * one view where it matters most.
	 */
	const seededConsoleTabs = new Set<string>();

	$effect(() => {
		if (!isConsoleOpen || !activeTabId || !sessionId) return;
		if (seededConsoleTabs.has(sessionId)) return;

		const tabId = activeTabId;
		const seedFor = sessionId;
		seededConsoleTabs.add(seedFor);

		void browserConsoleService
			.getConsoleLogs(seedFor)
			.then((logs) => {
				const tab = tabManager.getTab(tabId);
				if (!tab || logs.length === 0) return;

				// Merge rather than replace: live messages may already have landed
				// while this request was in flight.
				const known = new Set((tab.consoleLogs ?? []).map((entry) => entry.id));
				const missing = logs.filter((entry) => !known.has(entry.id));
				if (missing.length === 0) return;

				tabManager.updateTab(tabId, {
					consoleLogs: [...missing, ...(tab.consoleLogs ?? [])].sort((a, b) => a.timestamp - b.timestamp)
				});
			})
			.catch(() => {
				// Backend buffer unavailable — the live stream still fills the panel.
				seededConsoleTabs.delete(seedFor);
			});
	});

	async function clearConsole() {
		if (activeTabId) tabManager.updateTab(activeTabId, { consoleLogs: [] });
		try {
			await browserConsoleService.clearConsoleLogs(sessionId ?? '');
		} catch {
			// The local view is already cleared; a failed backend clear only means
			// its buffer keeps older entries, which no longer surface anywhere.
		}
	}

	async function executeConsoleCommand(commandText: string) {
		try {
			await browserConsoleService.executeConsoleCommand(sessionId ?? '', commandText);
		} catch (error) {
			debug.error('preview', 'Console command failed:', error);
		}
	}

	// ── Close all tabs ────────────────────────────────────────────────────────

	let showCloseAllConfirm = $state(false);

	/** Agent-driven tabs survive: closing one mid-run would fail the automation. */
	function closableTabIds(): string[] {
		const controlled = mcpHandler.getControlledTabIds();
		return tabs.filter((tab) => !controlled.has(tab.id)).map((tab) => tab.id);
	}

	const closeAllMessage = $derived.by(() => {
		const controlled = mcpHandler.getControlledTabIds();
		const closable = tabs.filter((tab) => !controlled.has(tab.id)).length;
		const locked = tabs.length - closable;

		if (locked > 0) {
			return `Close ${closable} tabs? ${locked} controlled by an agent will stay open.`;
		}
		return `Close all ${closable} tabs?`;
	});

	function requestCloseAllTabs() {
		if (closableTabIds().length === 0) return;
		showCloseAllConfirm = true;
	}

	function closeAllTabs() {
		showCloseAllConfirm = false;
		// Snapshot first: closing mutates the tab list this is derived from.
		for (const tabId of closableTabIds()) {
			coordinator.closeTab(tabId);
		}
	}

	function handleCanvasInteraction(action: any) {
		const tab = activeTab;
		if (tab && tab.sessionId) {
			coordinator.sendInteraction(action);
		}
	}

	function transformBrowserToDisplayCoordinates(browserX: number, browserY: number): { x: number, y: number } | null {
		// The canvas owns this conversion: it is the only place that knows both
		// where the frame is painted (the canvas is `object-contain`, so it is
		// letterboxed whenever the aspect ratios differ) and that the page's
		// coordinate space is the emulated viewport rather than the adaptive
		// capture bitmap. Re-deriving it here is how these overlays drifted away
		// from the element they were anchored to.
		try {
			return canvasAPI?.pageToScreen?.(browserX, browserY) ?? null;
		} catch (e) {
			return null;
		}
	}

	async function handleSelectOption(selectedIndex: number) {
		if (!currentSelectInfo) return;
		await nativeUIHandler.respondSelectOption(currentSelectInfo, selectedIndex);
		currentSelectInfo = null;
	}

	function closeSelectDropdown() {
		currentSelectInfo = null;
	}

	async function handleContextMenuItem(itemId: string) {
		if (!currentContextMenuInfo) return;
		const menuInfo = currentContextMenuInfo;
		currentContextMenuInfo = null;
		// Screenshot entries are carried out here — before anything is awaited,
		// so a copy still counts as part of the click. The backend is told too,
		// which is what closes the menu on its side.
		screenshots.runContextMenuItem(itemId, { x: menuInfo.x, y: menuInfo.y });
		await nativeUIHandler.respondContextMenuItem(menuInfo, itemId);
	}

	function closeContextMenu() {
		currentContextMenuInfo = null;
	}

	function isCurrentTabMcpControlled(): boolean {
		return mcpHandler.isCurrentTabMcpControlled();
	}

	/**
	 * Leave a page full screen from outside the page.
	 *
	 * The only way out, now that the shim no longer draws one of its own inside
	 * the page. It is also the one that works in the case the in-page hint never
	 * could: a fullscreen Chrome granted from its own C++ that the shim never
	 * saw, which used to leave the preview zoomed and cropped with nothing to
	 * press.
	 */
	async function exitPageFullscreen() {
		const tab = activeTab;
		if (!tab?.sessionId) return;
		try {
			await ws.http('preview:browser-exit-fullscreen', { tabId: tab.sessionId }, 10000);
		} catch (error) {
			debug.warn('preview', 'Failed to exit page full screen:', error);
		}
	}

	/**
	 * Tell the interaction layer which tab this viewer is on.
	 *
	 * Every gesture carries it, so input lands on the tab the person is looking
	 * at rather than on whatever the project last called "active" — which, with
	 * two people in one project, is whatever the other one clicked most
	 * recently.
	 */
	$effect(() => {
		setInteractionTabId(sessionId);
	});

	// Nothing to re-point on a tab switch: `mcpCursorPage` is derived from the
	// store, keyed by the shown tab's backend id, so it already answers for
	// whichever tab is on screen. The effect that used to live here copied one
	// position across at switch time and then let the panel's own copy drift —
	// which is what made switching onto a tab an agent was driving show a
	// pointer that clicked but never moved.

	// Stream message handling
	$effect(() => {
		if (activeTabId && sessionId) {
			// Message handling is done via coordinator
		}
	});

	// Expose methods for parent (PreviewPanel)
	export const browserActions = {
		getTouchMode: () => touchMode,
		setTouchMode: (mode: 'scroll' | 'cursor') => { touchMode = mode; },
		changeDeviceSize: (size: DeviceSize) => {
			coordinator.changeDeviceSize(size, previewDimensions?.scale);
		},
		setViewportSize: (size: DeviceSize, value: ViewportSize) => {
			coordinator.setViewportSize(size, value, previewDimensions?.scale);
		},
		selectDeviceModel: (size: DeviceSize, model: string) => {
			coordinator.selectDeviceModel(size, model, previewDimensions?.scale);
		},
		toggleRotation: () => {
			coordinator.toggleRotation(previewDimensions?.scale);
		},
		getSessionInfo: () => sessionInfo,
		getIsStreamReady: () => isStreamReady,
		getErrorMessage: () => errorMessage,
		getIsMcpControlled: () => isCurrentTabMcpControlled()
	};
</script>

{#if isOpen && mode === 'split'}
	<div
		bind:this={panelElement}
		class="h-full flex flex-col theme-transition bg-slate-50 dark:bg-slate-900 dot-pattern"
		in:fly={{ x: 300, duration: 300, easing: cubicOut }}
		out:fly={{ x: 300, duration: 250, easing: cubicOut }}
	>
		<!-- Preview Toolbar -->
		<Toolbar
			bind:this={toolbarRef}
			bind:url
			bind:urlInput
			bind:isLoading
			bind:isLaunchingBrowser
			bind:isNavigating
			bind:isReconnecting
			bind:sessionId
			bind:sessionInfo
			bind:isConnected
			bind:isStreamReady
			bind:errorMessage
			{isConsoleOpen}
			{consoleIssueCount}
			{canGoBack}
			{canGoForward}
			{isMobile}
			showKeyboardToggle={!!canvasAPI?.supportsKeyboardToggle?.()}
			{tabs}
			{activeTabId}
			mcpControlledTabIds={mcpHandler.getControlledTabIds()}
			mcpFocusedTabIds={mcpHandler.getFocusedTabIds()}
			{sleepingTabIds}
			onOpenBrowsingData={() => (isBrowsingDataOpen = true)}
			onOpenDiagnostics={() => (isDiagnosticsOpen = true)}
			screenshotBusy={screenshots.busy}
			screenshotFullPageAvailable={screenshots.fullPageAvailable}
			{screenshotFrameAvailable}
			hasOpenChat={hasOpenChat()}
			onScreenshotAction={screenshots.runMenuAction}
			onGoClick={handleGoClick}
			onRefresh={refreshPreview}
			onStop={stopLoading}
			onBack={() => navigateHistory('back')}
			onForward={() => navigateHistory('forward')}
			onOpenInExternalBrowser={() => {}}
			onToggleConsole={() => (isConsoleOpen = !isConsoleOpen)}
			onToggleKeyboard={() => {
				if (canvasAPI?.isKeyboardActive?.()) canvasAPI.closeKeyboard();
				else canvasAPI?.openKeyboard?.();
			}}
			onUrlInput={() => {}}
			onAddressFocusChange={(focused: boolean) => (isEditingAddress = focused)}
			onUrlKeydown={() => {}}
			onSwitchTab={(tabId: string) => coordinator.switchToTab(tabId)}
			onCloseTab={(tabId: string) => coordinator.closeTab(tabId)}
			onReorderTab={(tabId: string, targetTabId: string) => tabManager.reorderTab(tabId, targetTabId)}
			onNewTab={() => coordinator.createNewTab()}
			onCloseAllTabs={requestCloseAllTabs}
		/>

		<!--
			Preview + console. The console docks below or beside, so the axis of
			this row flips with it rather than the console being repositioned.
		-->
		<div class="flex min-h-0 flex-1 {consoleDock === 'right' && isConsoleOpen ? 'flex-row' : 'flex-col'}">
		<div class="relative flex min-h-0 min-w-0 flex-1">
			<Container
				projectId={projectId}
				bind:url
				bind:isLoading
				bind:isLaunchingBrowser
				bind:isNavigating
				bind:isReconnecting
				bind:deviceSize
				bind:rotation
				viewport={resolveViewport(deviceSize as DeviceSize, rotation as Rotation, viewport)}
				{deviceModel}
				pageColors={getPageColors(sessionId)}
				{showFrame}
				{zoom}
				onResizeViewport={(size: ViewportSize) => coordinator.setViewportSize(deviceSize as DeviceSize, size, previewDimensions?.scale)}
				bind:sessionId
				bind:sessionInfo
				bind:isConnected
				bind:isStreamReady
				bind:hasPaintedContent
				bind:errorMessage
				bind:virtualCursor
				{mcpCursorPage}
				bind:canvasAPI
				bind:previewDimensions
				bind:touchMode
				isMcpControlled={isCurrentTabMcpControlled()}
				isMcpFocused={mcpHandler.isCurrentTabMcpFocused()}
				mcpActivity={getMcpActivity(sessionId) ?? ''}
				isPageFullscreen={isBackendTabFullscreen(sessionId)}
				onExitFullscreen={exitPageFullscreen}
				onInteraction={handleCanvasInteraction}
				{loadStopped}
				onRetry={handleGoClick}
				screenshotFlashAt={screenshotShutter?.flashedAt ?? 0}
				capturingFullPage={screenshotShutter?.capturingFullPage ?? false}
				screenshotSelectMode={screenshots.selectMode}
				onScreenshotSelect={screenshots.completeSelection}
				onScreenshotSelectCancel={screenshots.cancelSelection}
			/>

			<!-- Page-owned prompts. Anchored to the preview area rather than the
			     app so they read as coming from the page, like a browser's own. -->
			<PermissionPrompt
				request={pendingPermission}
				onAllow={handlePermissionAllow}
				onDeny={handlePermissionDeny}
			/>

			<DialogOverlay
				dialog={currentDialog}
				origin={(() => {
					try {
						return new URL(url).origin;
					} catch {
						return '';
					}
				})()}
				onRespond={handleDialogResponse}
			/>
		</div>

		{#if isConsoleOpen}
			<ConsolePanel
				logs={consoleLogs}
				{isMobile}
				{panelWidth}
				bind:dock={consoleDock}
				bind:height={consoleHeight}
				bind:width={consoleWidth}
				onClose={() => (isConsoleOpen = false)}
				onClear={clearConsole}
				onExecute={executeConsoleCommand}
			/>
		{/if}
		</div>

		<!-- Native UI Overlays -->
		<SelectDropdown
			selectInfo={currentSelectInfo}
			scale={previewDimensions?.scale ?? 1}
			bounds={panelBounds}
			onSelect={handleSelectOption}
			onClose={closeSelectDropdown}
		/>

		<NativePicker
			picker={currentNativePicker}
			onCommit={(value: string) => {
				if (currentNativePicker) nativeUIHandler.respondNativePicker(currentNativePicker, value);
			}}
			onClose={() => (currentNativePicker = null)}
		/>

		<ContextMenu
			menuInfo={currentContextMenuInfo}
			scale={previewDimensions?.scale ?? 1}
			bounds={panelBounds}
			onSelectItem={handleContextMenuItem}
			onClose={closeContextMenu}
		/>

		<!-- Closing several tabs at once is worth a beat of confirmation. -->
		<Dialog
			bind:isOpen={showCloseAllConfirm}
			onClose={() => (showCloseAllConfirm = false)}
			type="warning"
			title="Close all tabs"
			message={closeAllMessage}
			confirmText="Close tabs"
			onConfirm={closeAllTabs}
		/>

		<!--
			File picker for intercepted `<input type="file">` in the page. Opened
			programmatically from the host bridge so the viewer chooses from their
			own filesystem — the headless browser has nothing worth picking.
		-->
		<input
			bind:this={filePickerElement}
			type="file"
			class="hidden"
			onchange={handleFilesPicked}
			oncancel={() => {
				const request = pendingFilePick;
				pendingFilePick = null;
				// The page is blocked on an answer; an empty selection is how a
				// cancelled chooser is reported.
				if (request) void previewHostBridge.submitFiles(request, []);
			}}
		/>
	</div>
{/if}

<!-- Outside the panel's {#if}: closing the preview while the panel is open
     should not strand a half-finished clear. -->
<BrowsingDataModal bind:isOpen={isBrowsingDataOpen} />
<DiagnosticsModal bind:isOpen={isDiagnosticsOpen} />
<ScreenshotEditor
	images={screenshots.editorImages}
	pageColors={getPageColors(sessionId)}
	onDeliver={screenshots.deliverFromEditor}
	onClose={screenshots.closeEditor}
/>

<style>
	/* Dot Pattern Background */
	.dot-pattern {
		background: center center / 1.5rem repeat transparent;
		/* Light mode: darker dots */
		background-image: url("data:image/svg+xml;charset=utf-8,%3Csvg%20width%3D'30'%20height%3D'30'%20fill%3D'none'%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%3E%3Cpath%20d%3D'M1.227%200c.687%200%201.227.54%201.227%201.227s-.54%201.227-1.227%201.227S0%201.914%200%201.227.54%200%201.227%200z'%20fill%3D'rgba(0%2C0%2C0%2C0.25)'%2F%3E%3C%2Fsvg%3E");
	}

	/* Dark mode: lighter dots */
	:global(.dark) .dot-pattern {
		background-image: url("data:image/svg+xml;charset=utf-8,%3Csvg%20width%3D'30'%20height%3D'30'%20fill%3D'none'%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%3E%3Cpath%20d%3D'M1.227%200c.687%200%201.227.54%201.227%201.227s-.54%201.227-1.227%201.227S0%201.914%200%201.227.54%200%201.227%200z'%20fill%3D'rgba(255%2C255%2C255%2C0.15)'%2F%3E%3C%2Fsvg%3E");
	}
</style>
