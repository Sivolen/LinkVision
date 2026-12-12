import { alignmentRadius, guideSegments, indexAlignmentBoxes, solveAlignment, translateBox } from './geometry.js';
import { createAlignmentOverlay } from './overlay.js';

const DEFAULTS = { guides: true, magnet: true, spacing: true, sensitivity: 'standard', grid: false };
const BOX_OPTIONS = { includeLabels: false, includeOverlays: false, includeUnderlays: false };
const CANCEL_EVENTS = [
    'linkvision:mode-changed', 'linkvision:link-mode-changed',
    'linkvision:drag-lock-changed', 'linkvision:edit-permission-changed', 'blur',
];

function installSettings() {
    const key = `linkvision:alignment:${window.currentUserId ?? 'anonymous'}`;
    const settings = { ...DEFAULTS };
    try {
        const stored = JSON.parse(localStorage.getItem(key)) || {};
        for (const [name, value] of Object.entries(DEFAULTS)) {
            if (typeof value === 'boolean' && typeof stored[name] === 'boolean') settings[name] = stored[name];
        }
        if (['low', 'standard', 'high'].includes(stored.sensitivity)) settings.sensitivity = stored.sensitivity;
    } catch { /* Storage is optional. */ }
    const panel = document.getElementById('mapAlignmentPanel');
    function change({ target }) {
        const name = target.dataset.alignmentSetting;
        if (!(name in DEFAULTS)) return;
        settings[name] = target.type === 'checkbox' ? target.checked : target.value;
        try { localStorage.setItem(key, JSON.stringify(settings)); } catch { /* Keep current session. */ }
    }
    panel?.querySelectorAll('[data-alignment-setting]').forEach(field => {
        const value = settings[field.dataset.alignmentSetting];
        if (field.type === 'checkbox') field.checked = value;
        else field.value = value;
    });
    panel?.addEventListener('change', change);
    return { settings, cleanup: () => panel?.removeEventListener('change', change) };
}

function makeReferenceIndex(cy, excluded) {
    const boxes = [];
    cy.nodes().forEach(node => {
        if (excluded.has(node) || !node.visible() || !node.interactive() && !node.locked()) return;
        const box = node.boundingBox(BOX_OPTIONS);
        if (!Number.isFinite(box.x1) || box.w <= 0 || box.h <= 0) return;
        boxes.push({ ...box, id: node.id() });
    });
    return indexAlignmentBoxes(boxes, Math.min(128 / cy.zoom(), 256));
}

// Cytoscape emits grabon/dragfreeon only on the pointer's target, while
// grab/drag/dragfree also fire on the other nodes involved in the native drag.
export function initAlignmentDrag(cy, { canDrag, boundPosition, gridStep, onCommit }) {
    const { settings, cleanup: cleanupSettings } = installSettings();
    const container = cy.container();
    let active, overlay;

    function grab(event) {
        if (!event.originalEvent || !event.position || !canDrag()) return;
        clear();
        const target = event.target;
        const grabbed = target.selected() || target.isParent() || target.isChild()
            ? cy.nodes(':grabbed') : target;
        if (!grabbed.has(target)) return;
        const roots = grabbed.filter(node => !node.ancestors().anySame(grabbed));
        const reference = roots.has(target) ? target : roots[0];
        if (!reference) return;
        const leaves = grabbed.union(grabbed.descendants()).filter(node => !node.isParent());
        const original = new Map(leaves.map(node => [node, { ...node.position() }]));
        const origin = { ...reference.position() };
        const lo = boundPosition({ x: -Infinity, y: -Infinity });
        const hi = boundPosition({ x: Infinity, y: Infinity });
        const ranges = { x: [-Infinity, Infinity], y: [-Infinity, Infinity] };
        for (const pos of original.values()) {
            for (const axis of ['x', 'y']) {
                ranges[axis][0] = Math.max(ranges[axis][0], Math.min(0, lo[axis] - pos[axis]));
                ranges[axis][1] = Math.min(ranges[axis][1], Math.max(0, hi[axis] - pos[axis]));
            }
        }
        active = {
            target, grabbed, reference, original, origin, ranges, pointer: event.position, locks: {},
            box: settings.guides || settings.spacing ? roots.filter(node => node.visible()).boundingBox(BOX_OPTIONS) : null,
        };
        cy.on('position', 'node', drag);
        cy.on('viewport resize', onViewport);
    }

    function translate(state, offset) {
        const pos = state.reference.position();
        const x = state.origin.x + offset.x - pos.x;
        const y = state.origin.y + offset.y - pos.y;
        if (Math.abs(x) > 1e-8 || Math.abs(y) > 1e-8) state.grabbed.silentShift({ x, y });
    }

    function constrain(state, x, y) {
        return {
            x: Math.max(state.ranges.x[0], Math.min(state.ranges.x[1], x)),
            y: Math.max(state.ranges.y[0], Math.min(state.ranges.y[1], y)),
        };
    }

    function drag(event) {
        const state = active;
        const pointerEvent = event.originalEvent;
        if (!state || !pointerEvent || !event.position || pointerEvent === state.lastPointerEvent
            || !state.grabbed.has(event.target)) return;
        // The native renderer has shifted the whole set and is now publishing
        // its per-node position events. Correct it once before its next draw.
        // Cytoscape already schedules that draw and sends the position events.
        state.lastPointerEvent = pointerEvent;
        if (state.cancelled || !canDrag()) {
            cancel();
            return;
        }
        const { pointer } = state;
        const x = event.position.x - pointer.x, y = event.position.y - pointer.y;
        const raw = constrain(state, x, y);
        const guides = settings.guides && Boolean(state.box);
        const spacing = settings.spacing && Boolean(state.box);
        // With the options disabled there is no index, overlay or candidate search.
        if (!(guides || spacing || settings.grid)) {
            if (raw.x !== x || raw.y !== y) translate(state, raw);
            return;
        }
        const zoom = cy.zoom(), pan = cy.pan();
        const { origin } = state;
        const box = state.box && translateBox(state.box, raw);
        let targets = [];
        if (guides || spacing) {
            state.index ??= makeReferenceIndex(cy, state.grabbed.union(state.grabbed.ancestors()).union(state.grabbed.descendants()));
            const radius = alignmentRadius(zoom);
            targets = state.index({ x1: box.x1 - radius, x2: box.x2 + radius, y1: box.y1 - radius, y2: box.y2 + radius });
        }
        const result = solveAlignment({
            box, targets, zoom, settings: { ...settings, guides, spacing }, locks: state.locks, bypass: pointerEvent.altKey,
            grid: settings.grid ? { point: { x: origin.x + raw.x, y: origin.y + raw.y }, step: gridStep } : null,
            limits: { x: state.ranges.x.map(value => value - raw.x), y: state.ranges.y.map(value => value - raw.y) },
        });
        state.locks = { x: result.x.lock, y: result.y.lock };
        const offset = constrain(state, raw.x + result.x.delta, raw.y + result.y.delta);
        translate(state, offset);
        const moved = state.box && translateBox(state.box, offset);
        const segments = ['x', 'y'].flatMap(axis => guideSegments(result[axis].guide, moved, axis, zoom));
        state.segments = segments;
        if (segments.length) overlay ??= createAlignmentOverlay(container);
        overlay?.draw(segments, zoom, pan);
    }

    function clear() {
        if (active) {
            cy.off('position', 'node', drag);
            cy.off('viewport resize', onViewport);
        }
        active = undefined;
        overlay?.remove();
        overlay = undefined;
    }

    function cancel() {
        if (!active) return;
        active.cancelled = true;
        cy.batch(() => {
            for (const [node, pos] of active.original) {
                if (!node.removed() && !node.locked()) node.position(pos);
            }
        });
        overlay?.remove();
        overlay = undefined;
    }

    function finish(event) {
        const state = active;
        if (!state || event.target !== state.target) return;
        if (event.originalEvent?.type === 'touchcancel' || !canDrag()) cancel();
        clear();
        if (state.cancelled) return;
        const moved = [...state.original].filter(([node, pos]) => {
            if (node.removed()) return false;
            const current = node.position();
            return Math.abs(current.x - pos.x) > 1e-8 || Math.abs(current.y - pos.y) > 1e-8;
        }).map(([node]) => node);
        if (moved.length) onCommit(moved, state.target, state.original);
    }

    function free() {
        const state = active;
        // dragfreeon follows freeon in the same native event. A click has only freeon.
        queueMicrotask(() => { if (active === state) clear(); });
    }

    function onKey(event) {
        if (event.key === 'Escape' && active) cancel();
    }

    function refreshIndex() {
        if (!active) return;
        active.index = undefined;
        active.locks = {};
        active.segments = [];
        if (!active.target.visible() || active.target.removed()) cancel();
        overlay?.remove();
        overlay = undefined;
    }

    function onViewport() {
        if (overlay && active?.segments) overlay.draw(active.segments, cy.zoom(), cy.pan());
    }

    function onRemove(event) {
        if (!active) return;
        if (active.original.has(event.target) || event.target === active.target) cancel();
        else refreshIndex();
    }

    cy.on('grabon', 'node', grab);
    cy.on('dragfreeon', 'node', finish);
    cy.on('freeon', 'node', free);
    cy.on('remove', 'node', onRemove);
    cy.on('layoutstart', cancel);
    window.addEventListener('keydown', onKey);
    window.addEventListener('linkvision:map-filter-changed', refreshIndex);
    container.addEventListener('touchcancel', cancel, true);
    CANCEL_EVENTS.forEach(type => window.addEventListener(type, cancel));

    function cleanup() {
        clear();
        cy.off('grabon', 'node', grab);
        cy.off('dragfreeon', 'node', finish);
        cy.off('freeon', 'node', free);
        cy.off('remove', 'node', onRemove);
        cy.off('layoutstart', cancel);
        cy.off('destroy', cleanup);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('linkvision:map-filter-changed', refreshIndex);
        container.removeEventListener('touchcancel', cancel, true);
        CANCEL_EVENTS.forEach(type => window.removeEventListener(type, cancel));
        cleanupSettings();
    }
    cy.on('destroy', cleanup);
    return cleanup;
}
