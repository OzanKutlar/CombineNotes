/**
 * Offline interactive Canvas Vault Link Graph (Ctrl+G).
 * Uses a bounded force-directed layout with pan, zoom, node dragging, and click-to-open.
 */

import { callBridge } from './bridge.js';
import { state } from './state.js';
import { readThemeRgb, THEME_EVENT } from './theme.js';
import { showToast } from './modals.js';

const MAX_SIM_STEPS = 220;
const MAX_NODES = 600;

let graphNodes = [];
let graphEdges = [];
let animFrame = 0;
let simStep = 0;
let camX = 0;
let camY = 0;
let camZoom = 1;
let hoveredNode = null;
let draggedNode = null;
let panning = false;
let dragStartX = 0;
let dragStartY = 0;
let dragMoved = false;
let graphCallbacks = null;

function getCanvas() {
    return document.getElementById('graph-canvas');
}

export function isGraphOpen() {
    const modal = document.getElementById('graph-modal');
    return Boolean(modal && !modal.classList.contains('hidden'));
}

export function closeGraphModal() {
    const modal = document.getElementById('graph-modal');
    if (modal) modal.classList.add('hidden');
    if (animFrame) {
        cancelAnimationFrame(animFrame);
        animFrame = 0;
    }
}

function screenToWorld(canvas, sx, sy) {
    const rect = canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    return {
        x: (sx - cx - camX) / camZoom,
        y: (sy - cy - camY) / camZoom
    };
}

function visibleGraph() {
    const showUnresolved = document.getElementById('graph-show-unresolved').checked;
    const allowed = new Set();
    const nodes = graphNodes.filter(n => {
        if (!showUnresolved && !n.exists) return false;
        allowed.add(n.id);
        return true;
    });
    const edges = graphEdges.filter(e => allowed.has(e.source.id) && allowed.has(e.target.id));
    return { nodes, edges };
}

function stepPhysics(nodes, edges) {
    const n = nodes.length;
    const repulse = 3800;
    const springK = 0.015;
    const springLen = 115;
    const centerPull = 0.008;
    const damping = 0.84;

    for (let i = 0; i < n; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < n; j++) {
            const b = nodes[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const distSq = dx * dx + dy * dy + 25;
            const force = repulse / distSq;
            const dist = Math.sqrt(distSq);
            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;
            a.vx -= fx;
            a.vy -= fy;
            b.vx += fx;
            b.vy += fy;
        }
    }

    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const dx = e.target.x - e.source.x;
        const dy = e.target.y - e.source.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const force = (dist - springLen) * springK;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        e.source.vx += fx;
        e.source.vy += fy;
        e.target.vx -= fx;
        e.target.vy -= fy;
    }

    for (let i = 0; i < n; i++) {
        const node = nodes[i];
        if (node === draggedNode) {
            node.vx = 0;
            node.vy = 0;
            continue;
        }
        node.vx = (node.vx - node.x * centerPull) * damping;
        node.vy = (node.vy - node.y * centerPull) * damping;
        node.x += Math.max(-18, Math.min(18, node.vx));
        node.y += Math.max(-18, Math.min(18, node.vy));
    }
}

function drawGraph() {
    const canvas = getCanvas();
    if (!canvas || !isGraphOpen()) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
    }

    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const colorEdge = readThemeRgb('--gb-bg-light-3', '#665c54');
    const colorEdgeHi = readThemeRgb('--gb-aqua-accent', '#8ec07c');
    const colorNode = readThemeRgb('--gb-blue-accent', '#83a598');
    const colorActive = readThemeRgb('--gb-yellow-accent', '#fabd2f');
    const colorGhost = readThemeRgb('--gb-purple-accent', '#d3869b');
    const colorText = readThemeRgb('--gb-fg-light', '#ebdbb2');

    const { nodes, edges } = visibleGraph();
    const filter = (document.getElementById('graph-filter-input').value || '').trim().toLowerCase();
    const neighbors = new Set();
    if (hoveredNode) {
        neighbors.add(hoveredNode.id);
        edges.forEach(e => {
            if (e.source.id === hoveredNode.id) neighbors.add(e.target.id);
            if (e.target.id === hoveredNode.id) neighbors.add(e.source.id);
        });
    }

    ctx.translate(rect.width / 2 + camX, rect.height / 2 + camY);
    ctx.scale(camZoom, camZoom);

    edges.forEach(e => {
        const hi = hoveredNode && (e.source.id === hoveredNode.id || e.target.id === hoveredNode.id);
        ctx.beginPath();
        ctx.moveTo(e.source.x, e.source.y);
        ctx.lineTo(e.target.x, e.target.y);
        ctx.strokeStyle = hi ? colorEdgeHi : colorEdge;
        ctx.globalAlpha = hoveredNode ? (hi ? 0.9 : 0.14) : 0.55;
        ctx.lineWidth = hi ? 1.8 / camZoom : 1.1 / camZoom;
        ctx.stroke();
    });

    ctx.font = Math.max(10, 12 / Math.sqrt(camZoom)) + 'px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';

    nodes.forEach(n => {
        const radius = Math.min(14, 5 + Math.sqrt(n.degree || 0) * 2.2);
        n._r = radius;
        const matchesFilter = !filter || n.label.toLowerCase().includes(filter) || n.id.toLowerCase().includes(filter);
        const isFocused = !hoveredNode || neighbors.has(n.id);
        ctx.globalAlpha = (matchesFilter && isFocused) ? 1 : 0.18;

        ctx.beginPath();
        ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
        if (n.id === state.activePath) {
            ctx.fillStyle = colorActive;
        } else if (!n.exists) {
            ctx.fillStyle = colorGhost;
        } else {
            ctx.fillStyle = colorNode;
        }
        ctx.fill();

        if (camZoom >= 0.55 || hoveredNode === n || (filter && matchesFilter)) {
            ctx.fillStyle = colorText;
            ctx.fillText(n.label, n.x, n.y + radius + 13 / Math.sqrt(camZoom));
        }
    });
    ctx.restore();
}

function tick() {
    if (!isGraphOpen()) return;
    const { nodes, edges } = visibleGraph();
    if (simStep < MAX_SIM_STEPS || draggedNode) {
        stepPhysics(nodes, edges);
        simStep += 1;
    }
    drawGraph();
    if (simStep < MAX_SIM_STEPS || draggedNode || panning) {
        animFrame = requestAnimationFrame(tick);
    } else {
        animFrame = 0;
    }
}

function ensureLoop() {
    if (!animFrame) animFrame = requestAnimationFrame(tick);
}

function findNodeAt(canvas, clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const pt = screenToWorld(canvas, clientX - rect.left, clientY - rect.top);
    const { nodes } = visibleGraph();
    for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        const r = (n._r || 7) + 4 / camZoom;
        const dx = pt.x - n.x;
        const dy = pt.y - n.y;
        if (dx * dx + dy * dy <= r * r) return n;
    }
    return null;
}

export async function openGraphModal() {
    const modal = document.getElementById('graph-modal');
    modal.classList.remove('hidden');
    try {
        const data = await callBridge('getGraph', {});
        const rawNodes = (data.nodes || []).slice(0, MAX_NODES);
        const nodeMap = new Map();
        const count = Math.max(1, rawNodes.length);
        const ringRadius = Math.min(280, 60 + count * 8);
        graphNodes = rawNodes.map((n, idx) => {
            const angle = (idx / count) * Math.PI * 2;
            const obj = {
                ...n,
                x: Math.cos(angle) * ringRadius,
                y: Math.sin(angle) * ringRadius,
                vx: 0,
                vy: 0,
                _r: 7
            };
            nodeMap.set(obj.id, obj);
            return obj;
        });
        graphEdges = (data.edges || [])
            .map(e => ({ source: nodeMap.get(e.source), target: nodeMap.get(e.target) }))
            .filter(e => e.source && e.target);

        const stats = document.getElementById('graph-stats');
        stats.textContent = graphNodes.length + ' notes · ' + graphEdges.length + ' links';
        camX = 0;
        camY = 0;
        camZoom = 1;
        simStep = 0;
        hoveredNode = null;
        ensureLoop();
    } catch (err) {
        showToast('Could not build graph: ' + err.message, { kind: 'error' });
        closeGraphModal();
    }
}

export function wireGraphModal(cbs) {
    graphCallbacks = cbs;
    const modal = document.getElementById('graph-modal');
    const canvas = getCanvas();

    document.getElementById('graph-close-btn').onclick = closeGraphModal;
    document.getElementById('graph-reset-btn').onclick = () => {
        camX = 0;
        camY = 0;
        camZoom = 1;
        simStep = 0;
        ensureLoop();
    };
    document.getElementById('graph-filter-input').addEventListener('input', () => drawGraph());
    document.getElementById('graph-show-unresolved').addEventListener('change', () => {
        simStep = 0;
        ensureLoop();
    });
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeGraphModal();
    });
    window.addEventListener(THEME_EVENT, () => {
        if (isGraphOpen()) drawGraph();
    });

    canvas.addEventListener('mousedown', (e) => {
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        dragMoved = false;
        const hit = findNodeAt(canvas, e.clientX, e.clientY);
        if (hit) {
            draggedNode = hit;
            ensureLoop();
        } else {
            panning = true;
        }
    });

    window.addEventListener('mousemove', (e) => {
        if (!isGraphOpen()) return;
        if (Math.abs(e.clientX - dragStartX) > 4 || Math.abs(e.clientY - dragStartY) > 4) {
            dragMoved = true;
        }
        if (draggedNode) {
            const rect = canvas.getBoundingClientRect();
            const pt = screenToWorld(canvas, e.clientX - rect.left, e.clientY - rect.top);
            draggedNode.x = pt.x;
            draggedNode.y = pt.y;
            drawGraph();
            return;
        }
        if (panning) {
            camX += e.clientX - dragStartX;
            camY += e.clientY - dragStartY;
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            drawGraph();
            return;
        }
        const hit = findNodeAt(canvas, e.clientX, e.clientY);
        if (hit !== hoveredNode) {
            hoveredNode = hit;
            canvas.style.cursor = hit ? 'pointer' : 'grab';
            drawGraph();
        }
    });

    window.addEventListener('mouseup', () => {
        if (!isGraphOpen()) return;
        if (draggedNode && !dragMoved && graphCallbacks) {
            const target = draggedNode;
            draggedNode = null;
            closeGraphModal();
            if (target.exists) {
                graphCallbacks.onOpenNote(target.id);
            } else {
                graphCallbacks.onOpenWikilink(target.target_name || target.label, '');
            }
            return;
        }
        draggedNode = null;
        panning = false;
    });

    canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        camZoom = Math.max(0.25, Math.min(3.5, camZoom * factor));
        drawGraph();
    }, { passive: false });
}
