/**
 * Right sidebar inspector: Outline (TOC), Backlinks, and Outgoing Links.
 */

import { state, getActiveNote } from './state.js';
import { callBridge } from './bridge.js';
import { extractHeadingsFromMarkdown } from './obsidianMarkdown.js';
import { jumpEditorToLine } from './editor.js';

let inspectorCallbacks = null;

export function renderOutline(markdownText) {
    const panel = document.getElementById('inspector-outline');
    if (!panel) return;
    const headings = extractHeadingsFromMarkdown(markdownText || '');
    panel.innerHTML = '';
    if (headings.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-empty';
        empty.textContent = 'No headings in this note';
        panel.appendChild(empty);
        return;
    }
    headings.forEach(h => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'outline-item';
        btn.style.paddingLeft = (8 + (h.level - 1) * 12) + 'px';
        btn.textContent = h.text;
        btn.title = 'H' + h.level + ': ' + h.text;
        btn.onclick = () => {
            const targetEl = document.getElementById(h.slug);
            if (targetEl) {
                targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
            if (state.viewMode !== 'read') {
                jumpEditorToLine(h.line);
            }
        };
        panel.appendChild(btn);
    });
}

export async function refreshLinksInspector(relPath) {
    const backPanel = document.getElementById('inspector-backlinks');
    const outPanel = document.getElementById('inspector-outgoing');
    const backBadge = document.getElementById('backlinks-badge');
    const outBadge = document.getElementById('outgoing-badge');
    if (!relPath) {
        backPanel.innerHTML = '<div class="tree-empty">Open a note to view backlinks</div>';
        outPanel.innerHTML = '<div class="tree-empty">Open a note to view outgoing links</div>';
        backBadge.textContent = '0';
        outBadge.textContent = '0';
        return;
    }
    try {
        const data = await callBridge('getBacklinks', { path: relPath });
        if (state.activePath !== relPath) return;
        const backlinks = Array.isArray(data.backlinks) ? data.backlinks : [];
        const outgoing = Array.isArray(data.outgoing) ? data.outgoing : [];
        backBadge.textContent = String(backlinks.length);
        outBadge.textContent = String(outgoing.length);

        backPanel.innerHTML = '';
        if (backlinks.length === 0) {
            backPanel.innerHTML = '<div class="tree-empty">No backlinks point to this note yet</div>';
        } else {
            backlinks.forEach(bl => {
                const card = document.createElement('button');
                card.type = 'button';
                card.className = 'link-card';
                const head = document.createElement('div');
                head.className = 'link-card-title';
                const title = document.createElement('span');
                title.textContent = bl.source_title || bl.source_path;
                const line = document.createElement('span');
                line.className = 'search-line-num';
                line.textContent = 'L' + bl.line;
                head.appendChild(title);
                head.appendChild(line);
                const snip = document.createElement('div');
                snip.className = 'link-card-snippet';
                snip.textContent = bl.context || bl.source_path;
                card.appendChild(head);
                card.appendChild(snip);
                card.onclick = () => inspectorCallbacks.onOpenNote(bl.source_path, { line: bl.line });
                backPanel.appendChild(card);
            });
        }

        outPanel.innerHTML = '';
        if (outgoing.length === 0) {
            outPanel.innerHTML = '<div class="tree-empty">No [[wikilinks]] in this note</div>';
        } else {
            outgoing.forEach(link => {
                const card = document.createElement('button');
                card.type = 'button';
                card.className = 'link-card';
                const head = document.createElement('div');
                head.className = 'link-card-title';
                const title = document.createElement('span');
                title.textContent = link.alias || link.target;
                head.appendChild(title);
                if (!link.resolved_path) {
                    const pill = document.createElement('span');
                    pill.className = 'link-missing-pill';
                    pill.textContent = 'create';
                    head.appendChild(pill);
                }
                const sub = document.createElement('div');
                sub.className = 'link-card-snippet';
                sub.textContent = link.resolved_path || ('Unresolved: [[' + link.target + ']]');
                card.appendChild(head);
                card.appendChild(sub);
                card.onclick = () => inspectorCallbacks.onOpenWikilink(link.target, link.heading || '');
                outPanel.appendChild(card);
            });
        }
    } catch (_err) {
        // Non-fatal: inspector stays quiet while switching notes.
    }
}

export function wireInspector(cbs) {
    inspectorCallbacks = cbs;
    const tabs = document.querySelectorAll('.inspector-tab');
    tabs.forEach(tab => {
        tab.onclick = () => {
            const target = tab.getAttribute('data-inspector');
            state.activeInspectorTab = target;
            tabs.forEach(t => t.classList.toggle('inspector-tab-active', t === tab));
            document.querySelectorAll('.inspector-panel').forEach(p => {
                p.classList.toggle('inspector-panel-active', p.id === 'inspector-' + target);
            });
            const note = getActiveNote();
            if (note && (target === 'backlinks' || target === 'outgoing')) {
                refreshLinksInspector(note.path);
            }
        };
    });
}
