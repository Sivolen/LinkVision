import { stateLabel } from '../modal/snmpPresentation.js';

const thresholds = [0.3, 0.5, 0.8];
const margin = 0.025;
const trafficUnits = {
    ru: ['бит/с', 'Кбит/с', 'Мбит/с', 'Гбит/с', 'Тбит/с'],
    en: ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'],
};
const numbers = Object.fromEntries(Object.keys(trafficUnits).map(locale =>
    [locale, new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })]));

export function linkLabelTypography(edgeFont, preference, zoom) {
    const base = (Number(preference) || 12) - 2;
    const customScale = (Number(edgeFont) || 8) / 8;
    const zoomScale = Math.max(0.68, Math.min(1.15, 0.4 + 0.6 * zoom));
    const font = Math.max(7, Math.min(14, base * customScale * zoomScale));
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

export function linkLabelContent(edge, level, mode = 'auto', locale = 'ru') {
    if (mode === 'hide' || level === 0) return null;
    const source = edge.data('srcIface') || '';
    const target = edge.data('tgtIface') || '';
    const portText = [source, target].filter(Boolean).join(' ↔ ');
    const stored = edge.data('label') || '';
    const reversed = [target, source].filter(Boolean).join(' ↔ ');
    const ports = stored && stored !== portText && stored !== reversed ? stored : portText || stored;
    const view = edge.scratch('_snmpUtilization');
    if (level === 1 && !view) return null;
    const number = numbers[locale];
    const percent = Number.isFinite(view?.utilization) ? `${number.format(view.utilization)} %` : '';
    const translate = (ru, en) => locale === 'en' ? en : ru;
    const traffic = view && (view.tx_bps != null || view.rx_bps != null)
        ? compactTraffic(view, locale, number) : '';
    const status = view ? stateLabel(view.state, translate) : '';
    const detail = mode === 'ports' ? '' : mode === 'percent' ? percent
        : mode === 'traffic' ? (traffic || status)
        : level === 1 ? (percent || status) : level === 3 ? (traffic || status) : '';
    if (!ports && !detail) return null;
    return { ports: level === 1 && mode === 'auto' ? '' : ports, detail,
        state: view?.level || 'unknown' };
}

export function initLinkLabels(cy) {
    const container = cy.container();
    if (!container) return () => {};
    const layer = document.createElement('div');
    layer.className = 'lv-link-labels';
    container.append(layer);
    const cards = new Map();
    const spare = [];
    let level = -1;
    let frame = 0;
    let disposed = false;
    let tooltipCard = null;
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

    function render() {
        frame = 0;
        if (disposed || cy.destroyed()) return;
        const zoom = cy.zoom();
        const pan = cy.pan();
        const requestedSize = sizeControl?.value;
        level = detailLevel(zoom, level);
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
            return cells(rect).some(key => (occupied.get(key) || []).some(other =>
                rect.left < other.right && rect.right > other.left
                && rect.top < other.bottom && rect.bottom > other.top));
        }
        function reserve(rect) {
            for (const key of cells(rect)) {
                if (!occupied.has(key)) occupied.set(key, []);
                occupied.get(key).push(rect);
            }
        }
        for (const element of container.querySelectorAll('.lv-dev-label:not([hidden])')) {
            reserve(element.getBoundingClientRect());
        }
        const containerRect = container.getBoundingClientRect();
        const edges = cy.edges().filter(edge => edge.visible());
        edges.sort((a, b) => Number(b.selected()) - Number(a.selected()));
        for (const edge of edges) {
            if (edge.hasClass('lv-route-dragging')) continue;
            const point = edge.midpoint();
            if (!point || point.x < extent.x1 - padding || point.x > extent.x2 + padding
                || point.y < extent.y1 - padding || point.y > extent.y2 + padding) continue;
            const content = linkLabelContent(edge, level, mode, locale);
            if (!content) continue;
            const rendered = { x: point.x * zoom + pan.x, y: point.y * zoom + pan.y };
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
                    window.openLinkModalForEdit?.(edge);
                };
                layer.append(card.element);
                cards.set(edge.id(), card);
            }
            if (card.ports.textContent !== content.ports) card.ports.textContent = content.ports;
            if (card.detail.textContent !== content.detail) card.detail.textContent = content.detail;
            // A card hidden by an earlier collision still needs its real dimensions.
            card.element.hidden = false;
            card.ports.hidden = !content.ports;
            card.detail.hidden = !content.detail;
            card.element.dataset.state = content.state;
            const { font, detailFont } = linkLabelTypography(edge.data('font_size'), requestedSize, zoom);
            card.element.style.fontSize = `${font}px`;
            card.detail.style.fontSize = `${content.ports ? detailFont : font}px`;
            let angle = 0;
            if (orientationControl?.value === 'line' && !edge.data('manual_route')) {
                const source = edge.sourceEndpoint(), target = edge.targetEndpoint();
                angle = Math.atan2(target.y - source.y, target.x - source.x) * 180 / Math.PI;
                if (Math.abs(angle) > 65 && Math.abs(angle) < 115) angle = 0;
                else if (angle > 90) angle -= 180;
                else if (angle < -90) angle += 180;
            }
            card.element.style.transform = `translate(${Math.round(rendered.x)}px, ${Math.round(rendered.y)}px) translate(-50%, -50%) rotate(${angle}deg)`;
            const width = card.element.offsetWidth, height = card.element.offsetHeight;
            const rect = {
                left: rendered.x + containerRect.left - width / 2,
                right: rendered.x + containerRect.left + width / 2,
                top: rendered.y + containerRect.top - height / 2,
                bottom: rendered.y + containerRect.top + height / 2,
            };
            if (!edge.selected() && intersects(rect)) {
                card.element.hidden = true;
                continue;
            }
            card.element.hidden = false;
            reserve(rect);
            active.add(edge.id());
        }
        for (const [id, card] of cards) if (!active.has(id)) {
            hideTooltip(card);
            card.element.remove();
            if (spare.length < 100) spare.push(card);
            cards.delete(id);
        }
    }

    function schedule() { if (!frame) frame = requestAnimationFrame(render); }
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
    cy.on('pan zoom remove data position snmp:display-changed', schedule);
    window.addEventListener('linkvision:link-label-mode', onPreference);
    control?.addEventListener('change', onControl);
    sizeControl?.addEventListener('input', onSize);
    orientationControl?.addEventListener('change', onOrientation);
    schedule();
    return () => {
        disposed = true;
        if (tooltipCard) hideTooltip(tooltipCard);
        cancelAnimationFrame(frame);
        cy.off('add', onAdd);
        cy.off('pan zoom remove data position snmp:display-changed', schedule);
        window.removeEventListener('linkvision:link-label-mode', onPreference);
        control?.removeEventListener('change', onControl);
        sizeControl?.removeEventListener('input', onSize);
        orientationControl?.removeEventListener('change', onOrientation);
        if (!cy.destroyed()) cy.edges().removeClass('lv-html-link-label');
        layer.remove();
    };
}
