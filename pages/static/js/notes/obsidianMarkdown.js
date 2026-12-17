/**
 * Obsidian-flavoured Markdown extensions layered cleanly on top of
 * CombineWebUI's shared markdown.js renderer:
 *  - YAML frontmatter properties bar
 *  - [[wikilinks]], [[target|alias]], [[target#heading]], ![[image]]
 *  - #tags and #nested/tags
 *  - Deterministic heading slug IDs for Outline & heading links
 *  - Interactive task list checkboxes
 *  - Local vault image URL resolution & strict offline blocking of remote media/links
 */

import { renderMarkdown, escapeHtml } from '../markdown.js';

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'];
const MAX_FM_LINES = 200;

export function slugifyHeading(text) {
    const slug = String(text || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/[\s-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return slug || 'section';
}

export function splitFrontmatter(text) {
    if (typeof text !== 'string' || !text.startsWith('---')) {
        return { entries: [], body: text || '' };
    }
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (!lines.length || lines[0].trim() !== '---') {
        return { entries: [], body: text };
    }
    let endIdx = -1;
    const limit = Math.min(lines.length, MAX_FM_LINES);
    for (let i = 1; i < limit; i++) {
        const t = lines[i].trim();
        if (t === '---' || t === '...') {
            endIdx = i;
            break;
        }
    }
    if (endIdx === -1) {
        return { entries: [], body: text };
    }
    const entries = [];
    let current = null;
    for (let i = 1; i < endIdx; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (trimmed.startsWith('- ') && current && Array.isArray(current.value)) {
            const item = trimmed.slice(2).trim().replace(/^["']|["']$/g, '');
            if (item) current.value.push(item);
            continue;
        }
        const match = raw.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!match) {
            current = null;
            continue;
        }
        const key = match[1].trim();
        const val = match[2].trim();
        if (!val) {
            current = { key, value: [] };
            entries.push(current);
        } else if (val.startsWith('[') && val.endsWith(']')) {
            const arr = val.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
            current = { key, value: arr };
            entries.push(current);
        } else {
            current = { key, value: val.replace(/^["']|["']$/g, '') };
            entries.push(current);
        }
    }
    return { entries, body: lines.slice(endIdx + 1).join('\n') };
}

function buildFrontmatterHtml(entries) {
    if (!entries || entries.length === 0) return '';
    const rows = entries.map(entry => {
        const isTags = entry.key.toLowerCase() === 'tags';
        let valHtml = '';
        if (Array.isArray(entry.value)) {
            valHtml = entry.value.map(v => {
                const clean = String(v).replace(/^#/, '');
                if (isTags) {
                    return '<button type="button" class="obs-tag" data-tag="' + escapeHtml(clean) + '">#' + escapeHtml(clean) + '</button>';
                }
                return '<span class="obs-fm-chip">' + escapeHtml(v) + '</span>';
            }).join('');
        } else if (isTags && entry.value) {
            valHtml = String(entry.value).split(/[\s,]+/).filter(Boolean).map(v => {
                const clean = v.replace(/^#/, '');
                return '<button type="button" class="obs-tag" data-tag="' + escapeHtml(clean) + '">#' + escapeHtml(clean) + '</button>';
            }).join('');
        } else {
            valHtml = '<span>' + escapeHtml(entry.value) + '</span>';
        }
        return '<div class="obs-fm-key">' + escapeHtml(entry.key) + '</div><div class="obs-fm-val">' + valHtml + '</div>';
    }).join('');
    return '<div class="obs-frontmatter"><div class="obs-frontmatter-title">Properties</div><div class="obs-frontmatter-grid">' + rows + '</div></div>';
}

function isImageName(target) {
    const lower = String(target || '').toLowerCase();
    return IMAGE_EXTS.some(ext => lower.endsWith(ext));
}

function resolveRelativeVaultPath(notePath, assetRef) {
    const clean = String(assetRef || '').trim().replace(/\\/g, '/');
    if (!clean) return '';
    const dirParts = String(notePath || '').split('/').slice(0, -1);
    const refParts = clean.split('/');
    const out = clean.startsWith('/') ? [] : dirParts.slice();
    for (let i = 0; i < refParts.length; i++) {
        const seg = refParts[i];
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (out.length > 0) out.pop();
        } else {
            out.push(seg);
        }
    }
    return out.join('/');
}

function vaultAssetUrl(relPath) {
    return '/__vault__/' + relPath.split('/').map(encodeURIComponent).join('/');
}

function encodeWikilinks(markdownText, tokens) {
    const parts = markdownText.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
    for (let i = 0; i < parts.length; i += 2) {
        parts[i] = parts[i].replace(/(!?)\[\[([^\[\]\n]+)\]\]/g, (_m, bang, inner) => {
            const idx = tokens.length;
            let targetPart = inner;
            let alias = '';
            const pipe = inner.indexOf('|');
            if (pipe !== -1) {
                targetPart = inner.slice(0, pipe);
                alias = inner.slice(pipe + 1).trim();
            }
            let heading = '';
            const hash = targetPart.indexOf('#');
            if (hash !== -1) {
                heading = targetPart.slice(hash + 1).trim();
                targetPart = targetPart.slice(0, hash);
            }
            tokens.push({
                embed: bang === '!',
                target: targetPart.trim(),
                heading,
                alias
            });
            return 'CNWIKILINKTOKEN' + idx + 'END';
        });
    }
    return parts.join('');
}

function walkTextNodes(root, visitor) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const collected = [];
    let node = walker.nextNode();
    let guard = 0;
    while (node && guard < 20000) {
        guard += 1;
        const parent = node.parentElement;
        if (parent && !parent.closest('pre, code, a, button, script, style')) {
            collected.push(node);
        }
        node = walker.nextNode();
    }
    collected.forEach(visitor);
}

function hydrateWikilinkTokens(doc, tokens, context) {
    if (tokens.length === 0) return;
    const resolver = typeof context.resolveTarget === 'function' ? context.resolveTarget : () => null;
    walkTextNodes(doc.body, (textNode) => {
        const val = textNode.nodeValue || '';
        if (val.indexOf('CNWIKILINKTOKEN') === -1) return;
        const frag = doc.createDocumentFragment();
        const regex = /CNWIKILINKTOKEN(\d+)END/g;
        let lastIdx = 0;
        let match = regex.exec(val);
        while (match) {
            if (match.index > lastIdx) {
                frag.appendChild(doc.createTextNode(val.slice(lastIdx, match.index)));
            }
            const tok = tokens[Number(match[1])];
            if (tok) {
                if (tok.embed && isImageName(tok.target)) {
                    const img = doc.createElement('img');
                    const rel = resolveRelativeVaultPath(context.notePath, tok.target);
                    img.src = vaultAssetUrl(rel || tok.target);
                    img.alt = tok.alias || tok.target;
                    frag.appendChild(img);
                } else {
                    const a = doc.createElement('a');
                    const resolved = resolver(tok.target);
                    a.href = '#';
                    a.className = 'obs-wikilink' + (resolved ? '' : ' obs-wikilink-missing');
                    a.setAttribute('data-wikilink-target', tok.target);
                    if (tok.heading) a.setAttribute('data-wikilink-heading', tok.heading);
                    a.title = resolved ? 'Open ' + resolved : 'Create note: ' + tok.target;
                    a.textContent = tok.alias || (tok.heading ? tok.target + ' > ' + tok.heading : tok.target);
                    frag.appendChild(a);
                }
            }
            lastIdx = regex.lastIndex;
            match = regex.exec(val);
        }
        if (lastIdx < val.length) {
            frag.appendChild(doc.createTextNode(val.slice(lastIdx)));
        }
        textNode.parentNode.replaceChild(frag, textNode);
    });
}

function hydrateTags(doc) {
    walkTextNodes(doc.body, (textNode) => {
        const val = textNode.nodeValue || '';
        if (val.indexOf('#') === -1) return;
        const regex = /(^|[\s(])#([A-Za-z][A-Za-z0-9_/-]{0,63})/g;
        if (!regex.test(val)) return;
        regex.lastIndex = 0;
        const frag = doc.createDocumentFragment();
        let lastIdx = 0;
        let match = regex.exec(val);
        while (match) {
            const prefixEnd = match.index + match[1].length;
            if (prefixEnd > lastIdx) {
                frag.appendChild(doc.createTextNode(val.slice(lastIdx, prefixEnd)));
            }
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'obs-tag';
            btn.setAttribute('data-tag', match[2]);
            btn.textContent = '#' + match[2];
            frag.appendChild(btn);
            lastIdx = regex.lastIndex;
            match = regex.exec(val);
        }
        if (lastIdx < val.length) {
            frag.appendChild(doc.createTextNode(val.slice(lastIdx)));
        }
        textNode.parentNode.replaceChild(frag, textNode);
    });
}

function assignHeadingIds(doc) {
    const counts = new Map();
    const headings = doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6');
    headings.forEach(h => {
        const base = slugifyHeading(h.textContent);
        const seen = counts.get(base) || 0;
        counts.set(base, seen + 1);
        h.id = seen === 0 ? base : base + '-' + seen;
    });
}

function enhanceCheckboxes(doc) {
    const inputs = doc.body.querySelectorAll('input[type="checkbox"]');
    inputs.forEach((box, idx) => {
        box.removeAttribute('disabled');
        box.className = 'obs-task-checkbox';
        box.setAttribute('data-task-index', String(idx));
        const li = box.closest('li');
        if (li) li.classList.add('task-list-item');
    });
}

function enforceOfflineMediaAndLinks(doc, notePath) {
    const images = doc.body.querySelectorAll('img');
    images.forEach(img => {
        const src = (img.getAttribute('src') || '').trim();
        if (/^https?:\/\//i.test(src) || src.startsWith('//')) {
            const badge = doc.createElement('span');
            badge.className = 'obs-blocked-media';
            badge.textContent = 'Remote image blocked (offline mode): ' + (img.getAttribute('alt') || src);
            badge.title = src;
            img.parentNode.replaceChild(badge, img);
            return;
        }
        if (src && !src.startsWith('/__vault__/') && !src.startsWith('data:') && !src.startsWith('app://')) {
            const rel = resolveRelativeVaultPath(notePath, src);
            if (rel) img.setAttribute('src', vaultAssetUrl(rel));
        }
    });

    const links = doc.body.querySelectorAll('a[href]');
    links.forEach(a => {
        if (a.classList.contains('obs-wikilink')) return;
        const href = (a.getAttribute('href') || '').trim();
        if (/^(?:https?:|mailto:|ftp:)/i.test(href)) {
            a.setAttribute('data-external-href', href);
            a.classList.add('obs-external-link');
            a.title = 'External link blocked in offline mode: ' + href;
        }
    });
}

export function renderObsidianNote(markdownText, context) {
    const ctx = context || {};
    const { entries, body } = splitFrontmatter(markdownText || '');
    const tokens = [];
    const html = renderMarkdown(body, {
        preprocess: (s) => encodeWikilinks(s, tokens),
        postProcessDoc: (doc) => {
            hydrateWikilinkTokens(doc, tokens, ctx);
            hydrateTags(doc);
            assignHeadingIds(doc);
            enhanceCheckboxes(doc);
            enforceOfflineMediaAndLinks(doc, ctx.notePath || '');
        }
    });
    return buildFrontmatterHtml(entries) + html;
}

export function extractHeadingsFromMarkdown(markdownText) {
    const { body } = splitFrontmatter(markdownText || '');
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    const headings = [];
    const counts = new Map();
    let inFence = false;
    let fenceChar = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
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
        const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (!m) continue;
        const text = m[2].trim();
        const base = slugifyHeading(text);
        const seen = counts.get(base) || 0;
        counts.set(base, seen + 1);
        headings.push({
            level: m[1].length,
            text,
            slug: seen === 0 ? base : base + '-' + seen,
            line: i + 1
        });
    }
    return headings;
}
