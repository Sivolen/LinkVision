import { t } from '../i18n/i18n.js';
import { http } from '../utils/http.js';
import { showToast } from '../utils/toast.js';
import { beginSelfUpdate, endSelfUpdate } from '../utils/state.js';
import { parseRawId } from './ids.js';
import { recomputeEdgeCurves, clearEdgeCurveOverride } from './edgeBundling.js';
import { controlPosition, relativeControl, curveHandlePosition, controlForHandle, visibleHandlePosition } from './linkGeometry.js';
import { refreshCollapsedLinkStates } from './groupCollapse.js';
import { markUserInteracted } from './background.js';

let closeEditor = null;
const pending = new WeakSet();
const editable = edge => window.canEditMap === true && !window.dragLocked
    && !edge.removed() && !edge.data('isCollapseProxy');

export async function saveLinkAppearance(edge, changes) {
    if (!editable(edge) || pending.has(edge)) return false;
    pending.add(edge);
    const map = window.currentMapId;
    beginSelfUpdate();
    try {
        await http.put(`/api/link/${parseRawId(edge.id())}`, changes);
        if (window.currentMapId !== map || edge.removed()) return true;
        if (Object.hasOwn(changes, 'manual_route')) clearEdgeCurveOverride(edge);
        edge.data(changes);
        refreshCollapsedLinkStates(edge.cy());
        recomputeEdgeCurves(edge.cy());
        window.saveState?.(t('linkEditing.changed'));
        return true;
    } catch (error) {
        showToast(t('toast.errorTitle'), error.message || t('common.loadError'), 'error');
        return false;
    } finally { pending.delete(edge); endSelfUpdate(); }
}

export function startLinkEditing(edge) {
    if (!editable(edge)) return;
    closeEditor?.();
    const cy = edge.cy(), source = edge.source(), target = edge.target();
    if (Math.hypot(target.position().x - source.position().x, target.position().y - source.position().y) < 0.001) {
        showToast(t('toast.errorTitle'), t('linkEditing.coincident'), 'warning');
        return;
    }
    const original = structuredClone(edge.data('manual_route') || null);
    const route = original ? structuredClone(original) : routeFromAutomaticEdge(edge);
    delete route.origin;
    let selected = 0, saving = false, disposed = false;
    const overlay = document.createElement('div'); overlay.className = 'link-route-editor';
    // Cytoscape listens on the container. Keep editor gestures from reaching
    // its node grabbing, box selection and context menu handlers.
    for (const event of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove',
        'mouseup', 'click', 'dblclick', 'touchstart', 'touchmove', 'touchend', 'wheel', 'contextmenu']) {
        overlay.addEventListener(event, e => e.stopPropagation());
    }
    const handles = document.createElement('div'); handles.className = 'link-route-handles';
    const panel = document.createElement('div'); panel.className = 'link-route-panel';
    panel.setAttribute('role', 'group'); panel.setAttribute('aria-label', t('linkEditing.edit'));
    const mode = document.createElement('select'); mode.setAttribute('aria-label', t('linkEditing.shape'));
    mode.className = 'form-select form-select-sm link-route-mode';
    mode.append(new Option(t('linkEditing.smooth'), 'bezier'), new Option(t('linkEditing.segments'), 'segments'));
    mode.value = route.mode;
    const button = (label, action) => {
        const el = document.createElement('button'); el.type = 'button';
        el.className = `link-route-action${label === 'save' ? ' link-route-save' : ' link-route-icon'}`;
        el.setAttribute('aria-label', t(`linkEditing.${label}`));
        el.setAttribute('title', t(`linkEditing.${label}`));
        const icon = document.createElement('i');
        icon.className = `fas fa-${({ add: 'plus', remove: 'minus', save: 'check', cancel: 'times' })[label]}`;
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span'); text.textContent = t(`linkEditing.${label}`);
        el.append(icon, text);
        el.onclick = action; panel.append(el); return el;
    };
    panel.append(mode);
    const add = button('add', () => {
        if (route.points.length >= 16) return;
        const zoom = cy.zoom(), pan = cy.pan();
        const current = handlePosition(selected);
        const next = selected + 1 < route.points.length ? handlePosition(selected + 1) : target.position();
        const dx = (next.x - current.x) * zoom, dy = (next.y - current.y) * zoom;
        const length = Math.hypot(dx, dy);
        // Keep the new handle near the selected one, even if the next node
        // is far outside the viewport. Leave room for the editor panel.
        const width = cy.width(), height = Math.max(48, cy.height() - (panel.offsetHeight || 52) - 24);
        const preferred = {
            x: current.x * zoom + pan.x + (length > 1 ? dx / length * Math.min(80, length / 2) : 48),
            y: current.y * zoom + pan.y + (length > 1 ? dy / length * Math.min(80, length / 2) : 0)
        };
        const occupied = route.points.map((_, i) => {
            const p = handlePosition(i);
            return { x: p.x * zoom + pan.x, y: p.y * zoom + pan.y };
        });
        const { x, y } = visibleHandlePosition(preferred,
            { left: 24, top: 24, right: Math.max(24, width - 24), bottom: height - 24 }, occupied);
        const left = route.points[selected], right = route.points[selected + 1] || { weight: 1, distance: 0 };
        route.points.splice(selected + 1, 0, { weight: (left.weight + right.weight) / 2, distance: (left.distance + right.distance) / 2 });
        selected++; preview();
        moveHandle(selected, { x: (x - pan.x) / zoom, y: (y - pan.y) / zoom });
        rebuild(); handles.children[selected].focus({ preventScroll: true });
    });
    const remove = button('remove', () => {
        if (route.points.length <= 1) return;
        route.points.splice(selected, 1); selected = Math.min(selected, route.points.length - 1); preview(); rebuild();
    });
    button('save', async () => {
        if (!editable(edge) || saving) return;
        saving = true;
        panel.querySelectorAll('button, select').forEach(el => { el.disabled = true; });
        // Restore the committed value before taking an undo snapshot or receiving socket echoes.
        edge.data('manual_route', original);
        const saved = await saveLinkAppearance(edge, { manual_route: structuredClone(route) });
        saving = false;
        if (disposed) return;
        if (saved) finish(false);
        else { preview(); panel.querySelectorAll('button, select').forEach(el => { el.disabled = false; }); rebuild(); }
    });
    button('cancel', () => { if (!saving) finish(true); });
    panel.setAttribute('title', t('linkEditing.navigation'));
    const count = document.createElement('span'); count.className = 'link-route-count';
    count.setAttribute('aria-label', t('linkEditing.point'));
    panel.append(count);
    overlay.append(handles, panel); cy.container().append(overlay);
    const previousZoom = cy.userZoomingEnabled(), previousPan = cy.userPanningEnabled();
    const previousPanning = cy.panningEnabled();
    cy.userZoomingEnabled(true); cy.userPanningEnabled(true); cy.panningEnabled(true);
    // The overlay protects devices from accidental dragging while routing.
    // Pan the viewport ourselves when the gesture starts on its empty area.
    let panGesture = null;
    const renderedPointer = event => {
        const rect = cy.container().getBoundingClientRect();
        return { x: (event.clientX - rect.left) * cy.width() / rect.width,
            y: (event.clientY - rect.top) * cy.height() / rect.height };
    };
    overlay.onpointerdown = event => {
        if (event.button !== 0 || (event.target !== overlay && event.target !== handles)) return;
        event.preventDefault(); markUserInteracted();
        panGesture = { pointerId: event.pointerId, start: renderedPointer(event), pan: { ...cy.pan() } };
        overlay.setPointerCapture(event.pointerId);
        overlay.classList.toggle('panning', true);
    };
    overlay.onpointermove = event => {
        if (!panGesture || event.pointerId !== panGesture.pointerId) return;
        const p = renderedPointer(event);
        cy.pan({ x: panGesture.pan.x + p.x - panGesture.start.x, y: panGesture.pan.y + p.y - panGesture.start.y });
    };
    const endPan = () => {
        const pointerId = panGesture?.pointerId;
        panGesture = null;
        if (pointerId !== undefined && overlay.hasPointerCapture(pointerId)) overlay.releasePointerCapture(pointerId);
        overlay.classList.toggle('panning', false);
    };
    overlay.onpointerup = overlay.onpointercancel = overlay.onlostpointercapture = endPan;
    window.linkGeometryEditing = true;
    window.refreshUndoRedoButtons?.();
    function preview() {
        clearEdgeCurveOverride(edge);
        edge.data('manual_route', structuredClone(route));
        edge.style({ 'text-rotation': 'none', 'text-margin-y': -24 / cy.zoom() });
    }
    function curveGeometry() {
        return { source: (!cy.headless() && edge.sourceEndpoint?.()) || source.position(),
            target: (!cy.headless() && edge.targetEndpoint?.()) || target.position(),
            controls: route.points.map(point => controlPosition(source.position(), target.position(), point)) };
    }
    function handlePosition(index) {
        const geometry = curveGeometry();
        return route.mode === 'segments' ? geometry.controls[index]
            : curveHandlePosition(geometry.source, geometry.target, geometry.controls, index);
    }
    function moveHandle(index, position) {
        // Endpoint intersections change slightly with the curve tangent.
        // Re-evaluate them to keep the grabbed point under the pointer.
        const iterations = route.mode === 'bezier' ? 4 : 1;
        for (let step = 0; step < iterations; step++) {
            const geometry = curveGeometry();
            const control = route.mode === 'segments' ? position
                : controlForHandle(geometry.source, geometry.target, geometry.controls, index, position);
            route.points[index] = relativeControl(source.position(), target.position(), control);
            preview();
        }
        positionHandles();
    }
    function positionHandles() {
        const pan = cy.pan(), zoom = cy.zoom();
        edge.style('text-margin-y', -24 / zoom);
        [...handles.children].forEach((el, i) => {
            const p = handlePosition(i);
            el.style.left = `${p.x * zoom + pan.x}px`; el.style.top = `${p.y * zoom + pan.y}px`;
            el.classList.toggle('active', i === selected);
        });
    }
    function rebuild() {
        handles.replaceChildren();
        route.points.forEach((point, index) => {
            const el = document.createElement('button'); el.type = 'button';
            el.className = 'link-route-handle'; el.textContent = String(index + 1);
            el.setAttribute('aria-label', `${t('linkEditing.point')} ${index + 1}`);
            el.onpointerdown = event => {
                if (saving || event.button !== 0) return;
                event.preventDefault(); selected = index; positionHandles(); el.setPointerCapture(event.pointerId);
                edge.addClass('lv-route-dragging');
            };
            el.onpointermove = event => {
                if (saving || !el.hasPointerCapture(event.pointerId)) return;
                const rect = cy.container().getBoundingClientRect(), pan = cy.pan(), zoom = cy.zoom();
                const p = { x: ((event.clientX - rect.left) * cy.width() / rect.width - pan.x) / zoom,
                    y: ((event.clientY - rect.top) * cy.height() / rect.height - pan.y) / zoom };
                moveHandle(index, p);
            };
            el.onpointerup = event => {
                if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
                edge.removeClass('lv-route-dragging');
            };
            el.onpointercancel = () => edge.removeClass('lv-route-dragging');
            el.onlostpointercapture = () => edge.removeClass('lv-route-dragging');
            el.onkeydown = event => {
                const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
                if (!delta || saving) return;
                event.preventDefault(); selected = index;
                const p = handlePosition(index);
                const step = (event.shiftKey ? 10 : 1) / cy.zoom();
                moveHandle(index, { x: p.x + delta[0] * step, y: p.y + delta[1] * step });
            };
            el.onfocus = () => { selected = index; positionHandles(); };
            handles.append(el);
        });
        add.disabled = route.points.length >= 16; remove.disabled = route.points.length <= 1;
        count.textContent = `${route.points.length} / 16`;
        positionHandles();
    }
    function finish(cancelled) {
        if (disposed) return;
        disposed = true;
        endPan();
        cy.off('pan zoom position', positionHandles);
        if (!edge.removed()) {
            edge.removeClass('lv-route-dragging');
            edge.removeStyle('text-rotation text-margin-y');
        }
        if (cancelled && !edge.removed() && !saving) edge.data('manual_route', original);
        overlay.remove();
        if (!cy.destroyed()) {
            cy.userZoomingEnabled(previousZoom); cy.userPanningEnabled(previousPan);
            cy.panningEnabled(previousPanning); recomputeEdgeCurves(cy);
        }
        cy.off('remove', removed);
        document.removeEventListener('keydown', escape, true);
        window.removeEventListener('linkvision:edit-permission-changed', permission);
        window.removeEventListener('linkvision:mode-changed', cancel);
        window.removeEventListener('linkvision:link-mode-changed', cancel);
        window.linkGeometryEditing = false; closeEditor = null;
        window.refreshUndoRedoButtons?.();
    }
    const cancel = () => finish(true);
    const escape = event => { if (event.key === 'Escape' && !saving) { event.preventDefault(); event.stopImmediatePropagation(); finish(true); } };
    const removed = () => { if (edge.removed()) finish(true); };
    const permission = () => { if (!editable(edge)) finish(true); };
    mode.onchange = () => { route.mode = mode.value; preview(); positionHandles(); };
    cy.on('pan zoom position', positionHandles); cy.on('remove', removed);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('linkvision:edit-permission-changed', permission);
    window.addEventListener('linkvision:mode-changed', cancel);
    window.addEventListener('linkvision:link-mode-changed', cancel);
    closeEditor = cancel;
    preview(); rebuild(); mode.focus();
}

export function cleanupLinkEditing() { closeEditor?.(); }

export function routeFromAutomaticEdge(edge) {
    const source = edge.source().position(), target = edge.target().position();
    // Capture the rendered automatic geometry before removing its overrides.
    // In particular, parallel links have renderer-generated control points.
    const controls = !edge.cy().headless() ? edge.controlPoints() : null;
    if (controls?.length) return { mode: 'bezier', points: controls.map(p => relativeControl(source, target, p)) };
    if (edge.style('curve-style') === 'unbundled-bezier') {
        const values = name => String(edge.style(name)).split(/\s+/).map(Number.parseFloat);
        const distances = values('control-point-distances'), weights = values('control-point-weights');
        return { mode: 'bezier', points: distances.map((distance, i) => ({ distance, weight: weights[i] ?? .5 })) };
    }
    return { mode: 'bezier', points: [{ weight: .5, distance: 0 }] };
}
