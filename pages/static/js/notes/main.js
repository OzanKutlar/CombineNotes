/**
 * CombineNotes frontend entry point (100% offline).
 */

import { renderIcons, iconSvg } from '../icons.js';
import { wireCodeBlocks } from '../codeblock.js';
import { callBridge, onBlockedExternalLink } from './bridge.js';
import { applyTheme, cycleTheme, getThemeInfo } from './theme.js';
import { renderObsidianNote, slugifyHeading } from './obsidianMarkdown.js';
import {
    state,
    getActiveNote,
    resolveTargetLocally,
    pushHistory,
    canGoBack,
    canGoForward,
    countTextStats
} from './state.js';
import {
    showToast,
    showBlockedLinkToast,
    openDialog,
    closeDialog,
    isDialogOpen,
    wireDialogModal,
    openQuickSwitcher,
    closeQuickSwitcher,
    isQuickSwitcherOpen,
    wireQuickSwitcher
} from './modals.js';
import {
    wireExplorer,
    renderFileTree,
    collapseAllFolders,
    promptCreateNote,
    refreshTags,
    closeContextMenu
} from './explorer.js';
import { wireEditor, jumpEditorToLine, hideWikilinkSuggest } from './editor.js';
import { wireInspector, renderOutline, refreshLinksInspector, focusHeadingBySlug } from './inspector.js';
import { wireGraphModal, openGraphModal, closeGraphModal, isGraphOpen } from './graph.js';

const AUTOSAVE_MS = 850;
const PREVIEW_DEBOUNCE_MS = 90;
const TAB_CLOSE_ANIM_MS = 155;
const SAVE_FLASH_MS = 720;
const REFRESH_SPIN_MS = 540;

let autosaveTimer = null;
let previewTimer = null;
let saveFlashTimer = null;
let refreshSpinTimer = null;
let lastRenderedActivePath = '';
let knownTabPaths = new Set();
const closingTabPaths = new Set();

function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function restartAnimClass(el, className) {
    if (!el || prefersReducedMotion()) return;
    el.classList.remove(className);
    void el.offsetWidth;
    el.classList.add(className);
}

function flashSaveSuccess() {
    const saveBtn = document.getElementById('btn-save-note');
    const saveStatus = document.getElementById('status-save-state');
    clearTimeout(saveFlashTimer);
    if (saveBtn) saveBtn.classList.add('tool-btn-saved');
    if (saveStatus) saveStatus.classList.add('status-saved-flash');
    saveFlashTimer = setTimeout(() => {
        if (saveBtn) saveBtn.classList.remove('tool-btn-saved');
        if (saveStatus) saveStatus.classList.remove('status-saved-flash');
    }, SAVE_FLASH_MS);
}

function spinRefreshButton() {
    const btn = document.getElementById('btn-refresh-tree');
    if (!btn || prefersReducedMotion()) return;
    clearTimeout(refreshSpinTimer);
    btn.classList.remove('icon-spin');
    void btn.offsetWidth;
    btn.classList.add('icon-spin');
    refreshSpinTimer = setTimeout(() => btn.classList.remove('icon-spin'), REFRESH_SPIN_MS);
}

function updateWindowTitle() {
    const note = getActiveNote();
    if (!note) {
        document.title = state.vaultName + ' — CombineNotes (Offline)';
        return;
    }
    const dirtyMark = note.dirty ? '* ' : '';
    document.title = dirtyMark + note.stem + ' — ' + state.vaultName + ' (Offline)';
}

function updateStatusBar() {
    const note = getActiveNote();
    const countsEl = document.getElementById('status-counts');
    const saveEl = document.getElementById('status-save-state');
    const vaultEl = document.getElementById('status-vault-path');
    const themeEl = document.getElementById('status-theme-label');

    vaultEl.textContent = state.vaultPath;
    themeEl.textContent = getThemeInfo(state.theme).label;
    if (!note) {
        countsEl.textContent = state.files.length + ' notes';
        saveEl.textContent = 'Ready';
        return;
    }
    const stats = countTextStats(note.content);
    countsEl.textContent = stats.words.toLocaleString() + ' words · ' + stats.lines + ' lines · ~' + stats.readMin + ' min read';
    saveEl.textContent = note.dirty ? 'Unsaved changes' : 'Saved';
}

function renderTabs() {
    const strip = document.getElementById('tabs-strip');
    const nextKnown = new Set();
    let activeTabEl = null;
    strip.innerHTML = '';
    state.openTabs.forEach(path => {
        nextKnown.add(path);
        const note = state.notes.get(path);
        const isActive = path === state.activePath;
        const isNew = knownTabPaths.size > 0 && !knownTabPaths.has(path);
        const tab = document.createElement('div');
        tab.className = 'note-tab' + (isActive ? ' note-tab-active' : '') + (isNew ? ' note-tab-enter' : '');
        tab.setAttribute('role', 'tab');
        tab.dataset.tabPath = path;
        tab.title = path;

        const title = document.createElement('span');
        title.className = 'note-tab-title';
        title.textContent = note ? note.stem : path.split('/').pop().replace(/\.md$/i, '');
        tab.appendChild(title);

        if (note && note.dirty) {
            const dot = document.createElement('span');
            dot.className = 'note-tab-dirty';
            dot.title = 'Unsaved changes';
            tab.appendChild(dot);
        }

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'note-tab-close';
        closeBtn.innerHTML = iconSvg('x');
        closeBtn.title = 'Close tab (Ctrl+W)';
        closeBtn.onclick = (e) => {
            e.stopPropagation();
            closeTab(path);
        };
        tab.appendChild(closeBtn);

        tab.onclick = () => openNote(path);
        tab.onauxclick = (e) => {
            if (e.button === 1) {
                e.preventDefault();
                closeTab(path);
            }
        };
        strip.appendChild(tab);
        if (isActive) activeTabEl = tab;
    });
    knownTabPaths = nextKnown;
    if (activeTabEl) {
        activeTabEl.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
    document.getElementById('btn-nav-back').disabled = !canGoBack();
    document.getElementById('btn-nav-forward').disabled = !canGoForward();
}

function syncTabDirtyIndicators() {
    const strip = document.getElementById('tabs-strip');
    if (!strip) return;
    const tabs = strip.querySelectorAll('.note-tab');
    tabs.forEach(tab => {
        const path = tab.dataset.tabPath;
        if (!path) return;
        const note = state.notes.get(path);
        const isDirty = Boolean(note && note.dirty);
        const existingDot = tab.querySelector('.note-tab-dirty');
        if (isDirty && !existingDot) {
            const dot = document.createElement('span');
            dot.className = 'note-tab-dirty';
            dot.title = 'Unsaved changes';
            const closeBtn = tab.querySelector('.note-tab-close');
            tab.insertBefore(dot, closeBtn || null);
        } else if (!isDirty && existingDot) {
            existingDot.remove();
        }
    });
}

function renderBreadcrumb() {
    const el = document.getElementById('note-breadcrumb');
    const note = getActiveNote();
    if (!note) {
        el.textContent = 'No note open';
        return;
    }
    const parts = note.path.split('/');
    const name = parts.pop();
    el.innerHTML = '';
    if (parts.length > 0) {
        const prefix = document.createElement('span');
        prefix.textContent = parts.join(' / ') + ' / ';
        el.appendChild(prefix);
    }
    const strong = document.createElement('strong');
    strong.textContent = name;
    el.appendChild(strong);
}

function renderPreviewNow() {
    const preview = document.getElementById('markdown-preview');
    const note = getActiveNote();
    if (!note) {
        preview.innerHTML = '';
        renderOutline('');
        return;
    }
    preview.innerHTML = renderObsidianNote(note.content, {
        notePath: note.path,
        resolveTarget: resolveTargetLocally
    });
    renderOutline(note.content);
}

function schedulePreviewRender() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(renderPreviewNow, PREVIEW_DEBOUNCE_MS);
}

function renderActiveWorkspace() {
    const mainEl = document.getElementById('workspace-main');
    const editor = document.getElementById('markdown-editor');
    const preview = document.getElementById('markdown-preview');
    const breadcrumb = document.getElementById('note-breadcrumb');
    const note = getActiveNote();
    const switchedNote = Boolean(note && note.path !== lastRenderedActivePath);
    mainEl.classList.toggle('is-empty', !note);
    if (note) {
        if (editor.value !== note.content) {
            editor.value = note.content;
        }
        renderPreviewNow();
        refreshLinksInspector(note.path);
    } else {
        editor.value = '';
        renderPreviewNow();
        refreshLinksInspector('');
    }
    renderTabs();
    renderBreadcrumb();
    renderFileTree();
    updateStatusBar();
    updateWindowTitle();
    if (switchedNote) {
        restartAnimClass(preview, 'note-content-enter');
        restartAnimClass(editor, 'note-content-enter');
        restartAnimClass(breadcrumb, 'note-breadcrumb-swap');
    }
    lastRenderedActivePath = note ? note.path : '';
}

function updateModeIndicator(instant) {
    const segment = document.querySelector('.mode-segment');
    const indicator = document.getElementById('mode-segment-indicator');
    if (!segment || !indicator) return;
    const activeBtn = segment.querySelector('.mode-btn-active');
    if (!activeBtn) return;
    const left = activeBtn.offsetLeft;
    const width = activeBtn.offsetWidth;
    if (width <= 0) return;
    if (instant) {
        indicator.classList.add('indicator-no-anim');
    }
    indicator.style.transform = 'translateX(' + left + 'px)';
    indicator.style.width = width + 'px';
    segment.classList.add('mode-segment-ready');
    indicator.classList.add('indicator-ready');
    if (instant) {
        void indicator.offsetWidth;
        indicator.classList.remove('indicator-no-anim');
    }
}

function setViewMode(mode, persist) {
    if (!['edit', 'split', 'read'].includes(mode)) return;
    state.viewMode = mode;
    const mainEl = document.getElementById('workspace-main');
    mainEl.classList.remove('mode-edit', 'mode-split', 'mode-read');
    mainEl.classList.add('mode-' + mode);
    document.querySelectorAll('.mode-btn').forEach(btn => {
        btn.classList.toggle('mode-btn-active', btn.getAttribute('data-mode') === mode);
    });
    updateModeIndicator(false);
    if (persist !== false) {
        callBridge('savePrefs', { viewMode: mode }).catch(() => {});
    }
}

function cycleViewMode() {
    const order = ['edit', 'split', 'read'];
    const next = order[(order.indexOf(state.viewMode) + 1) % order.length];
    setViewMode(next, true);
}

function persistTabs() {
    callBridge('savePrefs', { openTabs: state.openTabs }).catch(() => {});
}

async function saveNote(path, force) {
    const note = state.notes.get(path);
    if (!note || (!note.dirty && !force)) return true;
    const saveEl = document.getElementById('status-save-state');
    saveEl.textContent = 'Saving...';
    try {
        const res = await callBridge('writeNote', {
            path: note.path,
            content: note.content,
            expectedMtime: note.mtime,
            force: Boolean(force)
        });
        if (res.conflict) {
            saveEl.textContent = 'External change detected';
            const overwrite = await openDialog({
                type: 'confirm',
                title: 'External Change Detected',
                message: '"' + note.path + '" was modified on disk outside CombineNotes. Overwrite disk version with your edits? (Cancel to reload from disk)',
                confirmLabel: 'Overwrite Disk',
                danger: true
            });
            if (overwrite) {
                return saveNote(path, true);
            }
            const fresh = await callBridge('readNote', { path: note.path });
            note.content = fresh.content;
            note.savedContent = fresh.content;
            note.mtime = fresh.mtime;
            note.dirty = false;
            if (state.activePath === note.path) renderActiveWorkspace();
            showToast('Reloaded latest file from disk');
            return false;
        }
        note.mtime = res.mtime;
        note.savedContent = note.content;
        note.dirty = false;
        syncTabDirtyIndicators();
        updateStatusBar();
        updateWindowTitle();
        flashSaveSuccess();
        if (state.activePath === note.path) {
            refreshLinksInspector(note.path);
        }
        return true;
    } catch (err) {
        saveEl.textContent = 'Save failed';
        showToast('Save failed: ' + err.message, { kind: 'error' });
        return false;
    }
}

function scheduleAutosave(path) {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
        saveNote(path, false);
    }, AUTOSAVE_MS);
}

async function openNote(relPath, options) {
    const opts = options || {};
    if (!relPath) return;
    hideWikilinkSuggest();
    if (state.activePath && state.activePath !== relPath) {
        const prev = getActiveNote();
        if (prev && prev.dirty) await saveNote(prev.path, false);
    }
    let note = state.notes.get(relPath);
    if (!note || opts.reload) {
        try {
            const loaded = await callBridge('readNote', { path: relPath });
            note = {
                path: loaded.path,
                name: loaded.name,
                stem: loaded.stem,
                content: loaded.content,
                savedContent: loaded.content,
                mtime: loaded.mtime,
                dirty: false
            };
            state.notes.set(loaded.path, note);
        } catch (err) {
            showToast('Could not open note: ' + err.message, { kind: 'error' });
            return;
        }
    }
    if (!state.openTabs.includes(note.path)) {
        state.openTabs.push(note.path);
        persistTabs();
    }
    state.activePath = note.path;
    if (opts.recordHistory !== false) pushHistory(note.path);
    renderActiveWorkspace();

    if (opts.heading) {
        focusHeadingBySlug(slugifyHeading(opts.heading));
    }
    if (opts.line) {
        jumpEditorToLine(opts.line);
    }
}

async function closeTab(relPath) {
    if (closingTabPaths.has(relPath)) return;
    closingTabPaths.add(relPath);
    try {
        const note = state.notes.get(relPath);
        if (note && note.dirty) {
            await saveNote(relPath, false);
        }
        const idx = state.openTabs.indexOf(relPath);
        if (idx === -1) return;
        const strip = document.getElementById('tabs-strip');
        const tabEl = strip ? Array.from(strip.children).find(el => el.dataset && el.dataset.tabPath === relPath) : null;
        if (tabEl && !prefersReducedMotion()) {
            tabEl.classList.add('note-tab-closing');
            await new Promise(resolve => setTimeout(resolve, TAB_CLOSE_ANIM_MS));
        }
        const currentIdx = state.openTabs.indexOf(relPath);
        if (currentIdx === -1) return;
        state.openTabs.splice(currentIdx, 1);
        state.notes.delete(relPath);
        if (state.activePath === relPath) {
            const next = state.openTabs[Math.min(currentIdx, state.openTabs.length - 1)] || '';
            state.activePath = next;
        }
        persistTabs();
        renderActiveWorkspace();
    } finally {
        closingTabPaths.delete(relPath);
    }
}

async function createAndOpenNote(relPath) {
    try {
        const created = await callBridge('createNote', { path: relPath });
        await refreshTree();
        state.notes.set(created.path, {
            path: created.path,
            name: created.name,
            stem: created.stem,
            content: created.content,
            savedContent: created.content,
            mtime: created.mtime,
            dirty: false
        });
        await openNote(created.path);
        if (state.viewMode === 'read') setViewMode('split', true);
        document.getElementById('markdown-editor').focus();
    } catch (err) {
        showToast(err.message, { kind: 'error' });
    }
}

async function openWikilink(target, heading) {
    if (!target) return;
    let resolved = resolveTargetLocally(target);
    if (!resolved) {
        try {
            const res = await callBridge('resolveWikilink', { target });
            resolved = res.resolved_path;
        } catch (_err) {
            resolved = null;
        }
    }
    if (resolved) {
        await openNote(resolved, { heading });
        return;
    }
    await createAndOpenNote(target);
}

async function openDailyNote() {
    try {
        const daily = await callBridge('openDailyNote', {});
        await refreshTree();
        state.notes.set(daily.path, {
            path: daily.path,
            name: daily.name,
            stem: daily.stem,
            content: daily.content,
            savedContent: daily.content,
            mtime: daily.mtime,
            dirty: false
        });
        await openNote(daily.path);
    } catch (err) {
        showToast('Could not open daily note: ' + err.message, { kind: 'error' });
    }
}

async function refreshTree() {
    spinRefreshButton();
    try {
        const info = await callBridge('getTree', {});
        state.vaultPath = info.vault_path;
        state.vaultName = info.vault_name;
        state.tree = info.tree || [];
        state.files = info.files || [];
        document.getElementById('vault-name-label').textContent = state.vaultName;
        renderFileTree();
        updateStatusBar();
    } catch (err) {
        showToast('Failed to refresh vault: ' + err.message, { kind: 'error' });
    }
}

async function applyVaultSnapshot(snap) {
    state.vaultPath = snap.vault_path || '';
    state.vaultName = snap.vault_name || 'Vault';
    state.recentVaults = Array.isArray(snap.recent_vaults) ? snap.recent_vaults : [];
    state.tree = snap.tree || [];
    state.files = snap.files || [];
    state.openTabs = [];
    state.notes.clear();
    state.activePath = '';
    state.history = [];
    state.historyIndex = -1;
    knownTabPaths.clear();
    closingTabPaths.clear();
    lastRenderedActivePath = '';

    document.getElementById('vault-name-label').textContent = state.vaultName;
    if (snap.theme) {
        state.theme = applyTheme(snap.theme, { silent: true });
    }
    if (snap.view_mode) {
        setViewMode(snap.view_mode, false);
    }

    const existingSet = new Set(state.files.map(f => f.path));
    const savedTabs = Array.isArray(snap.saved_tabs) ? snap.saved_tabs.filter(p => existingSet.has(p)) : [];
    if (savedTabs.length > 0) {
        state.openTabs = savedTabs.slice(0, 20);
        await openNote(state.openTabs[0]);
    } else if (state.files.length > 0) {
        const welcome = state.files.find(f => f.stem.toLowerCase() === 'welcome') || state.files[0];
        await openNote(welcome.path);
    } else {
        renderActiveWorkspace();
    }
}

async function pickVault() {
    try {
        const res = await callBridge('pickVault', {});
        if (!res.cancelled) {
            await applyVaultSnapshot(res);
            showToast('Opened vault: ' + res.vault_name);
        }
    } catch (err) {
        showToast('Could not open vault: ' + err.message, { kind: 'error' });
    }
}

async function openVaultPath(folderPath) {
    try {
        const snap = await callBridge('openVault', { path: folderPath });
        await applyVaultSnapshot(snap);
        showToast('Switched vault: ' + snap.vault_name);
    } catch (err) {
        showToast('Could not switch vault: ' + err.message, { kind: 'error' });
    }
}

async function renameVaultPath(oldPath, newPath) {
    try {
        const res = await callBridge('renamePath', { oldPath, newPath });
        const existing = state.notes.get(res.old_path);
        if (existing) {
            state.notes.delete(res.old_path);
            existing.path = res.new_path;
            existing.name = res.new_path.split('/').pop();
            existing.stem = existing.name.replace(/\.(?:md|markdown|txt)$/i, '');
            state.notes.set(res.new_path, existing);
        }
        state.openTabs = state.openTabs.map(p => (p === res.old_path ? res.new_path : p));
        if (knownTabPaths.delete(res.old_path)) knownTabPaths.add(res.new_path);
        if (lastRenderedActivePath === res.old_path) lastRenderedActivePath = res.new_path;
        if (state.activePath === res.old_path) state.activePath = res.new_path;
        persistTabs();
        await refreshTree();
        renderActiveWorkspace();
    } catch (err) {
        showToast(err.message, { kind: 'error' });
    }
}

async function deleteVaultPath(relPath) {
    try {
        const res = await callBridge('deletePath', { path: relPath });
        const prefix = relPath + '/';
        state.openTabs = state.openTabs.filter(p => p !== relPath && !p.startsWith(prefix));
        for (const key of Array.from(state.notes.keys())) {
            if (key === relPath || key.startsWith(prefix)) state.notes.delete(key);
        }
        if (state.activePath === relPath || state.activePath.startsWith(prefix)) {
            state.activePath = state.openTabs[0] || '';
        }
        persistTabs();
        await refreshTree();
        renderActiveWorkspace();
        showToast('Moved to ' + res.trash_path);
    } catch (err) {
        showToast(err.message, { kind: 'error' });
    }
}

function setLeftPanel(panelName) {
    const sidebar = document.getElementById('left-sidebar');
    const resizer = document.getElementById('left-resizer');
    if (state.leftSidebarOpen && state.activeLeftPanel === panelName) {
        state.leftSidebarOpen = false;
        sidebar.classList.add('sidebar-collapsed');
        resizer.classList.add('sidebar-collapsed');
        document.querySelectorAll('#ribbon-files, #ribbon-search, #ribbon-tags').forEach(b => b.classList.remove('ribbon-btn-active'));
        return;
    }
    state.leftSidebarOpen = true;
    state.activeLeftPanel = panelName;
    sidebar.classList.remove('sidebar-collapsed');
    resizer.classList.remove('sidebar-collapsed');

    document.getElementById('ribbon-files').classList.toggle('ribbon-btn-active', panelName === 'files');
    document.getElementById('ribbon-search').classList.toggle('ribbon-btn-active', panelName === 'search');
    document.getElementById('ribbon-tags').classList.toggle('ribbon-btn-active', panelName === 'tags');
    document.getElementById('explorer-actions').classList.toggle('hidden', panelName !== 'files');

    ['files', 'search', 'tags'].forEach(name => {
        document.getElementById('panel-' + name).classList.toggle('sidebar-panel-active', name === panelName);
    });
    if (panelName === 'search') {
        document.getElementById('vault-search-input').focus();
    } else if (panelName === 'tags') {
        refreshTags();
    }
}

function syncInspectorToggleState() {
    const btn = document.getElementById('btn-toggle-inspector');
    if (btn) btn.classList.toggle('icon-btn-active', state.rightSidebarOpen);
}

function toggleRightSidebar() {
    state.rightSidebarOpen = !state.rightSidebarOpen;
    document.getElementById('right-sidebar').classList.toggle('sidebar-collapsed', !state.rightSidebarOpen);
    document.getElementById('right-resizer').classList.toggle('sidebar-collapsed', !state.rightSidebarOpen);
    syncInspectorToggleState();
}

function handleCycleTheme() {
    state.theme = cycleTheme();
    updateStatusBar();
    callBridge('savePrefs', { theme: state.theme }).catch(() => {});
}

function wireResizers() {
    const shell = document.querySelector('.app-shell');

    function bindHorizontal(resizerId, targetId, invert, minW, maxW) {
        const resizer = document.getElementById(resizerId);
        const target = document.getElementById(targetId);
        if (!resizer || !target) return;
        resizer.addEventListener('mousedown', (e) => {
            e.preventDefault();
            resizer.classList.add('resizing');
            if (shell) shell.classList.add('resizing-active');
            const startX = e.clientX;
            const startWidth = target.getBoundingClientRect().width;
            const onMove = (ev) => {
                const delta = invert ? (startX - ev.clientX) : (ev.clientX - startX);
                const next = Math.max(minW, Math.min(maxW, startWidth + delta));
                target.style.width = next + 'px';
            };
            const onUp = () => {
                resizer.classList.remove('resizing');
                if (shell) shell.classList.remove('resizing-active');
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
            };
            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
        });
    }
    bindHorizontal('left-resizer', 'left-sidebar', false, 180, 480);
    bindHorizontal('right-resizer', 'right-sidebar', true, 190, 460);

    const splitResizer = document.getElementById('split-resizer');
    const editorPane = document.getElementById('editor-pane');
    const mainEl = document.getElementById('workspace-main');
    splitResizer.addEventListener('mousedown', (e) => {
        e.preventDefault();
        splitResizer.classList.add('resizing');
        if (shell) shell.classList.add('resizing-active');
        const mainRect = mainEl.getBoundingClientRect();
        const onMove = (ev) => {
            const pct = ((ev.clientX - mainRect.left) / mainRect.width) * 100;
            editorPane.style.width = Math.max(22, Math.min(78, pct)) + '%';
        };
        const onUp = () => {
            splitResizer.classList.remove('resizing');
            if (shell) shell.classList.remove('resizing-active');
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    });
}

function wireShortcuts() {
    document.addEventListener('keydown', (e) => {
        const mod = e.ctrlKey || e.metaKey;
        const key = e.key.toLowerCase();

        if (e.key === 'Escape') {
            closeContextMenu();
            if (isDialogOpen()) { closeDialog(false); return; }
            if (isQuickSwitcherOpen()) { closeQuickSwitcher(); return; }
            if (isGraphOpen()) { closeGraphModal(); return; }
            return;
        }
        if (mod && key === 's') {
            e.preventDefault();
            if (state.activePath) saveNote(state.activePath, false);
            return;
        }
        if (mod && key === 'n') {
            e.preventDefault();
            promptCreateNote('');
            return;
        }
        if (mod && (key === 'o' || key === 'p')) {
            e.preventDefault();
            openQuickSwitcher();
            return;
        }
        if (mod && key === 'g') {
            e.preventDefault();
            openGraphModal();
            return;
        }
        if (mod && !e.shiftKey && key === 'e') {
            e.preventDefault();
            cycleViewMode();
            return;
        }
        if (mod && e.shiftKey && key === 'e') {
            e.preventDefault();
            setLeftPanel('files');
            return;
        }
        if (mod && e.shiftKey && key === 'f') {
            e.preventDefault();
            setLeftPanel('search');
            return;
        }
        if (mod && e.shiftKey && key === 'i') {
            e.preventDefault();
            toggleRightSidebar();
            return;
        }
        if (mod && key === 'w') {
            e.preventDefault();
            if (state.activePath) closeTab(state.activePath);
            return;
        }
        if (e.altKey && key === 'd') {
            e.preventDefault();
            openDailyNote();
            return;
        }
        if (e.altKey && e.key === 'ArrowLeft' && canGoBack()) {
            e.preventDefault();
            state.historyIndex -= 1;
            openNote(state.history[state.historyIndex], { recordHistory: false });
            return;
        }
        if (e.altKey && e.key === 'ArrowRight' && canGoForward()) {
            e.preventDefault();
            state.historyIndex += 1;
            openNote(state.history[state.historyIndex], { recordHistory: false });
        }
    });
}

function wireToolbarAndRibbon() {
    document.getElementById('ribbon-files').onclick = () => setLeftPanel('files');
    document.getElementById('ribbon-search').onclick = () => setLeftPanel('search');
    document.getElementById('ribbon-tags').onclick = () => setLeftPanel('tags');
    document.getElementById('ribbon-switcher').onclick = openQuickSwitcher;
    document.getElementById('ribbon-graph').onclick = openGraphModal;
    document.getElementById('ribbon-daily').onclick = openDailyNote;
    document.getElementById('ribbon-vault').onclick = pickVault;
    document.getElementById('ribbon-theme').onclick = handleCycleTheme;
    document.getElementById('status-theme-label').onclick = handleCycleTheme;

    document.getElementById('btn-toggle-inspector').onclick = toggleRightSidebar;
    document.getElementById('btn-tab-new').onclick = () => promptCreateNote('');
    document.getElementById('btn-save-note').onclick = () => {
        if (state.activePath) saveNote(state.activePath, false);
    };
    document.getElementById('btn-nav-back').onclick = () => {
        if (!canGoBack()) return;
        state.historyIndex -= 1;
        openNote(state.history[state.historyIndex], { recordHistory: false });
    };
    document.getElementById('btn-nav-forward').onclick = () => {
        if (!canGoForward()) return;
        state.historyIndex += 1;
        openNote(state.history[state.historyIndex], { recordHistory: false });
    };

    document.querySelectorAll('.mode-btn').forEach(btn => {
        btn.onclick = () => setViewMode(btn.getAttribute('data-mode'), true);
    });

    document.getElementById('empty-new-note').onclick = () => promptCreateNote('');
    document.getElementById('empty-open-switcher').onclick = openQuickSwitcher;
    document.getElementById('empty-open-vault').onclick = pickVault;
}

async function boot() {
    renderIcons(document);
    wireCodeBlocks();
    wireDialogModal();
    wireToolbarAndRibbon();
    wireResizers();
    wireShortcuts();
    syncInspectorToggleState();
    window.addEventListener('resize', () => updateModeIndicator(true));
    requestAnimationFrame(() => updateModeIndicator(true));

    wireQuickSwitcher({
        onOpen: (path) => openNote(path),
        onCreate: (target) => createAndOpenNote(target)
    });

    wireExplorer({
        onOpenNote: (path, opts) => openNote(path, opts),
        onCreateNote: (path) => createAndOpenNote(path),
        onRenamePath: (oldPath, newPath) => renameVaultPath(oldPath, newPath),
        onDeletePath: (path) => deleteVaultPath(path),
        onRefreshTree: () => refreshTree(),
        onPickVault: () => pickVault(),
        onOpenVaultPath: (folder) => openVaultPath(folder)
    });

    wireEditor({
        onChange: (newContent) => {
            const note = getActiveNote();
            if (!note) return;
            note.content = newContent;
            note.dirty = note.content !== note.savedContent;
            schedulePreviewRender();
            syncTabDirtyIndicators();
            updateStatusBar();
            updateWindowTitle();
            if (note.dirty) scheduleAutosave(note.path);
        },
        onOpenWikilink: (target, heading) => openWikilink(target, heading),
        onClickTag: (tag) => {
            state.leftSidebarOpen = false;
            setLeftPanel('tags');
            refreshTags(tag);
        },
        onBlockedExternalLink: (url) => showBlockedLinkToast(url)
    });

    wireInspector({
        onOpenNote: (path, opts) => openNote(path, opts),
        onOpenWikilink: (target, heading) => openWikilink(target, heading)
    });

    wireGraphModal({
        onOpenNote: (path) => openNote(path),
        onOpenWikilink: (target, heading) => openWikilink(target, heading)
    });

    onBlockedExternalLink((url) => showBlockedLinkToast(url));

    try {
        const snapshot = await callBridge('getState', {});
        await applyVaultSnapshot(snapshot);
    } catch (err) {
        showToast(err.message, { kind: 'error', durationMs: 8000 });
    }
}

boot();
