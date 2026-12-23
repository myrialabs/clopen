/**
 * Files Store
 * File explorer state management
 */

import type { FileNode } from '$shared/types/filesystem';

interface FileState {
	files: FileNode[];
	selectedFile: FileNode | null;
	expandedFolders: Set<string>;
	isLoading: boolean;
	error: string | null;
	revealRequest: string | null;
	/** Line to put the cursor on once the revealed file is open. */
	revealLine: number | null;
	/** Asked for an untitled tab; the Files panel opens it once its tabs are restored. */
	untitledRequested: boolean;
}

// File state using Svelte 5 runes
export const fileState = $state<FileState>({
	files: [],
	selectedFile: null,
	expandedFolders: new Set<string>(),
	isLoading: false,
	error: null,
	revealRequest: null,
	revealLine: null,
	untitledRequested: false
});

// ========================================
// FILE MANAGEMENT
// ========================================

export function setFiles(files: FileNode[]) {
	fileState.files = files;
}

export function setSelectedFile(file: FileNode | null) {
	fileState.selectedFile = file;
}

export function toggleFolderExpansion(folderPath: string) {
	if (fileState.expandedFolders.has(folderPath)) {
		fileState.expandedFolders.delete(folderPath);
	} else {
		fileState.expandedFolders.add(folderPath);
	}
}

export function expandFolder(folderPath: string) {
	fileState.expandedFolders.add(folderPath);
}

export function collapseFolder(folderPath: string) {
	fileState.expandedFolders.delete(folderPath);
}

export function collapseAllFolders() {
	fileState.expandedFolders = new Set();
}

// Signal-based collapse: increment to trigger collapse all in FilesPanel
export const collapseAllTrigger = $state({ count: 0 });
export function triggerCollapseAll() {
	collapseAllTrigger.count++;
}

export function clearFiles() {
	fileState.files = [];
	fileState.selectedFile = null;
	fileState.expandedFolders.clear();
}

// ========================================
// STATE MANAGEMENT
// ========================================

export function setLoading(loading: boolean) {
	fileState.isLoading = loading;
}

export function setError(error: string | null) {
	fileState.error = error;
}

export function clearError() {
	fileState.error = null;
}

// ========================================
// FILE REVEAL
// ========================================

export function requestRevealFile(filePath: string, line?: number) {
	fileState.revealLine = line ?? null;
	fileState.revealRequest = filePath;
}

export function clearRevealRequest() {
	fileState.revealRequest = null;
	fileState.revealLine = null;
}