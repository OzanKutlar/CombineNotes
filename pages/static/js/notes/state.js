/**
 * Central workspace state for CombineNotes.
 * Manages vault files, open tabs, dirty buffers, navigation history, and preferences.
 */

export const state = {
    vaultPath: '',
    vaultName: 'Vault',
    recentVaults: [],
    tree: [],
    files: [],
    openTabs: [],
    activePath: '',
    notes: new Map(), // path -> { path, name, stem, content, savedContent, mtime, dirty }
    collapsedFolders: new Set(),
    viewMode: 'split', // 'edit' | 'split' | 'read'
    theme: 'dark',
    history: [],
    historyIndex: -1,
    leftSidebarOpen: true,
    rightSidebarOpen: true,
    activeLeftPanel: 'files',
    activeInspectorTab: 'outline',
    treeFilter: ''
};

const MAX_HISTORY = 100;

export function getActiveNote() {
    return state.activePath ? (state.notes.get(state.activePath) || null) : null;
}

export function resolveTargetLocally(target) {
    const cleaned = String(target || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!cleaned) return null;
    const files = state.files;
    for (let i = 0; i < files.length; i++) {
        const p = files[i].path.toLowerCase();
        const noExt = p.replace(/\.(?:md|markdown|txt)$/i, '');
        if (p === cleaned || noExt === cleaned) return files[i].path;
    }
    const stemQuery = cleaned.split('/').pop().replace(/\.md$/i, '');
    for (let i = 0; i < files.length; i++) {
        if (files[i].stem.toLowerCase() === stemQuery) return files[i].path;
    }
    return null;
}

export function pushHistory(path) {
    if (!path) return;
    if (state.history[state.historyIndex] === path) return;
    state.history = state.history.slice(0, state.historyIndex + 1);
    state.history.push(path);
    if (state.history.length > MAX_HISTORY) {
        state.history = state.history.slice(state.history.length - MAX_HISTORY);
    }
    state.historyIndex = state.history.length - 1;
}

export function canGoBack() {
    return state.historyIndex > 0;
}

export function canGoForward() {
    return state.historyIndex >= 0 && state.historyIndex < state.history.length - 1;
}

export function countTextStats(text) {
    const str = String(text || '');
    const trimmed = str.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const chars = str.length;
    const lines = str ? str.split('\n').length : 0;
    const readMin = Math.max(1, Math.round(words / 220));
    return { words, chars, lines, readMin };
}
