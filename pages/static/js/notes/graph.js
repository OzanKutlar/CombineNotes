/**
 * Offline interactive Canvas Vault Link Graph (Ctrl+G).
 * Uses a bounded force-directed layout with pan, zoom, node dragging, and click-to-open.
 */

import { callBridge } from './bridge.js';
import { state } from './state.js';
import { readThemeRgb, THEME_EVENT } from './theme.js';
import { showToast, showModalOverlay, hideModalOverlay, isModalOverlayOpen } from './modals.js';

const MAX_SIM_STEPS = 220;
const MAX_NODES = 600;
const LERP_CAMERA = 0.22;
const LERP_NODE = 0.24;
const LERP_REVEAL = 0.18;
const SETTLE_EPS = 0.004;

let graphNodes = [];
let graphEdges = [];
let animFrame = 0;
let simStep = 0;
let camX = 0;
let camY = 0;
let camZoom = 1;
let targetCamX = 0;
let targetCamY = 0;
let targetCamZoom = 1;
let graphReveal = 1;
let hoveredNode = null;
let draggedNode = null;
let panning = false;
let dragStartX = 0;
let dragStartY = 0;
let dragMoved = false;
let graphCallbacks = null;

function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function getCanvas() {
    return document.getElementById('graph-canvas');
}

export function isGraphOpen() {
    return isModalOverlayOpen(document.getElementById('graph-modal'));
}

export function closeGraphModal() {
    hideModalOverlay(document.getElementById('graph-modal'));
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

function stepCameraAndVisuals(nodes, edges, filter, reduced) {
    let moving = false;
    if (reduced) {
        camX = targetCamX;
        camY = targetCamY;
        camZoom = targetCamZoom;
        graphReveal = 1;
    } else {
        const dx = targetCamX - camX;
        const dy = targetCamY - camY;
        const dz = targetCamZoom - camZoom;
        if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2 || Math.abs(dz) > SETTLE_EPS) {
            camX += dx * LERP_CAMERA;
            camY += dy * LERP_CAMERA;
            camZoom += dz * LERP_CAMERA;
            moving = true;
        } else {
            camX = targetCamX;
            camY = targetCamY;
            camZoom = targetCamZoom;
        }
        if (1 - graphReveal > SETTLE_EPS) {
            graphReveal += (1 - graphReveal) * LERP_REVEAL;
            moving = true;
        } else {
            graphReveal = 1;
        }
    }

    const neighbors = new Set();
    if (hoveredNode) {
        neighbors.add(hoveredNode.id);
        for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            if (e.source.id === hoveredNode.id) neighbors.add(e.target.id);
            if (e.target.id === hoveredNode.id) neighbors.add(e.source.id);
        }
    }

    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const matchesFilter = !filter || n.label.toLowerCase().includes(filter) || n.id.toLowerCase().includes(filter);
        const isFocused = !hoveredNode || neighbors.has(n.id);
        const targetAlpha = (matchesFilter && isFocused) ? 1 : 0.16;
        const targetHover = hoveredNode === n ? 1 : (hoveredNode && neighbors.has(n.id) ? 0.4 : 0);
        if (reduced) {
            n._alpha = targetAlpha;
            n._hover = targetHover;
        } else {
            const dA = targetAlpha - n._alpha;
            const dH = targetHover - n._hover;
            if (Math.abs(dA) > SETTLE_EPS || Math.abs(dH) > SETTLE_EPS) {
                n._alpha += dA * LERP_NODE;
                n._hover += dH * LERP_NODE;
                moving = true;
            } else {
                n._alpha = targetAlpha;
                n._hover = targetHover;
            }
        }
        n._matchesFilter = matchesFilter;
    }

    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const hi = Boolean(hoveredNode && (e.source.id === hoveredNode.id || e.target.id === hoveredNode.id));
        const targetEdgeAlpha = hoveredNode ? (hi ? 0.92 : 0.12) : 0.52;
        if (typeof e._alpha !== 'number') e._alpha = targetEdgeAlpha;
        if (reduced) {
            e._alpha = targetEdgeAlpha;
        } else {
            const dE = targetEdgeAlpha - e._alpha;
            if (Math.abs(dE) > SETTLE_EPS) {
                e._alpha += dE * LERP_NODE;
                moving = true;
            } else {
                e._alpha = targetEdgeAlpha;
            }
        }
        e._hi = hi;
    }

    return moving;
}

function drawGraph(nodesArg, edgesArg) {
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

    const visible = (nodesArg && edgesArg) ? { nodes: nodesArg, edges: edgesArg } : visibleGraph();
    const { nodes, edges } = visible;
    const filter = (document.getElementById('graph-filter-input').value || '').trim().toLowerCase();

    const revealScale = 0.92 + 0.08 * graphReveal;
    ctx.translate(rect.width / 2 + camX, rect.height / 2 + camY);
    ctx.scale(camZoom * revealScale, camZoom * revealScale);

    edges.forEach(e => {
        const edgeAlpha = (typeof e._alpha === 'number' ? e._alpha : 0.52) * graphReveal;
        ctx.beginPath();
        ctx.moveTo(e.source.x, e.source.y);
        ctx.lineTo(e.target.x, e.target.y);
        ctx.strokeStyle = e._hi ? colorEdgeHi : colorEdge;
        ctx.globalAlpha = edgeAlpha;
        ctx.lineWidth = (e._hi ? 1.9 : 1.1) / camZoom;
        ctx.stroke();
    });

    ctx.font = Math.max(10, 12 / Math.sqrt(camZoom)) + 'px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';

    nodes.forEach(n => {
        const baseRadius = Math.min(14, 5 + Math.sqrt(n.degree || 0) * 2.2);
        const hoverFactor = typeof n._hover === 'number' ? n._hover : 0;
        const radius = baseRadius * (1 + hoverFactor * 0.28);
        const alpha = (typeof n._alpha === 'number' ? n._alpha : 1) * graphReveal;
        n._r = radius;

        const fillColor = n.id === state.activePath
            ? colorActive
            : (!n.exists ? colorGhost : colorNode);

        if (hoverFactor > 0.04) {
            ctx.beginPath();
            ctx.arc(n.x, n.y, radius + 6 * hoverFactor, 0, Math.PI * 2);
            ctx.fillStyle = fillColor;
            ctx.globalAlpha = hoverFactor * 0.24 * graphReveal;
            ctx.fill();
        }

        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = fillColor;
        ctx.fill();

        if (camZoom >= 0.55 || hoverFactor > 0.2 || (filter && n._matchesFilter)) {
            ctx.fillStyle = colorText;
            ctx.fillText(n.label, n.x, n.y + radius + 13 / Math.sqrt(camZoom));
        }
    });
    ctx.restore();
}

function tick() {
    if (!isGraphOpen()) {
        animFrame = 0;
        return;
    }
    const { nodes, edges } = visibleGraph();
    const filter = (document.getElementById('graph-filter-input').value || '').trim().toLowerCase();
    if (simStep < MAX_SIM_STEPS || draggedNode) {
        stepPhysics(nodes, edges);
        simStep += 1;
    }
    const animatingVisuals = stepCameraAndVisuals(nodes, edges, filter, prefersReducedMotion());
    drawGraph(nodes, edges);
    if (simStep < MAX_SIM_STEPS || draggedNode || panning || animatingVisuals) {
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
    showModalOverlay(modal);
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
                _r: 7,
                _alpha: 1,
                _hover: 0,
                _matchesFilter: true
            };
            nodeMap.set(obj.id, obj);
            return obj;
        });
        graphEdges = (data.edges || [])
            .map(e => ({ source: nodeMap.get(e.source), target: nodeMap.get(e.target), _alpha: 0.52, _hi: false }))
            .filter(e => e.source && e.target);

        const stats = document.getElementById('graph-stats');
        stats.textContent = graphNodes.length + ' notes · ' + graphEdges.length + ' links';
        camX = 0;
        camY = 0;
        targetCamX = 0;
        targetCamY = 0;
        camZoom = 1;
        targetCamZoom = 1;
        graphReveal = prefersReducedMotion() ? 1 : 0;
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
        targetCamX = 0;
        targetCamY = 0;
        targetCamZoom = 1;
        simStep = 0;
        ensureLoop();
    };
    document.getElementById('graph-filter-input').addEventListener('input', () => ensureLoop());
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
            const dx = e.clientX - dragStartX;
            const dy = e.clientY - dragStartY;
            camX += dx;
            camY += dy;
            targetCamX = camX;
            targetCamY = camY;
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            drawGraph();
            return;
        }
        const hit = findNodeAt(canvas, e.clientX, e.clientY);
        if (hit !== hoveredNode) {
            hoveredNode = hit;
            canvas.style.cursor = hit ? 'pointer' : 'grab';
            ensureLoop();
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
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left - rect.width / 2;
        const my = e.clientY - rect.top - rect.height / 2;
        const wx = (mx - targetCamX) / targetCamZoom;
        const wy = (my - targetCamY) / targetCamZoom;
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        const nextZoom = Math.max(0.25, Math.min(3.5, targetCamZoom * factor));
        targetCamX = mx - wx * nextZoom;
        targetCamY = my - wy * nextZoom;
        targetCamZoom = nextZoom;
        ensureLoop();
    }, { passive: false });
}
