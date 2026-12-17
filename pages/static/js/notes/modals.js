/**
 * Quick Switcher (Ctrl+O), Prompt/Confirm dialogs, and Toast notifications.
 */

import { state } from './state.js';
import { copyTextToClipboard } from '../clipboard.js';

const MAX_SWITCHER_RESULTS = 40;
const MODAL_CLOSE_MS = 220;
const TOAST_EXIT_MS = 190;
const MIN_RESUME_TOAST_MS = 1200;

const modalCloseTimers = new WeakMap();

let switcherActiveIdx = 0;
let switcherEntries = [];
let switcherCallbacks = null;
let dialogResolver = null;

export function showModalOverlay(modal) {
    if (!modal) return;
    const pending = modalCloseTimers.get(modal);
    if (pending) {
        clearTimeout(pending);
        modalCloseTimers.delete(modal);
    }
    modal.classList.remove('hidden');
    void modal.offsetWidth;
    modal.classList.add('modal-open');
}

export function hideModalOverlay(modal) {
    if (!modal) return;
    modal.classList.remove('modal-open');
    const pending = modalCloseTimers.get(modal);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
        modalCloseTimers.delete(modal);
        if (!modal.classList.contains('modal-open')) {
            modal.classList.add('hidden');
        }
    }, MODAL_CLOSE_MS);
    modalCloseTimers.set(modal, timer);
}

export function isModalOverlayOpen(modal) {
    return Boolean(modal && modal.classList.contains('modal-open'));
}

function dismissToast(toast) {
    if (!toast || !toast.isConnected || toast.dataset.closing === '1') return;
    toast.dataset.closing = '1';
    toast.classList.add('toast-exit');
    setTimeout(() => {
        if (toast.isConnected) toast.remove();
    }, TOAST_EXIT_MS);
}

export function showToast(message, options) {
    const opts = options || {};
    const stack = document.getElementById('toast-stack');
    if (!stack) return;
    const toast = document.createElement('div');
    toast.className = 'toast' + (opts.kind ? ' toast-' + opts.kind : '');
    const text = document.createElement('span');
    text.textContent = message;
    toast.appendChild(text);

    let remaining = opts.durationMs || 4200;
    let startedAt = Date.now();
    let timer = null;

    const scheduleDismiss = (delay) => {
        clearTimeout(timer);
        startedAt = Date.now();
        timer = setTimeout(() => dismissToast(toast), delay);
    };

    if (opts.actionLabel && typeof opts.onAction === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'toast-action';
        btn.textContent = opts.actionLabel;
        btn.onclick = () => {
            clearTimeout(timer);
            opts.onAction();
            dismissToast(toast);
        };
        toast.appendChild(btn);
    }

    toast.addEventListener('mouseenter', () => {
        clearTimeout(timer);
        remaining = Math.max(MIN_RESUME_TOAST_MS, remaining - (Date.now() - startedAt));
    });
    toast.addEventListener('mouseleave', () => {
        if (toast.dataset.closing !== '1') scheduleDismiss(remaining);
    });

    stack.appendChild(toast);
    scheduleDismiss(remaining);
}

export function showBlockedLinkToast(url) {
    const clean = String(url || '').trim();
    showToast('Offline mode blocked external link', {
        kind: 'warn',
        durationMs: 5500,
        actionLabel: clean ? 'Copy URL' : '',
        onAction: clean ? () => {
            copyTextToClipboard(clean).then(ok => {
                if (ok) showToast('Copied URL to clipboard', { durationMs: 2200 });
            });
        } : null
    });
}

export function openDialog(config) {
    const modal = document.getElementById('dialog-modal');
    const titleEl = document.getElementById('dialog-title');
    const msgEl = document.getElementById('dialog-message');
    const inputEl = document.getElementById('dialog-input');
    const confirmBtn = document.getElementById('dialog-confirm-btn');

    titleEl.textContent = config.title || 'Confirm';
    msgEl.textContent = config.message || '';
    confirmBtn.textContent = config.confirmLabel || 'Confirm';
    confirmBtn.className = config.danger ? 'btn-primary btn-danger' : 'btn-primary';

    const isPrompt = config.type === 'prompt';
    inputEl.classList.toggle('hidden', !isPrompt);
    if (isPrompt) {
        inputEl.value = config.defaultValue || '';
        inputEl.placeholder = config.placeholder || '';
    }
    showModalOverlay(modal);
    if (isPrompt) {
        inputEl.focus();
        inputEl.select();
    } else {
        confirmBtn.focus();
    }

    return new Promise((resolve) => {
        dialogResolver = { resolve, isPrompt };
    });
}

export function closeDialog(accepted) {
    const modal = document.getElementById('dialog-modal');
    const inputEl = document.getElementById('dialog-input');
    hideModalOverlay(modal);
    if (!dialogResolver) return;
    const { resolve, isPrompt } = dialogResolver;
    dialogResolver = null;
    if (!accepted) {
        resolve(isPrompt ? null : false);
        return;
    }
    resolve(isPrompt ? inputEl.value.trim() : true);
}

export function isDialogOpen() {
    return isModalOverlayOpen(document.getElementById('dialog-modal'));
}

export function wireDialogModal() {
    document.getElementById('dialog-close-btn').onclick = () => closeDialog(false);
    document.getElementById('dialog-cancel-btn').onclick = () => closeDialog(false);
    document.getElementById('dialog-confirm-btn').onclick = () => closeDialog(true);
    document.getElementById('dialog-modal').addEventListener('click', (e) => {
        if (e.target.id === 'dialog-modal') closeDialog(false);
    });
    document.getElementById('dialog-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            closeDialog(true);
        }
    });
}

function fuzzyScore(query, text) {
    if (!query) return 1;
    const q = query.toLowerCase();
    const t = text.toLowerCase();
    const exactIdx = t.indexOf(q);
    if (exactIdx !== -1) return 100 - exactIdx;
    let qi = 0;
    let score = 0;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
        if (t[ti] === q[qi]) {
            score += 2;
            qi += 1;
        }
    }
    return qi === q.length ? score : 0;
}

function renderSwitcherResults() {
    const input = document.getElementById('switcher-input');
    const list = document.getElementById('switcher-results');
    const query = (input.value || '').trim();
    const scored = [];

    for (let i = 0; i < state.files.length; i++) {
        const f = state.files[i];
        const s = Math.max(fuzzyScore(query, f.stem) * 2, fuzzyScore(query, f.path));
        if (s > 0) scored.push({ file: f, score: s });
    }
    scored.sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));
    switcherEntries = scored.slice(0, MAX_SWITCHER_RESULTS).map(x => ({ type: 'open', file: x.file }));

    if (query) {
        const exactExists = state.files.some(f => f.stem.toLowerCase() === query.toLowerCase() || f.path.toLowerCase() === query.toLowerCase());
        if (!exactExists) {
            switcherEntries.push({ type: 'create', target: query });
        }
    }
    if (switcherActiveIdx >= switcherEntries.length) switcherActiveIdx = 0;

    list.innerHTML = '';
    if (switcherEntries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-empty';
        empty.textContent = 'No matching notes';
        list.appendChild(empty);
        return;
    }

    switcherEntries.forEach((entry, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'switcher-item' + (idx === switcherActiveIdx ? ' switcher-item-active' : '');
        const nameSpan = document.createElement('span');
        nameSpan.className = 'switcher-item-name';
        const pathSpan = document.createElement('span');
        pathSpan.className = 'switcher-item-path';
        if (entry.type === 'create') {
            nameSpan.textContent = '+ Create "' + entry.target + '"';
            pathSpan.textContent = 'New note';
        } else {
            nameSpan.textContent = entry.file.stem;
            pathSpan.textContent = entry.file.path;
        }
        btn.appendChild(nameSpan);
        btn.appendChild(pathSpan);
        btn.onclick = () => activateSwitcherEntry(entry);
        list.appendChild(btn);
    });
    const activeBtn = list.querySelector('.switcher-item-active');
    if (activeBtn) {
        activeBtn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
}

function activateSwitcherEntry(entry) {
    closeQuickSwitcher();
    if (!entry || !switcherCallbacks) return;
    if (entry.type === 'create') {
        switcherCallbacks.onCreate(entry.target);
    } else if (entry.file) {
        switcherCallbacks.onOpen(entry.file.path);
    }
}

export function openQuickSwitcher() {
    const modal = document.getElementById('switcher-modal');
    const input = document.getElementById('switcher-input');
    switcherActiveIdx = 0;
    input.value = '';
    showModalOverlay(modal);
    renderSwitcherResults();
    input.focus();
}

export function closeQuickSwitcher() {
    hideModalOverlay(document.getElementById('switcher-modal'));
}

export function isQuickSwitcherOpen() {
    return isModalOverlayOpen(document.getElementById('switcher-modal'));
}

export function wireQuickSwitcher(callbacks) {
    switcherCallbacks = callbacks;
    const modal = document.getElementById('switcher-modal');
    const input = document.getElementById('switcher-input');
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeQuickSwitcher();
    });
    input.addEventListener('input', () => {
        switcherActiveIdx = 0;
        renderSwitcherResults();
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (switcherEntries.length > 0) {
                switcherActiveIdx = (switcherActiveIdx + 1) % switcherEntries.length;
                renderSwitcherResults();
            }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (switcherEntries.length > 0) {
                switcherActiveIdx = (switcherActiveIdx - 1 + switcherEntries.length) % switcherEntries.length;
                renderSwitcherResults();
            }
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const query = input.value.trim();
            if (e.shiftKey && query && switcherCallbacks) {
                closeQuickSwitcher();
                switcherCallbacks.onCreate(query);
                return;
            }
            if (switcherEntries[switcherActiveIdx]) {
                activateSwitcherEntry(switcherEntries[switcherActiveIdx]);
            }
        }
    });
}
