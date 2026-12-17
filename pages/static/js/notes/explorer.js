/**
 * Left sidebar: nested File Explorer tree, context menus, Full-Text Vault Search, and Tags browser.
 */

import { state } from './state.js';
import { callBridge } from './bridge.js';
import { iconSvg } from '../icons.js';
import { openDialog, showToast } from './modals.js';

const MENU_CLOSE_MS = 115;
const MAX_STAGGER_ITEMS = 10;

let activePopup = null;
let activePopupAnchor = null;
let callbacks = null;
let searchDebounce = null;
let cachedTags = [];

export function closeContextMenu(immediate) {
    const menu = activePopup;
    const anchor = activePopupAnchor;
    activePopup = null;
    activePopupAnchor = null;
    if (anchor) {
        anchor.classList.remove('vault-switcher-open');
    }
    if (!menu) return;
    if (immediate) {
        menu.remove();
        return;
    }
    menu.classList.add('popup-menu-closing');
    setTimeout(() => {
        if (menu.isConnected) menu.remove();
    }, MENU_CLOSE_MS);
}

function showContextMenu(x, y, items, anchorEl) {
    closeContextMenu(true);
    const menu = document.createElement('div');
    menu.className = 'popup-menu';
    items.forEach(item => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'popup-menu-item' + (item.danger ? ' popup-menu-item-danger' : '');
        btn.textContent = item.label;
        btn.onclick = (e) => {
            e.stopPropagation();
            closeContextMenu();
            item.onClick();
        };
        menu.appendChild(btn);
    });
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
    activePopup = menu;
    activePopupAnchor = anchorEl || null;
    if (activePopupAnchor) {
        activePopupAnchor.classList.add('vault-switcher-open');
    }
}

export function showVaultMenu(anchorEl) {
    if (activePopup && activePopupAnchor === anchorEl) {
        closeContextMenu();
        return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const items = [
        {
            label: 'Open Local Folder as Vault...',
            onClick: () => callbacks.onPickVault()
        }
    ];
    const recent = (state.recentVaults || []).filter(v => v !== state.vaultPath);
    recent.slice(0, 8).forEach(vPath => {
        const shortName = vPath.split(/[\\/]/).filter(Boolean).pop() || vPath;
        items.push({
            label: 'Switch to: ' + shortName,
            onClick: () => callbacks.onOpenVaultPath(vPath)
        });
    });
    showContextMenu(rect.left, rect.bottom + 4, items, anchorEl);
}

function filterTreeNodes(nodes, query) {
    if (!query) return nodes;
    const q = query.toLowerCase();
    const result = [];
    for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (node.type === 'file') {
            if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
                result.push(node);
            }
        } else if (node.type === 'folder') {
            const kids = filterTreeNodes(node.children || [], query);
            if (kids.length > 0 || node.name.toLowerCase().includes(q)) {
                result.push({ ...node, children: kids });
            }
        }
    }
    return result;
}

function openNodeContextMenu(event, node) {
    event.preventDefault();
    event.stopPropagation();
    const items = [];
    if (node.type === 'folder') {
        items.push({
            label: 'New Note in Folder',
            onClick: () => promptCreateNote(node.path)
        });
        items.push({
            label: 'New Subfolder',
            onClick: () => promptCreateFolder(node.path)
        });
    }
    items.push({
        label: 'Rename / Move',
        onClick: () => promptRenameNode(node)
    });
    items.push({
        label: 'Move to .trash',
        danger: true,
        onClick: () => promptDeleteNode(node)
    });
    showContextMenu(event.clientX, event.clientY, items);
}

export async function promptCreateNote(folderPrefix) {
    const prefix = folderPrefix ? folderPrefix + '/' : '';
    const val = await openDialog({
        type: 'prompt',
        title: 'Create New Note',
        message: 'Enter a note name or relative path inside the vault:',
        placeholder: 'e.g. Architecture Notes.md',
        defaultValue: prefix,
        confirmLabel: 'Create'
    });
    if (!val) return;
    await callbacks.onCreateNote(val);
}

export async function promptCreateFolder(folderPrefix) {
    const prefix = folderPrefix ? folderPrefix + '/' : '';
    const val = await openDialog({
        type: 'prompt',
        title: 'Create Folder',
        message: 'Enter a relative folder path inside the vault:',
        placeholder: 'e.g. Projects/2025',
        defaultValue: prefix,
        confirmLabel: 'Create'
    });
    if (!val) return;
    try {
        await callBridge('createFolder', { path: val });
        await callbacks.onRefreshTree();
    } catch (err) {
        showToast(err.message, { kind: 'error' });
    }
}

async function promptRenameNode(node) {
    const val = await openDialog({
        type: 'prompt',
        title: 'Rename / Move',
        message: 'Enter the new vault path for "' + node.path + '":',
        defaultValue: node.path,
        confirmLabel: 'Rename'
    });
    if (!val || val === node.path) return;
    await callbacks.onRenamePath(node.path, val);
}

async function promptDeleteNode(node) {
    const ok = await openDialog({
        type: 'confirm',
        title: 'Move to .trash',
        message: 'Move "' + node.path + '" into the vault .trash folder? You can recover it from disk anytime.',
        confirmLabel: 'Move to .trash',
        danger: true
    });
    if (!ok) return;
    await callbacks.onDeletePath(node.path);
}

function buildTreeElement(nodes) {
    const frag = document.createDocumentFragment();
    nodes.forEach(node => {
        if (node.type === 'folder') {
            const wrap = document.createElement('div');
            wrap.className = 'tree-folder';
            if (state.collapsedFolders.has(node.path) && !state.treeFilter) {
                wrap.classList.add('tree-folder-collapsed');
            }
            const row = document.createElement('div');
            row.className = 'tree-row';
            row.setAttribute('role', 'treeitem');
            row.title = node.path;
            row.innerHTML = '<span class="tree-chevron">' + iconSvg('chevron-down') + '</span>' +
                '<span class="tree-icon">' + iconSvg('folder') + '</span>';
            const label = document.createElement('span');
            label.className = 'tree-label';
            label.textContent = node.name;
            row.appendChild(label);

            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'tree-row-more';
            more.innerHTML = iconSvg('more-horizontal');
            more.title = 'Folder actions';
            more.onclick = (e) => openNodeContextMenu(e, node);
            row.appendChild(more);

            row.onclick = () => {
                if (state.collapsedFolders.has(node.path)) {
                    state.collapsedFolders.delete(node.path);
                } else {
                    state.collapsedFolders.add(node.path);
                }
                wrap.classList.toggle('tree-folder-collapsed');
            };
            row.oncontextmenu = (e) => openNodeContextMenu(e, node);

            const kids = document.createElement('div');
            kids.className = 'tree-children';
            const kidsInner = document.createElement('div');
            kidsInner.className = 'tree-children-inner';
            kidsInner.appendChild(buildTreeElement(node.children || []));
            kids.appendChild(kidsInner);
            wrap.appendChild(row);
            wrap.appendChild(kids);
            frag.appendChild(wrap);
        } else {
            const row = document.createElement('div');
            row.className = 'tree-row' + (state.activePath === node.path ? ' tree-row-active' : '');
            row.setAttribute('role', 'treeitem');
            row.title = node.path;
            row.innerHTML = '<span class="tree-icon tree-icon-file">' + iconSvg('file-text') + '</span>';
            const label = document.createElement('span');
            label.className = 'tree-label';
            label.textContent = node.stem;
            row.appendChild(label);

            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'tree-row-more';
            more.innerHTML = iconSvg('more-horizontal');
            more.title = 'Note actions';
            more.onclick = (e) => openNodeContextMenu(e, node);
            row.appendChild(more);

            row.onclick = () => callbacks.onOpenNote(node.path);
            row.oncontextmenu = (e) => openNodeContextMenu(e, node);
            frag.appendChild(row);
        }
    });
    return frag;
}

export function renderFileTree() {
    const container = document.getElementById('file-tree');
    if (!container) return;
    container.innerHTML = '';
    const visible = filterTreeNodes(state.tree, state.treeFilter);
    if (visible.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-empty';
        empty.textContent = state.treeFilter ? 'No matching files' : 'This vault has no markdown notes yet.';
        container.appendChild(empty);
        return;
    }
    container.appendChild(buildTreeElement(visible));
}

export function collapseAllFolders() {
    function walk(nodes) {
        nodes.forEach(n => {
            if (n.type === 'folder') {
                state.collapsedFolders.add(n.path);
                walk(n.children || []);
            }
        });
    }
    walk(state.tree);
    const container = document.getElementById('file-tree');
    if (container && !state.treeFilter) {
        const folders = container.querySelectorAll('.tree-folder');
        if (folders.length > 0) {
            folders.forEach(el => el.classList.add('tree-folder-collapsed'));
            return;
        }
    }
    renderFileTree();
}

export async function runVaultSearch() {
    const input = document.getElementById('vault-search-input');
    const caseOpt = document.getElementById('search-case-opt');
    const regexOpt = document.getElementById('search-regex-opt');
    const statusEl = document.getElementById('vault-search-status');
    const listEl = document.getElementById('vault-search-results');
    const query = (input.value || '').trim();
    if (!query) {
        statusEl.textContent = 'Type to search vault';
        listEl.innerHTML = '';
        return;
    }
    statusEl.textContent = 'Searching...';
    try {
        const res = await callBridge('searchVault', {
            query,
            caseSensitive: caseOpt.checked,
            useRegex: regexOpt.checked
        });
        listEl.innerHTML = '';
        statusEl.textContent = res.total_matches + ' match' + (res.total_matches === 1 ? '' : 'es') +
            ' in ' + res.results.length + ' note' + (res.results.length === 1 ? '' : 's') +
            (res.truncated ? ' (capped)' : '');
        if (res.results.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'tree-empty';
            empty.textContent = 'No matches found';
            listEl.appendChild(empty);
            return;
        }
        res.results.forEach((group, idx) => {
            const card = document.createElement('div');
            card.className = 'search-file-card';
            card.style.setProperty('--cn-stagger', (Math.min(idx, MAX_STAGGER_ITEMS) * 24) + 'ms');
            const head = document.createElement('div');
            head.className = 'search-file-head';
            const title = document.createElement('span');
            title.textContent = group.stem;
            const badge = document.createElement('span');
            badge.className = 'count-badge';
            badge.textContent = String(group.matches.length);
            head.appendChild(title);
            head.appendChild(badge);
            head.onclick = () => callbacks.onOpenNote(group.path);
            card.appendChild(head);

            group.matches.forEach(m => {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'search-match-item';
                const ln = document.createElement('span');
                ln.className = 'search-line-num';
                ln.textContent = 'L' + m.line;
                const sn = document.createElement('span');
                sn.className = 'search-snippet';
                sn.textContent = m.text;
                item.appendChild(ln);
                item.appendChild(sn);
                item.onclick = () => callbacks.onOpenNote(group.path, { line: m.line });
                card.appendChild(item);
            });
            listEl.appendChild(card);
        });
    } catch (err) {
        statusEl.textContent = err.message;
        listEl.innerHTML = '';
    }
}

function renderTagsList(filterText) {
    const listEl = document.getElementById('tags-list');
    if (!listEl) return;
    const q = String(filterText || '').trim().toLowerCase();
    const filtered = cachedTags.filter(t => !q || t.tag.toLowerCase().includes(q));
    listEl.innerHTML = '';
    if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-empty';
        empty.textContent = q ? 'No matching tags' : 'No #tags found in this vault yet.';
        listEl.appendChild(empty);
        return;
    }
    filtered.forEach((entry, idx) => {
        const group = document.createElement('div');
        group.className = 'tag-group';
        group.style.setProperty('--cn-stagger', (Math.min(idx, MAX_STAGGER_ITEMS) * 20) + 'ms');

        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'tag-group-head';
        head.setAttribute('aria-expanded', 'false');

        const titleWrap = document.createElement('span');
        titleWrap.className = 'tag-group-title';
        const chev = document.createElement('span');
        chev.className = 'tag-group-chevron';
        chev.innerHTML = iconSvg('chevron-down');
        const label = document.createElement('span');
        label.textContent = '#' + entry.tag;
        titleWrap.appendChild(chev);
        titleWrap.appendChild(label);

        const count = document.createElement('span');
        count.className = 'count-badge';
        count.textContent = String(entry.count);
        head.appendChild(titleWrap);
        head.appendChild(count);

        const noteList = document.createElement('div');
        noteList.className = 'tag-note-list';
        const noteListInner = document.createElement('div');
        noteListInner.className = 'tag-note-list-inner';
        entry.notes.forEach(n => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tag-note-btn';
            btn.textContent = n.title || n.path;
            btn.title = n.path;
            btn.onclick = () => callbacks.onOpenNote(n.path);
            noteListInner.appendChild(btn);
        });
        noteList.appendChild(noteListInner);

        head.onclick = () => {
            const isOpen = group.classList.toggle('tag-group-open');
            head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        };
        group.appendChild(head);
        group.appendChild(noteList);
        listEl.appendChild(group);
    });
}

export async function refreshTags(preFilter) {
    try {
        const res = await callBridge('getTags', {});
        cachedTags = Array.isArray(res.tags) ? res.tags : [];
        const input = document.getElementById('tags-filter-input');
        if (typeof preFilter === 'string' && input) {
            input.value = preFilter;
        }
        renderTagsList(input ? input.value : '');
    } catch (err) {
        showToast('Could not load tags: ' + err.message, { kind: 'error' });
    }
}

export function wireExplorer(cbs) {
    callbacks = cbs;
    document.addEventListener('click', () => closeContextMenu());

    document.getElementById('tree-filter-input').addEventListener('input', (e) => {
        state.treeFilter = e.target.value.trim();
        renderFileTree();
    });
    document.getElementById('btn-new-note').onclick = () => promptCreateNote('');
    document.getElementById('btn-new-folder').onclick = () => promptCreateFolder('');
    document.getElementById('btn-collapse-all').onclick = collapseAllFolders;
    document.getElementById('btn-refresh-tree').onclick = () => callbacks.onRefreshTree();
    document.getElementById('vault-switcher-btn').onclick = (e) => {
        e.stopPropagation();
        showVaultMenu(e.currentTarget);
    };

    const searchInput = document.getElementById('vault-search-input');
    const scheduleSearch = () => {
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(runVaultSearch, 180);
    };
    searchInput.addEventListener('input', scheduleSearch);
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            clearTimeout(searchDebounce);
            runVaultSearch();
        }
    });
    document.getElementById('search-case-opt').addEventListener('change', runVaultSearch);
    document.getElementById('search-regex-opt').addEventListener('change', runVaultSearch);
    document.getElementById('tags-filter-input').addEventListener('input', (e) => {
        renderTagsList(e.target.value);
    });
}
