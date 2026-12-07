import { fitImageToView } from './background.js';
import { registerCleanup } from './moduleRegistry.js';
import { getCy } from './core.js';
import { withTemporaryPanning } from './modes.js';

const STORAGE_KEY = 'linkvision:map-presentation';
let active = false;
let restored = false;
let nativeActive = false;
let leavingPage = false;
let nativePending = false;
let resizeFrame = null;

function rememberPresentation() {
    try {
        if (active) sessionStorage.setItem(STORAGE_KEY, window.location.pathname);
        else if (sessionStorage.getItem(STORAGE_KEY) === window.location.pathname) sessionStorage.removeItem(STORAGE_KEY);
    } catch { /* Presentation still works with storage disabled. */ }
}

function wasPresenting() {
    try { return sessionStorage.getItem(STORAGE_KEY) === window.location.pathname; }
    catch { return false; }
}

function setFullscreenLayout(enabled) {
    active = enabled;
    document.documentElement.classList.toggle('map-presentation', enabled);
    document.getElementById('sidebar')?.classList.toggle('fullscreen-hidden', enabled);
    document.querySelector('.toolbar-shell')?.classList.toggle('fullscreen-hidden', enabled);
    document.querySelector('.mobile-menu-toggle')?.classList.toggle('fullscreen-hidden', enabled);
    document.querySelector('.map-bottom-bar')?.classList.toggle('fullscreen-hidden', enabled);
    document.querySelector('.map-container')?.classList.toggle('fullscreen-map', enabled);

    const exitButton = document.getElementById('exitFullscreenBtn');
    if (exitButton) exitButton.style.display = enabled ? 'flex' : 'none';
    document.querySelectorAll('[data-map-action="fullscreen"]').forEach(button => {
        const icon = button.querySelector('i');
        if (icon) icon.className = `fas fa-${enabled ? 'compress' : 'expand'}${button.classList.contains('dropdown-item') ? ' fa-fw me-2' : ''}`;
        button.setAttribute('aria-pressed', String(enabled));
    });
}

function resizeMap(fit = false, previousSize = null) {
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = null;
            const cy = getCy();
            if (!cy || cy.destroyed()) return;
            cy.resize();
            if (fit) {
                withTemporaryPanning(cy, () => fitImageToView(cy.elements(':visible')));
            } else if (previousSize) {
                // Keep the same point in the center if the browser viewport
                // grows when a restored presentation enters native fullscreen.
                const pan = cy.pan();
                withTemporaryPanning(cy, () => cy.pan({
                    x: pan.x + (cy.width() - previousSize.width) / 2,
                    y: pan.y + (cy.height() - previousSize.height) / 2,
                }));
            }
        });
    });
}

function handleFullscreenChange() {
    const fullscreen = document.fullscreenElement === document.documentElement;
    const exited = nativeActive && !fullscreen;
    nativeActive = fullscreen;
    if (!active || leavingPage) return;
    if (exited) {
        restored = false;
        setFullscreenLayout(false);
        rememberPresentation();
        resizeMap();
    }
}

function handlePageHide() {
    leavingPage = true;
}

function handlePageShow(event) {
    leavingPage = false;
    if (event.persisted && active && !document.fullscreenElement) {
        nativeActive = false;
        restored = true;
        resizeMap();
    }
}

function prepareForReload() {
    rememberPresentation();
    leavingPage = true;
}

function handleShortcut(event) {
    if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.target?.closest?.('input, textarea, select, [role="textbox"]') || event.target?.isContentEditable) return;
    if (document.querySelector('.modal.show, dialog[open]') || window.linkGeometryEditing) return;
    if (event.code === 'KeyF') {
        event.preventDefault();
        toggleFullscreen();
    } else if (event.key === 'Escape' && active && !document.fullscreenElement) {
        event.preventDefault();
        exitFullscreen();
    }
}

export function initFullscreen() {
    cleanup();
    nativeActive = document.fullscreenElement === document.documentElement;
    restored = !nativeActive && wasPresenting();
    setFullscreenLayout(nativeActive || restored);
    if (active) resizeMap();
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('keydown', handleShortcut);
    document.getElementById('exitFullscreenBtn')?.addEventListener('click', exitFullscreen);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('linkvision:before-auto-reload', prepareForReload);
}

export function cleanup() {
    document.removeEventListener('fullscreenchange', handleFullscreenChange);
    document.removeEventListener('keydown', handleShortcut);
    document.getElementById('exitFullscreenBtn')?.removeEventListener('click', exitFullscreen);
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('pageshow', handlePageShow);
    window.removeEventListener('linkvision:before-auto-reload', prepareForReload);
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    resizeFrame = null;
    leavingPage = false;
    nativeActive = false;
    restored = false;
    if (active) setFullscreenLayout(false);
}

async function enterNativeFullscreen(fit, previousSize) {
    const root = document.documentElement;
    nativePending = true;
    try {
        if (root.requestFullscreen) await root.requestFullscreen();
    } catch (error) {
        console.debug('Native fullscreen unavailable:', error.message);
    } finally {
        nativePending = false;
        if (active) resizeMap(fit, previousSize);
    }
}

function toggleFullscreen() {
    if (nativePending) return;
    if (active && !restored) {
        exitFullscreen();
        return;
    }
    const fit = !active;
    const cy = getCy();
    const previousSize = !fit && cy ? { width: cy.width(), height: cy.height() } : null;
    restored = false;
    setFullscreenLayout(true);
    rememberPresentation();
    // Native fullscreen is only requested in response to a click or keypress.
    enterNativeFullscreen(fit, previousSize);
}

function exitFullscreen() {
    restored = false;
    setFullscreenLayout(false);
    rememberPresentation();
    if (document.fullscreenElement === document.documentElement) {
        document.exitFullscreen().catch(error => console.debug('Exit fullscreen failed:', error.message));
    }
    resizeMap();
}

window.toggleFullscreen = toggleFullscreen;
window.exitFullscreen = exitFullscreen;
registerCleanup(cleanup);
