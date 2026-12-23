import { stateLabel } from '../modal/snmpPresentation.js';
import { linkLabelAngle, linkLabelPath } from './linkGeometry.js';
import { visibleLinkName } from './linkLabelText.js';
import { getSnmpEdgeView } from './snmpEdgeView.js';
import { isMapCovered, PRESENTATION_RESUMED, labelViewportTransform } from './mapPresentation.js';

const thresholds = [0.3, 0.5, 0.8];
const margin = 0.025;
const viewportIdleMs = 110;
const labelSnapshots = new WeakMap();

// Area export uses the exact visible placement and LOD content.
export function visibleLinkLabelCards(cy) {
    return labelSnapshots.get(cy)?.() ?? null;
}

const alternateFractions = [0.4, 0.6, 0.3, 0.7, 0.2, 0.8];
const trafficUnits = {
    ru: ['бит/с', 'Кбит/с', 'Мбит/с', 'Гбит/с', 'Тбит/с'],
    en: ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'],
};
const numbers = Object.fromEntries(Object.keys(trafficUnits).map(locale =>
    [locale, new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })]));

// Dimensions are in graph units, including the existing user size limits.
export function linkLabelTypography(edgeFont, preference) {
    const base = (Number(preference) || 12) - 2;
    const customScale = (Number(edgeFont) || 8) / 8;
    const font = Math.max(7, Math.min(14, base * customScale));
    return { font, detailFont: Math.max(7, font * 0.84) };
}

function compactTraffic(view, locale, number) {
    const power = value => value >= 1e12 ? 4 : value >= 1e9 ? 3 : value >= 1e6 ? 2 : value >= 1e3 ? 1 : 0;
    const { tx_bps: tx, rx_bps: rx } = view;
    const unit = index => trafficUnits[locale][index];
    const scaled = (value, index) => number.format(value / 1000 ** index);
    if (Number.isFinite(tx) && Number.isFinite(rx)) {
        const txPower = power(tx || rx), rxPower = power(rx || tx);
        if (txPower === rxPower) {
            return `TX ${scaled(tx, txPower)} · RX ${scaled(rx, rxPower)} ${unit(rxPower)}`;
        }
    }
    const rate = value => Number.isFinite(value) ? `${scaled(value, power(value))} ${unit(power(value))}` : 'N/A';
    return `TX ${rate(tx)} · RX ${rate(rx)}`;
}

export function detailLevel(zoom, previous = -1) {
    let level = previous < 0 ? 0 : previous;
    if (previous < 0) {
        for (const threshold of thresholds) if (zoom >= threshold) level++;
        return level;
    }
    while (level < 3 && zoom >= thresholds[level] + margin) level++;
    while (level > 0 && zoom < thresholds[level - 1] - margin) level--;
    return level;
}

export function linkLabelContent(edge, level, mode = 'auto', locale = 'ru', view = getSnmpEdgeView(edge)) {
    if (mode === 'hide' || level === 0) return null;
    if (level === 1 && !view) return null;
    const ports = visibleLinkName(edge);
    let detail = '';
    if (view && (mode === 'percent' || (mode === 'auto' && level === 1))) {
        if (Number.isFinite(view.utilization)) detail = `${numbers[locale].format(view.utilization)} %`;
        else if (mode === 'auto') detail = stateLabel(view.state, (ru,en) => locale === 'en' ? en : ru);
    } else if (view && (mode === 'traffic' || (mode === 'auto' && level === 3))) {
        detail = view.tx_bps != null || view.rx_bps != null
            ? compactTraffic(view, locale, numbers[locale]) : stateLabel(view.state, (ru,en) => locale === 'en' ? en : ru);
    }
    if (!ports && !detail) return null;
    return { ports: level === 1 && mode === 'auto' ? '' : ports, detail,
        state: view?.level || 'unknown' };
}

function labelBox(x, y, w, h, angle = 0) {
    const ux = Math.cos(angle), uy = Math.sin(angle), hw = w / 2, hh = h / 2;
    const dx = Math.abs(ux) * hw + Math.abs(uy) * hh;
    const dy = Math.abs(uy) * hw + Math.abs(ux) * hh;
    return { x, y, ux, uy, hw, hh, left: x - dx, right: x + dx, top: y - dy, bottom: y + dy };
}

function labelsOverlap(a, b) {
    if (a.left >= b.right || a.right <= b.left || a.top >= b.bottom || a.bottom <= b.top) return false;
    if (a.uy === 0 && b.uy === 0) return true;
    const dx = b.x - a.x, dy = b.y - a.y;
    const extent = (box, x, y) => Math.abs(x * box.ux + y * box.uy) * box.hw
        + Math.abs(y * box.ux - x * box.uy) * box.hh;
    // The spatial index uses screen-aligned bounds. Test the actual rotated
    // rectangles on both labels' axes before treating them as a collision.
    const separated = (x, y) => Math.abs(dx * x + dy * y) >= extent(a, x, y) + extent(b, x, y);
    return !separated(a.ux, a.uy) && !separated(-a.uy, a.ux)
        && !separated(b.ux, b.uy) && !separated(-b.uy, b.ux);
}

export function initLinkLabels(cy) {
    const container = cy.container();
    if (!container) return () => {};
    const viewport = document.createElement('div');
    viewport.className = 'lv-link-labels';
    const layer = document.createElement('div');
    layer.className = 'lv-link-labels__layer';
    viewport.append(layer);
    container.append(viewport);
    const measure = document.createElement('canvas').getContext('2d');
    const fontFamily = getComputedStyle(layer).getPropertyValue('--bs-font-sans-serif').trim() || 'sans-serif';
    const textWidths = new Map();
    let activeFont = '';
    const cards = new Map();
    const spare = [];
    labelSnapshots.set(cy, () => viewport.hidden ? [] : [...cards.values()].map(card => ({
        ...card.placement, width: card.element.offsetWidth, height: card.element.offsetHeight,
        border: getComputedStyle(card.element).borderColor,
    })));
    let level = -1;
    let frame = 0;
    let viewportTimer = 0;
    let displayedLevel = -1;
    let layerTransform = '';
    let disposed = false;
    let tooltipCard = null;
    let dragTarget, dragFrame = 0;
    const movingEdges = new Set();
    const locale = document.documentElement.lang.startsWith('en') ? 'en' : 'ru';
    const key = `linkvision:link-labels:${window.currentUserId ?? 'anonymous'}`;
    let mode = 'auto';
    try { mode = localStorage.getItem(key) || 'auto'; } catch { /* Preferences are optional. */ }
    const control = document.getElementById('linkLabelMode');
    if (control) control.value = mode;
    const sizeControl = document.getElementById('linkLabelSize');
    const orientationControl = document.getElementById('linkLabelOrientation');
    const sizeKey = `${key}:size`, orientationKey = `${key}:orientation`;
    try {
        if (sizeControl) sizeControl.value = localStorage.getItem(sizeKey) || '12';
        if (orientationControl) orientationControl.value = localStorage.getItem(orientationKey) || 'horizontal';
    } catch { /* Preferences are optional. */ }

    function showTooltip(card, edge, event) {
        tooltipCard = card;
        cy.emit('linklabel:show', [edge, card.element, event]);
    }

    function hideTooltip(card) {
        if (tooltipCard !== card) return;
        tooltipCard = null;
        cy.emit('linklabel:hide', [card.element]);
    }

    function textWidth(text, weight, size) {
        if (!text) return 0;
        if (!measure) return text.length * size * 0.65;
        const key = `${weight}/${size}/${text}`;
        const cached = textWidths.get(key);
        if (cached !== undefined) return cached;
        const font = `${weight} ${size}px ${fontFamily}`;
        if (font !== activeFont) {
            measure.font = font;
            activeFont = font;
        }
        const width = measure.measureText(text.replace(/[\t\n\r ]+/g, ' ').trim()).width;
        if (textWidths.size >= 4096) textWidths.delete(textWidths.keys().next().value);
        textWidths.set(key, width);
        return width;
    }

    function render() {
        frame = 0;
        if (disposed || cy.destroyed() || viewportTimer || isMapCovered(cy)) return;
        const zoom = cy.zoom();
        const { x: panX, y: panY } = cy.pan();
        const requestedSize = sizeControl?.value;
        level = detailLevel(zoom, level);
        if (level === 0 || mode === 'hide') {
            if (tooltipCard) hideTooltip(tooltipCard);
            if (!viewport.hidden) viewport.hidden = true;
            displayedLevel = -1;
            return;
        }
        const extent = cy.extent();
        const padding = 100 / zoom;
        const active = new Set();
        const occupied = new Map();
        const cellSize = 120;
        function cells(rect) {
            const keys = [];
            for (let x = Math.floor(rect.left / cellSize); x <= Math.floor(rect.right / cellSize); x++) {
                for (let y = Math.floor(rect.top / cellSize); y <= Math.floor(rect.bottom / cellSize); y++) {
                    keys.push(`${x}:${y}`);
                }
            }
            return keys;
        }
        function intersects(rect) {
            return cells(rect).some(key => (occupied.get(key) || []).some(other => labelsOverlap(rect, other)));
        }
        function reserve(rect) {
            for (const key of cells(rect)) {
                if (!occupied.has(key)) occupied.set(key, []);
                occupied.get(key).push(rect);
            }
        }
        for (const element of container.querySelectorAll('.lv-dev-label:not([hidden], .lv-labels--off *)')) {
            const { left, top, width, height } = element.getBoundingClientRect();
            if (width > 0 && height > 0) reserve(labelBox(left + width / 2, top + height / 2, width, height));
        }
        const containerRect = container.getBoundingClientRect();
        const candidates = [];
        for (const edge of cy.edges()) {
            if ((level === 1 && !getSnmpEdgeView(edge)) || !edge.visible() || edge.hasClass('lv-route-dragging')) continue;
            const point = edge.midpoint();
            if (!point || point.x < extent.x1 - padding || point.x > extent.x2 + padding
                || point.y < extent.y1 - padding || point.y > extent.y2 + padding) continue;
            const content = linkLabelContent(edge, level, mode, locale);
            if (!content) continue;
            candidates.push({ edge, point, content });
        }

        // Measure the text before adding cards to the DOM, so rejected labels
        // do not allocate elements or force browser layout.
        const pending = document.createDocumentFragment();
        candidates.sort((a, b) => Number(b.edge.selected()) - Number(a.edge.selected())
            || Number(Boolean(a.content.ports && a.content.detail)) - Number(Boolean(b.content.ports && b.content.detail)));
        const along = orientationControl?.value === 'line';
        const placements = [], blocked = [];
        const endpointBoxes = new Map();
        function endpointBox(node) {
            const id = node.id();
            if (!endpointBoxes.has(id)) {
                const b = node.renderedBoundingBox({ includeLabels: false, includeOverlays: false, includeUnderlays: false });
                endpointBoxes.set(id, labelBox(containerRect.left + (b.x1 + b.x2) / 2,
                    containerRect.top + (b.y1 + b.y2) / 2, b.w, b.h));
            }
            return endpointBoxes.get(id);
        }
        function place(candidate, point, angle, fraction) {
            const { edge, w, h } = candidate;
            const { x, y } = point;
            const rect = labelBox(containerRect.left + x * zoom + panX,
                containerRect.top + y * zoom + panY, w * zoom, h * zoom, angle);
            if (fraction != null && (rect.left < containerRect.left || rect.top < containerRect.top
                || rect.right > containerRect.right || rect.bottom > containerRect.bottom)) return false;
            if (!edge.selected() && (intersects(rect)
                || labelsOverlap(rect, endpointBox(edge.source()))
                || labelsOverlap(rect, endpointBox(edge.target())))) return false;
            reserve(rect);
            placements.push({ ...candidate, x, y, angle, fraction });
            return true;
        }
        function measureCandidate(candidate, content) {
            const { font, detailFont } = linkLabelTypography(candidate.edge.data('font_size'), requestedSize);
            const metricFont = content.ports ? detailFont : font;
            // Same line height, padding and gap as .lv-link-label in style.css.
            const w = Math.min(290, Math.ceil(Math.max(textWidth(content.ports, 600, font),
                textWidth(content.detail, 500, metricFont))) + 10);
            const h = Math.ceil(1.18 * ((content.ports ? font : 0) + (content.detail ? metricFont : 0)))
                + (content.ports && content.detail ? 5 : 4);
            return { ...candidate, content, w, h, font, metricFont };
        }
        for (const candidate of candidates) {
            const { edge, point, content } = candidate;
            const angle = along ? linkLabelAngle(edge) : 0;
            const measured = measureCandidate(candidate, content);
            if (place(measured, point, angle)) continue;
            // The tooltip retains the traffic details when a two-line card
            // cannot fit next to the device or would cover another label.
            const compact = content.ports && content.detail && mode === 'auto'
                ? measureCandidate(candidate, { ...content, detail: '' }) : measured;
            if (compact === measured || !place(compact, point, angle)) blocked.push(compact);
        }
        // Keep unobstructed labels at their midpoints. Only collision losers
        // compete for alternate positions so existing labels need not move.
        for (const candidate of blocked) {
            const onPath = linkLabelPath(candidate.edge);
            for (const fraction of alternateFractions) {
                const point = onPath(fraction);
                if (point && place(candidate, point, along ? point.angle : 0, fraction)) break;
            }
        }
        for (const { edge, content, font, metricFont, x, y, angle, fraction } of placements) {
            active.add(edge.id());

            let card = cards.get(edge.id()) || spare.pop();
            if (!card) {
                const element = document.createElement('button');
                element.type = 'button';
                element.className = 'lv-link-label';
                const ports = document.createElement('span');
                const detail = document.createElement('span');
                detail.className = 'lv-link-label__detail';
                element.append(ports, detail);
                card = { element, ports, detail };
            }
            if (!cards.has(edge.id())) {
                card.element.onpointerenter = event => {
                    if (event.pointerType !== 'touch') showTooltip(card, edge, event);
                };
                card.element.onpointerleave = () => hideTooltip(card);
                card.element.onfocus = () => {
                    if (card.element.matches(':focus-visible')) showTooltip(card, edge);
                };
                card.element.onblur = () => hideTooltip(card);
                card.element.onclick = () => {
                    hideTooltip(card);
                    if (window.canEditMap === true && !window.dragLocked) window.openLinkModalForEdit?.(edge);
                    else window.openLinkSnmpStatistics?.(edge);
                };
                pending.append(card.element);
                cards.set(edge.id(), card);
            }
            if (card.ports.textContent !== content.ports) card.ports.textContent = content.ports;
            if (card.detail.textContent !== content.detail) card.detail.textContent = content.detail;
            if (card.ports.hidden !== !content.ports) card.ports.hidden = !content.ports;
            if (card.detail.hidden !== !content.detail) card.detail.hidden = !content.detail;
            const previous = card.placement;
            card.fraction = fraction;
            if (previous?.content.state !== content.state) card.element.dataset.state = content.state;
            if (previous?.font !== font) card.element.style.fontSize = `${font}px`;
            if (previous?.metricFont !== metricFont) card.detail.style.fontSize = `${metricFont}px`;
            if (previous?.x !== x || previous?.y !== y || previous?.angle !== angle) {
                card.element.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${angle}rad)`;
            }
            card.placement = { x, y, angle, content, font, metricFont };
        }

        layer.append(pending);
        applyViewport();
        if (viewport.hidden) viewport.hidden = false;
        displayedLevel = level;
        for (const [id, card] of cards) if (!active.has(id)) {
            hideTooltip(card);
            card.element.remove();
            if (spare.length < 100) spare.push(card);
            cards.delete(id);
        }
    }

    function schedule() {
        if (!frame && !viewportTimer && !disposed && !isMapCovered(cy)) frame = requestAnimationFrame(render);
    }

    function moveLabels() {
        dragFrame = 0;
        if (displayedLevel >= 0 && !viewport.hidden) {
            for (const edge of movingEdges) {
                const card = cards.get(edge.id());
                if (!card || edge.removed()) continue;
                const point = (card.fraction == null ? null : linkLabelPath(edge)(card.fraction)) || edge.midpoint();
                if (!point) continue;
                const angle = orientationControl?.value === 'line' ? point.angle ?? linkLabelAngle(edge) : 0;
                const { x, y } = point;
                if (card.placement.x === x && card.placement.y === y && card.placement.angle === angle) continue;
                Object.assign(card.placement, { x, y, angle });
                card.element.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${angle}rad)`;
            }
        }
        movingEdges.clear();
    }

    function onNodePosition(event) {
        if (!dragTarget && !viewportTimer) {
            schedule();
            return;
        }
        event.target.connectedEdges().forEach(edge => {
            if (cards.has(edge.id())) movingEdges.add(edge);
        });
        if (movingEdges.size && !dragFrame) dragFrame = requestAnimationFrame(moveLabels);
    }

    function onGrab(event) {
        dragTarget = event.target;
    }

    function onFree(event) {
        if (event.target !== dragTarget) return;
        dragTarget = undefined;
        cancelAnimationFrame(dragFrame);
        dragFrame = 0;
        if (viewportTimer) moveLabels();
        else movingEdges.clear();
        schedule();
    }

    function onFontsLoaded() {
        textWidths.clear();
        schedule();
    }

    function applyViewport() {
        const transform = labelViewportTransform(cy);
        if (transform !== layerTransform) {
            layerTransform = transform;
            layer.style.transform = transform;
        }
    }

    function onViewport() {
        if (isMapCovered(cy)) return;
        const zoom = cy.zoom();
        level = detailLevel(zoom, level);
        // As with device cards, apply the shared transform in the same paint
        // as the canvas. Only materializing new visible cards is deferred.
        clearTimeout(viewportTimer);
        viewportTimer = 0;
        if (mode !== 'hide' && level === displayedLevel) {
            applyViewport();
            if (viewport.hidden) viewport.hidden = false;
        } else {
            if (tooltipCard) hideTooltip(tooltipCard);
            if (!viewport.hidden) viewport.hidden = true;
        }
        viewportTimer = setTimeout(() => {
            viewportTimer = 0;
            schedule();
        }, viewportIdleMs);
    }
    function onSnmpChanged(event, changes) {
        if (mode === 'hide' || level === 0) return;
        // A metric update may leave the currently visible LOD text and
        // status identical. Keep the geometry and DOM in that case.
        if (!changes || changes.some(({ edge, previous }) => {
            const before = linkLabelContent(edge, level, mode, locale, previous ?? null);
            const after = linkLabelContent(edge, level, mode, locale);
            return before?.ports !== after?.ports || before?.detail !== after?.detail || before?.state !== after?.state;
        })) schedule();
    }
    function onEdgeStyle(event) {
        if (viewportTimer && cards.has(event.target.id())) {
            movingEdges.add(event.target);
            if (!dragFrame) dragFrame = requestAnimationFrame(moveLabels);
        }
        schedule();
    }
    const onPreference = event => {
        if (event.detail?.mode) {
            mode = event.detail.mode;
            try { localStorage.setItem(key, mode); } catch { /* Preferences are optional. */ }
            schedule();
        }
    };
    const onControl = () => onPreference({ detail: { mode: control.value } });
    const onSize = () => {
        try { localStorage.setItem(sizeKey, sizeControl.value); } catch { /* Preferences are optional. */ }
        schedule();
    };
    const onOrientation = () => {
        try { localStorage.setItem(orientationKey, orientationControl.value); } catch { /* Preferences are optional. */ }
        schedule();
    };
    const onAdd = event => {
        if (event.target.isEdge()) event.target.addClass('lv-html-link-label');
        schedule();
    };
    cy.edges().addClass('lv-html-link-label');
    cy.on('add', onAdd);
    cy.on('style', 'edge', onEdgeStyle);
    cy.on('resize', schedule);
    cy.on('viewport', onViewport);
    cy.on('remove data ' + PRESENTATION_RESUMED, schedule);
    cy.on('snmp:display-changed', onSnmpChanged);
    cy.on('position', 'node', onNodePosition);
    cy.on('grabon', 'node', onGrab);
    cy.on('freeon', 'node', onFree);
    document.fonts?.addEventListener('loadingdone', onFontsLoaded);
    window.addEventListener('linkvision:link-label-mode', onPreference);
    control?.addEventListener('change', onControl);
    sizeControl?.addEventListener('input', onSize);
    orientationControl?.addEventListener('change', onOrientation);
    const onDestroy = () => dispose(true);
    cy.on('destroy', onDestroy);
    schedule();
    function dispose(destroying = false) {
        if (disposed) return;
        disposed = true;
        labelSnapshots.delete(cy);
        if (tooltipCard) hideTooltip(tooltipCard);
        cancelAnimationFrame(frame);
        cancelAnimationFrame(dragFrame);
        clearTimeout(viewportTimer);
        cy.off('destroy', onDestroy);
        cy.off('add', onAdd);
        cy.off('style', 'edge', onEdgeStyle);
        cy.off('resize', schedule);
        cy.off('viewport', onViewport);
        cy.off('remove data ' + PRESENTATION_RESUMED, schedule);
        cy.off('snmp:display-changed', onSnmpChanged);
        cy.off('position', 'node', onNodePosition);
        cy.off('grabon', 'node', onGrab);
        cy.off('freeon', 'node', onFree);
        document.fonts?.removeEventListener('loadingdone', onFontsLoaded);
        window.removeEventListener('linkvision:link-label-mode', onPreference);
        control?.removeEventListener('change', onControl);
        sizeControl?.removeEventListener('input', onSize);
        orientationControl?.removeEventListener('change', onOrientation);
        if (!destroying && !cy.destroyed()) cy.edges().removeClass('lv-html-link-label');
        layer.replaceChildren();
        viewport.remove();
        cards.clear();
        spare.length = 0;
        movingEdges.clear();
        textWidths.clear();
    }
    return dispose;
}
