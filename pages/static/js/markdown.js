/**
 * Shared offline Markdown renderer ported from CombineWebUI.
 *
 * Preserves CombineWebUI's exact LaTeX symbol map, GitHub Alert callouts
 * ([!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]), and collapsible
 * fenced codeblock chrome (enhanceCodeBlocks).
 *
 * Uses local vendored `marked` + `DOMPurify` when installed in
 * pages/static/vendor/, and seamlessly falls back to a built-in, zero-dependency,
 * XSS-safe GFM Markdown parser when vendor libraries are absent.
 */

import { enhanceCodeBlocks } from './codeblock.js';

const MAX_MD_LINES = 50000;

const LATEX_SYMBOL_MAP = [
    { pattern: /\\(?:rightarrow|to)\b/g, replacement: '\u2192' },
    { pattern: /\\(?:leftarrow|gets)\b/g, replacement: '\u2190' },
    { pattern: /\\(?:Rightarrow|implies)\b/g, replacement: '\u21d2' },
    { pattern: /\\Leftarrow\b/g, replacement: '\u21d0' },
    { pattern: /\\(?:leftrightarrow|iff)\b/g, replacement: '\u2194' },
    { pattern: /\\Leftrightarrow\b/g, replacement: '\u21d4' },
    { pattern: /\\uparrow\b/g, replacement: '\u2191' },
    { pattern: /\\downarrow\b/g, replacement: '\u2193' },
    { pattern: /\\mapsto\b/g, replacement: '\u21a6' },
    { pattern: /\\(?:le|leq)\b/g, replacement: '\u2264' },
    { pattern: /\\(?:ge|geq)\b/g, replacement: '\u2265' },
    { pattern: /\\(?:neq|ne)\b/g, replacement: '\u2260' },
    { pattern: /\\approx\b/g, replacement: '\u2248' },
    { pattern: /\\pm\b/g, replacement: '\u00b1' },
    { pattern: /\\times\b/g, replacement: '\u00d7' },
    { pattern: /\\cdot\b/g, replacement: '\u00b7' },
    { pattern: /\\(?:dots|cdots|ldots)\b/g, replacement: '\u2026' },
    { pattern: /\\in\b/g, replacement: '\u2208' },
    { pattern: /\\notin\b/g, replacement: '\u2209' },
    { pattern: /\\subset\b/g, replacement: '\u2282' },
    { pattern: /\\subseteq\b/g, replacement: '\u2286' },
    { pattern: /\\forall\b/g, replacement: '\u2200' },
    { pattern: /\\exists\b/g, replacement: '\u2203' },
    { pattern: /\\infty\b/g, replacement: '\u221e' }
];

const ALERT_ICONS = {
    NOTE: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M12 16v-4"></path><path d="M12 8h.01"></path></svg>',
    TIP: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.9 1.2 1.5 1.5 2.5"></path><path d="M9 18h6"></path><path d="M10 22h4"></path></svg>',
    IMPORTANT: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>',
    WARNING: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path></svg>',
    CAUTION: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"></polygon><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>'
};

export function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function replaceLatexSymbols(text) {
    if (typeof text !== 'string' || !text) return '';
    const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
    for (let i = 0; i < parts.length; i += 2) {
        let seg = parts[i];
        if (!seg) continue;
        seg = seg.replace(/\$\$?([\s\S]*?)\$\$/g, (_match, inner) => {
            let transformed = inner;
            for (const sym of LATEX_SYMBOL_MAP) {
                transformed = transformed.replace(sym.pattern, sym.replacement);
            }
            return transformed.trim();
        });
        for (const sym of LATEX_SYMBOL_MAP) {
            seg = seg.replace(sym.pattern, sym.replacement);
        }
        parts[i] = seg;
    }
    return parts.join('');
}

function sanitizeUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '#';
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('javascript:') || lower.startsWith('vbscript:') || lower.startsWith('data:text/html')) {
        return '#';
    }
    return trimmed;
}

function renderInline(raw) {
    const codeTokens = [];
    let text = String(raw || '').replace(/(`+)([^`]+?)\1/g, (_m, _ticks, inner) => {
        const id = '\u0000CODE' + codeTokens.length + '\u0000';
        codeTokens.push('<code>' + escapeHtml(inner) + '</code>');
        return id;
    });

    text = escapeHtml(text);

    // Images ![alt](src)
    text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_m, alt, src, title) => {
        const safeSrc = escapeHtml(sanitizeUrl(src));
        const titleAttr = title ? ' title="' + escapeHtml(title) + '"' : '';
        return '<img src="' + safeSrc + '" alt="' + alt + '"' + titleAttr + '>';
    });

    // Links [label](href)
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_m, label, href, title) => {
        const safeHref = escapeHtml(sanitizeUrl(href));
        const titleAttr = title ? ' title="' + escapeHtml(title) + '"' : '';
        return '<a href="' + safeHref + '"' + titleAttr + '>' + label + '</a>';
    });

    // Bold + italic, bold, italic, strikethrough, Obsidian highlight
    text = text.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__(.+?)__/g, '<strong>$1</strong>');
    text = text.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>');
    text = text.replace(/(?<!\w)_([^_\n]+?)_(?!\w)/g, '<em>$1</em>');
    text = text.replace(/~~(.+?)~~/g, '<del>$1</del>');
    text = text.replace(/==(.+?)==/g, '<mark>$1</mark>');

    text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
    return text;
}

function isTableDivider(line) {
    return /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map(cell => cell.trim());
}

function parseTableAlignments(dividerLine) {
    return splitTableRow(dividerLine).map(cell => {
        const left = cell.startsWith(':');
        const right = cell.endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        return 'left';
    });
}

function isBlockStart(lines, i) {
    const line = lines[i];
    if (!line.trim()) return true;
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) return true;
    if (/^#{1,6}\s+/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>/.test(line)) return true;
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) return true;
    if (i + 1 < lines.length && line.indexOf('|') !== -1 && isTableDivider(lines[i + 1])) return true;
    return false;
}

function renderListBlock(lines, startIndex) {
    const firstMatch = lines[startIndex].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    const isOrdered = /^\d+\./.test(firstMatch[2]);
    const tag = isOrdered ? 'ol' : 'ul';
    const items = [];
    let i = startIndex;

    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) break;
        const match = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (!match) break;
        const currentOrdered = /^\d+\./.test(match[2]);
        if (currentOrdered !== isOrdered && match[1].length === firstMatch[1].length) break;
        const indent = match[1].length;
        let body = match[3];
        let cls = '';
        const taskMatch = body.match(/^\[([ xX])\]\s*(.*)$/);
        if (taskMatch) {
            const checked = taskMatch[1].toLowerCase() === 'x' ? ' checked' : '';
            cls = ' class="task-list-item"';
            body = '<input type="checkbox" disabled' + checked + '><span>' + renderInline(taskMatch[2]) + '</span>';
        } else {
            body = renderInline(body);
        }
        const padStyle = indent >= 2 ? ' style="margin-left:' + Math.min(indent * 8, 96) + 'px"' : '';
        items.push('<li' + cls + padStyle + '>' + body + '</li>');
        i += 1;
    }
    return { html: '<' + tag + '>' + items.join('') + '</' + tag + '>', nextIndex: i };
}

/**
 * Built-in, zero-dependency, XSS-safe GFM Markdown parser.
 * Used automatically whenever optional local marked.min.js / purify.min.js are not installed.
 */
export function parseGfmSafe(markdownText) {
    const lines = String(markdownText || '').replace(/\r\n?/g, '\n').split('\n');
    const limit = Math.min(lines.length, MAX_MD_LINES);
    const out = [];
    let i = 0;

    while (i < limit) {
        const line = lines[i];
        if (!line.trim()) {
            i += 1;
            continue;
        }

        // Fenced code blocks
        const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s]*).*$/);
        if (fenceMatch) {
            const fenceChar = fenceMatch[1][0];
            const fenceLen = fenceMatch[1].length;
            const lang = fenceMatch[2] || '';
            const codeLines = [];
            i += 1;
            while (i < limit) {
                const closeMatch = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
                if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
                    i += 1;
                    break;
                }
                codeLines.push(lines[i]);
                i += 1;
            }
            const langClass = lang ? ' class="language-' + escapeHtml(lang) + '"' : '';
            out.push('<pre><code' + langClass + '>' + escapeHtml(codeLines.join('\n')) + '</code></pre>');
            continue;
        }

        // Headings
        const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (headingMatch) {
            const level = headingMatch[1].length;
            out.push('<h' + level + '>' + renderInline(headingMatch[2]) + '</h' + level + '>');
            i += 1;
            continue;
        }

        // Horizontal rules
        if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
            out.push('<hr>');
            i += 1;
            continue;
        }

        // Blockquotes (including GitHub Alerts)
        if (/^\s{0,3}>/.test(line)) {
            const quoteLines = [];
            while (i < limit && /^\s{0,3}>/.test(lines[i])) {
                quoteLines.push(lines[i].replace(/^\s{0,3}> ?/, ''));
                i += 1;
            }
            out.push('<blockquote>' + parseGfmSafe(quoteLines.join('\n')) + '</blockquote>');
            continue;
        }

        // GFM Tables
        if (i + 1 < limit && line.indexOf('|') !== -1 && isTableDivider(lines[i + 1])) {
            const headers = splitTableRow(line);
            const aligns = parseTableAlignments(lines[i + 1]);
            i += 2;
            const bodyRows = [];
            while (i < limit && lines[i].trim() && lines[i].indexOf('|') !== -1) {
                bodyRows.push(splitTableRow(lines[i]));
                i += 1;
            }
            const ths = headers.map((cell, idx) => {
                const align = aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '';
                return '<th' + align + '>' + renderInline(cell) + '</th>';
            }).join('');
            const trs = bodyRows.map(row => {
                const tds = headers.map((_h, idx) => {
                    const align = aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '';
                    return '<td' + align + '>' + renderInline(row[idx] || '') + '</td>';
                }).join('');
                return '<tr>' + tds + '</tr>';
            }).join('');
            out.push('<table><thead><tr>' + ths + '</tr></thead><tbody>' + trs + '</tbody></table>');
            continue;
        }

        // Lists
        if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
            const res = renderListBlock(lines, i);
            out.push(res.html);
            i = res.nextIndex;
            continue;
        }

        // Paragraph
        const paraLines = [line];
        i += 1;
        while (i < limit && !isBlockStart(lines, i)) {
            paraLines.push(lines[i]);
            i += 1;
        }
        out.push('<p>' + paraLines.map(renderInline).join('<br>') + '</p>');
    }
    return out.join('\n');
}

function parseToSafeHtml(text) {
    if (window.marked && typeof window.marked.parse === 'function' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
        if (typeof window.marked.setOptions === 'function') {
            window.marked.setOptions({ breaks: true, gfm: true });
        }
        return window.DOMPurify.sanitize(window.marked.parse(text));
    }
    return parseGfmSafe(text);
}

function transformGitHubAlerts(doc) {
    const blockquotes = doc.querySelectorAll('blockquote');
    blockquotes.forEach(bq => {
        const firstP = bq.querySelector('p:first-child');
        if (!firstP) return;
        const match = firstP.innerHTML.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br\s*\/?>|\n)?([\s\S]*)$/i);
        if (!match) return;
        const type = match[1].toUpperCase();
        const restOfP = match[2];
        const alertDiv = doc.createElement('div');
        alertDiv.className = 'github-alert github-alert-' + type.toLowerCase();

        const titleDiv = doc.createElement('div');
        titleDiv.className = 'github-alert-title';
        titleDiv.innerHTML = (ALERT_ICONS[type] || '') + '<span>' + type + '</span>';

        const contentDiv = doc.createElement('div');
        contentDiv.className = 'github-alert-body';

        firstP.innerHTML = restOfP;
        while (bq.firstChild) {
            contentDiv.appendChild(bq.firstChild);
        }
        if (!restOfP.trim() && contentDiv.firstChild === firstP && !firstP.childNodes.length) {
            firstP.remove();
        }
        alertDiv.appendChild(titleDiv);
        alertDiv.appendChild(contentDiv);
        bq.parentNode.replaceChild(alertDiv, bq);
    });
}

/**
 * Renders Markdown into sanitized HTML with LaTeX symbols, GitHub Alerts,
 * optional caller post-processing, and collapsible codeblock headers.
 */
export function renderMarkdown(text, options) {
    const opts = options || {};
    let input = replaceLatexSymbols(text || '');
    if (typeof opts.preprocess === 'function') {
        input = opts.preprocess(input);
    }
    const cleanHtml = parseToSafeHtml(input);
    const parser = new DOMParser();
    const doc = parser.parseFromString(cleanHtml, 'text/html');

    transformGitHubAlerts(doc);

    if (typeof opts.postProcessDoc === 'function') {
        opts.postProcessDoc(doc);
    }
    if (opts.enhanceCode !== false) {
        enhanceCodeBlocks(doc);
    }
    return doc.body.innerHTML;
}
