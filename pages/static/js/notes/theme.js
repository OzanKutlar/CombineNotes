/**
 * Standalone Gruvbox theme controller for CombineNotes.
 */

export const THEMES = [
    { id: 'dark', label: 'Gruvbox Dark', meta: '#1d2021' },
    { id: 'hard', label: 'Midnight Hard', meta: '#0a0b0c' },
    { id: 'light', label: 'Gruvbox Light', meta: '#f9f5d7' }
];

const STORAGE_KEY = 'combine_notes_theme_v1';
const THEME_TRANSITION_MS = 300;
export const THEME_EVENT = 'cn:theme-changed';

let themeTransitionTimer = null;

function triggerThemeCrossfade() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return;
    }
    const root = document.documentElement;
    root.classList.add('theme-transitioning');
    clearTimeout(themeTransitionTimer);
    themeTransitionTimer = setTimeout(() => {
        root.classList.remove('theme-transitioning');
        themeTransitionTimer = null;
    }, THEME_TRANSITION_MS);
}

export function normalizeTheme(id) {
    return THEMES.some(t => t.id === id) ? id : 'dark';
}

export function getThemeInfo(id) {
    const norm = normalizeTheme(id);
    return THEMES.find(t => t.id === norm) || THEMES[0];
}

export function currentTheme() {
    return normalizeTheme(document.documentElement.getAttribute('data-theme'));
}

export function applyTheme(id, options) {
    const theme = normalizeTheme(id);
    const silent = Boolean(options && options.silent === true);
    if (!silent) {
        triggerThemeCrossfade();
    }
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', getThemeInfo(theme).meta);
    try {
        localStorage.setItem(STORAGE_KEY, theme);
    } catch (_e) {
        // Ignore restricted storage.
    }
    if (!options || options.silent !== true) {
        window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { theme } }));
    }
    return theme;
}

export function cycleTheme() {
    const active = currentTheme();
    const idx = THEMES.findIndex(t => t.id === active);
    const next = THEMES[(idx + 1) % THEMES.length];
    return applyTheme(next.id);
}

export function readThemeRgb(token, fallback) {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    if (!raw) return fallback || '#ebdbb2';
    const parts = raw.split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some(n => !Number.isFinite(n))) return fallback || '#ebdbb2';
    return 'rgb(' + parts[0] + ',' + parts[1] + ',' + parts[2] + ')';
}
