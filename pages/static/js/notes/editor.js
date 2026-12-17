/**
 * Markdown editor ergonomics:
 *  - Tab / Shift+Tab indentation
 *  - Smart list & task continuation on Enter
 *  - Formatting shortcuts (Ctrl+B, Ctrl+I, Ctrl+Shift+K, Ctrl+K)
 *  - Inline [[ wikilink autocomplete popup
 *  - Interactive preview task checkbox toggle back into source markdown
 *  - Synchronized Split-mode scroll
 */

import { state, getActiveNote } from './state.js';

const MAX_SUGGESTIONS = 12;
const SUGGEST_CLOSE_MS = 150;

let suggestMatches = [];
let suggestIndex = 0;
let suggestAnchorStart = -1;
let suggestCloseTimer = null;
let editorCallbacks = null;
let syncingScroll = false;

function applyTextEdit(textarea, start, end, replacement, selectStart, selectEnd) {
    const val = textarea.value;
    textarea.value = val.slice(0, start) + replacement + val.slice(end);
    textarea.selectionStart = selectStart !== undefined ? selectStart : start + replacement.length;
    textarea.selectionEnd = selectEnd !== undefined ? selectEnd : textarea.selectionStart;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function wrapSelection(textarea, prefix, suffix, placeholder) {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selected = textarea.value.slice(start, end);
    const inner = selected || placeholder || '';
    const replacement = prefix + inner + suffix;
    applyTextEdit(textarea, start, end, replacement, start + prefix.length, start + prefix.length + inner.length);
}

function handleTabKey(textarea, shiftKey) {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const val = textarea.value;
    if (!shiftKey && start === end) {
        applyTextEdit(textarea, start, end, '    ');
        return;
    }
    const lineStart = val.lastIndexOf('\n', start - 1) + 1;
    const block = val.slice(lineStart, end);
    const lines = block.split('\n');
    const updated = lines.map(line => {
        if (shiftKey) {
            if (line.startsWith('    ')) return line.slice(4);
            if (line.startsWith('\t')) return line.slice(1);
            return line.replace(/^ {1,3}/, '');
        }
        return '    ' + line;
    }).join('\n');
    applyTextEdit(textarea, lineStart, end, updated, lineStart, lineStart + updated.length);
}

function handleSmartEnter(textarea) {
    const pos = textarea.selectionStart;
    if (pos !== textarea.selectionEnd) return false;
    const val = textarea.value;
    const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
    const line = val.slice(lineStart, pos);

    const taskMatch = line.match(/^(\s*)([-*+])\s+\[[ xX]\]\s+(.*)$/);
    if (taskMatch) {
        if (!taskMatch[3].trim()) {
            applyTextEdit(textarea, lineStart, pos, '');
            return true;
        }
        applyTextEdit(textarea, pos, pos, '\n' + taskMatch[1] + taskMatch[2] + ' [ ] ');
        return true;
    }

    const bulletMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
    if (bulletMatch) {
        if (!bulletMatch[3].trim()) {
            applyTextEdit(textarea, lineStart, pos, '');
            return true;
        }
        applyTextEdit(textarea, pos, pos, '\n' + bulletMatch[1] + bulletMatch[2] + ' ');
        return true;
    }

    const numMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (numMatch) {
        if (!numMatch[3].trim()) {
            applyTextEdit(textarea, lineStart, pos, '');
            return true;
        }
        const nextNum = Number(numMatch[2]) + 1;
        applyTextEdit(textarea, pos, pos, '\n' + numMatch[1] + nextNum + '. ');
        return true;
    }
    return false;
}

export function hideWikilinkSuggest() {
    const box = document.getElementById('wikilink-suggest');
    suggestMatches = [];
    suggestAnchorStart = -1;
    if (!box || box.classList.contains('hidden')) return;
    box.classList.remove('suggest-open');
    clearTimeout(suggestCloseTimer);
    suggestCloseTimer = setTimeout(() => {
        if (!box.classList.contains('suggest-open')) {
            box.classList.add('hidden');
        }
    }, SUGGEST_CLOSE_MS);
}

function renderWikilinkSuggest(textarea) {
    const box = document.getElementById('wikilink-suggest');
    if (!box) return;
    if (suggestMatches.length === 0) {
        hideWikilinkSuggest();
        return;
    }
    clearTimeout(suggestCloseTimer);
    box.innerHTML = '';
    suggestMatches.forEach((file, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'suggest-item' + (idx === suggestIndex ? ' suggest-item-active' : '');
        const t = document.createElement('span');
        t.className = 'suggest-title';
        t.textContent = file.stem;
        const p = document.createElement('span');
        p.className = 'suggest-path';
        p.textContent = file.path;
        btn.appendChild(t);
        btn.appendChild(p);
        btn.onmousedown = (e) => {
            e.preventDefault();
            insertSuggestion(textarea, file);
        };
        box.appendChild(btn);
    });
    // Position near top-left of editor pane cleanly so it never clips off-screen.
    box.style.left = '28px';
    box.style.top = '18px';
    if (box.classList.contains('hidden')) {
        box.classList.remove('hidden');
        void box.offsetWidth;
    }
    box.classList.add('suggest-open');
    const activeItem = box.querySelector('.suggest-item-active');
    if (activeItem) {
        activeItem.scrollIntoView({ block: 'nearest' });
    }
}

function insertSuggestion(textarea, file) {
    if (suggestAnchorStart < 0) return;
    const pos = textarea.selectionStart;
    const after = textarea.value.slice(pos, pos + 2);
    const end = after === ']]' ? pos + 2 : pos;
    const insertText = '[[' + file.stem + ']]';
    applyTextEdit(textarea, suggestAnchorStart, end, insertText);
    hideWikilinkSuggest();
}

function updateWikilinkSuggest(textarea) {
    const pos = textarea.selectionStart;
    if (pos !== textarea.selectionEnd) {
        hideWikilinkSuggest();
        return;
    }
    const before = textarea.value.slice(Math.max(0, pos - 120), pos);
    const openIdx = before.lastIndexOf('[[');
    if (openIdx === -1 || before.indexOf(']]', openIdx) !== -1 || before.indexOf('\n', openIdx) !== -1) {
        hideWikilinkSuggest();
        return;
    }
    const query = before.slice(openIdx + 2).toLowerCase();
    suggestAnchorStart = pos - (before.length - openIdx);
    suggestMatches = state.files
        .filter(f => !query || f.stem.toLowerCase().includes(query) || f.path.toLowerCase().includes(query))
        .slice(0, MAX_SUGGESTIONS);
    suggestIndex = 0;
    renderWikilinkSuggest(textarea);
}

export function toggleTaskCheckboxInMarkdown(markdownText, targetIndex) {
    const lines = String(markdownText || '').replace(/\r\n?/g, '\n').split('\n');
    let inFrontmatter = lines.length > 0 && lines[0].trim() === '---';
    let inFence = false;
    let fenceChar = '';
    let seen = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (inFrontmatter) {
            if (i > 0 && (line.trim() === '---' || line.trim() === '...')) {
                inFrontmatter = false;
            }
            continue;
        }
        const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
        if (fence) {
            if (!inFence) {
                inFence = true;
                fenceChar = fence[1][0];
            } else if (fence[1][0] === fenceChar) {
                inFence = false;
                fenceChar = '';
            }
            continue;
        }
        if (inFence) continue;

        const taskMatch = line.match(/^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\].*)$/);
        if (!taskMatch) continue;
        if (seen === targetIndex) {
            const nextMark = taskMatch[2].toLowerCase() === 'x' ? ' ' : 'x';
            lines[i] = taskMatch[1] + nextMark + taskMatch[3];
            return lines.join('\n');
        }
        seen += 1;
    }
    return markdownText;
}

export function jumpEditorToLine(lineNumber) {
    const textarea = document.getElementById('markdown-editor');
    if (!textarea || !lineNumber || lineNumber < 1) return;
    const lines = textarea.value.split('\n');
    const targetIdx = Math.min(lineNumber - 1, Math.max(0, lines.length - 1));
    let offset = 0;
    for (let i = 0; i < targetIdx; i++) {
        offset += lines[i].length + 1;
    }
    textarea.focus();
    textarea.selectionStart = offset;
    textarea.selectionEnd = offset + (lines[targetIdx] ? lines[targetIdx].length : 0);
    const ratio = lines.length > 1 ? targetIdx / (lines.length - 1) : 0;
    textarea.scrollTop = Math.max(0, ratio * (textarea.scrollHeight - textarea.clientHeight));
}

export function wireEditor(cbs) {
    editorCallbacks = cbs;
    const textarea = document.getElementById('markdown-editor');
    const previewPane = document.getElementById('preview-pane');

    textarea.addEventListener('input', () => {
        updateWikilinkSuggest(textarea);
        if (editorCallbacks && editorCallbacks.onChange) {
            editorCallbacks.onChange(textarea.value);
        }
    });

    textarea.addEventListener('blur', () => {
        setTimeout(hideWikilinkSuggest, 120);
    });

    textarea.addEventListener('keydown', (e) => {
        const suggestOpen = suggestMatches.length > 0;
        if (suggestOpen) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                suggestIndex = (suggestIndex + 1) % suggestMatches.length;
                renderWikilinkSuggest(textarea);
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                suggestIndex = (suggestIndex - 1 + suggestMatches.length) % suggestMatches.length;
                renderWikilinkSuggest(textarea);
                return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                insertSuggestion(textarea, suggestMatches[suggestIndex]);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                hideWikilinkSuggest();
                return;
            }
        }

        const mod = e.ctrlKey || e.metaKey;
        if (e.key === 'Tab') {
            e.preventDefault();
            handleTabKey(textarea, e.shiftKey);
            return;
        }
        if (e.key === 'Enter' && !mod && !e.shiftKey) {
            if (handleSmartEnter(textarea)) {
                e.preventDefault();
            }
            return;
        }
        if (mod && e.key.toLowerCase() === 'b') {
            e.preventDefault();
            wrapSelection(textarea, '**', '**', 'bold');
            return;
        }
        if (mod && e.key.toLowerCase() === 'i') {
            e.preventDefault();
            wrapSelection(textarea, '*', '*', 'italic');
            return;
        }
        if (mod && e.shiftKey && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            wrapSelection(textarea, '`', '`', 'code');
            return;
        }
        if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            wrapSelection(textarea, '[', '](url)', 'text');
        }
    });

    // Synchronized scroll in Split mode
    textarea.addEventListener('scroll', () => {
        if (state.viewMode !== 'split' || syncingScroll) return;
        const maxSrc = textarea.scrollHeight - textarea.clientHeight;
        if (maxSrc <= 0) return;
        syncingScroll = true;
        const ratio = textarea.scrollTop / maxSrc;
        previewPane.scrollTop = ratio * (previewPane.scrollHeight - previewPane.clientHeight);
        requestAnimationFrame(() => { syncingScroll = false; });
    });

    // Interactive preview clicks: wikilinks, tags, checkboxes, external links
    previewPane.addEventListener('click', (e) => {
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        const checkbox = target.closest('input.obs-task-checkbox');
        if (checkbox) {
            const idx = Number(checkbox.getAttribute('data-task-index'));
            const note = getActiveNote();
            if (note && Number.isInteger(idx)) {
                const updated = toggleTaskCheckboxInMarkdown(note.content, idx);
                if (updated !== note.content) {
                    textarea.value = updated;
                    editorCallbacks.onChange(updated);
                }
            }
            return;
        }

        const wiki = target.closest('a.obs-wikilink');
        if (wiki) {
            e.preventDefault();
            const linkTarget = wiki.getAttribute('data-wikilink-target') || '';
            const heading = wiki.getAttribute('data-wikilink-heading') || '';
            editorCallbacks.onOpenWikilink(linkTarget, heading);
            return;
        }

        const tagBtn = target.closest('button.obs-tag');
        if (tagBtn) {
            e.preventDefault();
            editorCallbacks.onClickTag(tagBtn.getAttribute('data-tag') || '');
            return;
        }

        const extLink = target.closest('a[data-external-href]');
        if (extLink) {
            e.preventDefault();
            editorCallbacks.onBlockedExternalLink(extLink.getAttribute('data-external-href') || '');
        }
    });
}
