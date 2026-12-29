import { t } from '../i18n/i18n.js';
import { exportSize, fullMapScale, selectionRect, exportFilename } from './exportGeometry.js';
import { renderExportGraph } from './exportRenderer.js';

const messageKeys = ['area', 'full', 'quality', 'standard', 'high', 'maximum',
    'create', 'download', 'cancel', 'busy', 'size', 'error', 'empty', 'icons'];

// Capture card geometry in graph coordinates. The HTML layer uses a single
// viewport transform, so browser zoom and DPR never enter these coordinates.
function readCards(cy, full) {
    return [...cy.container().querySelectorAll('.lv-dev-label')].flatMap(el => {
        const node = cy.getElementById(el.dataset.nodeId);
        const style = getComputedStyle(el);
        if (!node.length || !node.visible() || el.hidden
            || (!full && style.visibility === 'hidden')) return [];
        const matrix = new DOMMatrix(el.style.transform);
        const w = el.offsetWidth, h = el.offsetHeight;
        if (!w || !h) return [];
        const x = matrix.e - w / 2;
        const y = matrix.f - (el.classList.contains('is-anchor-center') ? h / 2 : 0);
        const lines = [];
        for (const child of el.children) {
            if (child.hidden || getComputedStyle(child).display === 'none') continue;
            const cs = getComputedStyle(child);
            // Range rects preserve wrapping, including long hostnames and IPs.
            const textNode = child.firstChild;
            if (!textNode) continue;
            const groups = [];
            const range = document.createRange();
            for (let i = 0; i < textNode.length; i++) {
                range.setStart(textNode, i); range.setEnd(textNode, i + 1);
                const r = range.getBoundingClientRect();
                let line = groups.find(item => Math.abs(item.top - r.top) < Math.max(0.001, cy.zoom() * 0.5));
                if (!line) { line = { top: r.top, text: '' }; groups.push(line); }
                line.text += textNode.textContent[i];
            }
            const font = parseFloat(cs.fontSize);
            groups.forEach((line, i) => lines.push({ text: line.text, color: cs.color,
                font: `${cs.fontWeight} ${font}px ${cs.fontFamily}`,
                y: child.offsetTop + i * (parseFloat(cs.lineHeight) || font * 1.25) + font }));
        }
        return [{ x, y, w, h, lines, bg: style.backgroundColor,
            border: style.borderColor, radius: parseFloat(style.borderRadius), opacity: Number(style.opacity) }];
    });
}

export function initMapExport(cy) {
    const areaButton = document.getElementById('captureMapArea');
    const fullButton = document.getElementById('exportFullMap');
    if (!areaButton || !fullButton) return () => {};
    const text = Object.fromEntries(messageKeys.map(key => [key, t(`mapExport.${key}`)]));
    for (const [button, label] of [[areaButton, text.area], [fullButton, text.full]]) {
        button.title = label; button.setAttribute('aria-label', label);
    }
    areaButton.setAttribute('aria-pressed', 'false');
    let busy = false, disposed = false, overlay = null, dialog = null, url = null;
    let restore = null, operation = 0;
    const release = () => {
        operation++;
        overlay?.remove(); overlay = null;
        dialog?.remove(); dialog = null;
        if (url) URL.revokeObjectURL(url);
        url = null;
        restore?.(); restore = null;
        busy = false;
        areaButton.disabled = fullButton.disabled = false;
        areaButton.classList.remove('active');
        areaButton.setAttribute('aria-pressed', 'false');
        areaButton.title = text.area;
    };
    function modal(title) {
        dialog = document.createElement('dialog'); dialog.className = 'map-export-dialog';
        const heading = document.createElement('h2'); heading.textContent = title;
        const body = document.createElement('div'); body.className = 'map-export-body';
        const actions = document.createElement('div'); actions.className = 'map-export-actions';
        const cancel = document.createElement('button'); cancel.textContent = text.cancel;
        cancel.type = 'button'; cancel.onclick = release;
        actions.append(cancel); dialog.append(heading, body, actions);
        dialog.addEventListener('cancel', event => { event.preventDefault(); release(); });
        document.body.append(dialog); dialog.showModal();
        return { body, actions };
    }
    function begin() {
        if (busy) return false;
        busy = true; areaButton.disabled = fullButton.disabled = true;
        return true;
    }
    async function generate(full, rect, quality, ui) {
        const token = ++operation;
        const stale = () => disposed || token !== operation || !dialog;
        ui.body.textContent = text.busy;
        const generateButton = ui.actions.querySelector('[data-generate]');
        if (generateButton) generateButton.disabled = true;
        let canvas;
        try {
            await document.fonts.ready;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            if (stale()) return;
            if (full && dialog.querySelector('[data-path-export]:not(:checked)')) {
                const resume = cy.scratch('_pathExport')?.();
                if (resume) restore = resume;
            }
            const visible = cy.elements(':visible');
            if (!visible.length) throw new Error('export-empty');
            if (visible.nodes().some(node => node.backgrounding())) throw new Error('export-icons');
            const background = document.getElementById('cy-background')?.dataset.background;
            let backgroundImage;
            if (background) {
                backgroundImage = await new Promise((resolve, reject) => {
                    const image = new Image();
                    const timeout = setTimeout(() => { image.src = ''; reject(new Error('export-icons')); }, 10000);
                    image.onload = () => { clearTimeout(timeout); resolve(image); };
                    image.onerror = () => { clearTimeout(timeout); reject(new Error('export-icons')); };
                    image.src = `/static/uploads/maps/${background}`;
                });
            }
            if (stale()) return;
            const cards = readCards(cy, full);
            let bounds;
            if (full) {
                bounds = { ...visible.boundingBox({ includeLabels: true, includeOverlays: true }) };
                cards.forEach(c => {
                    bounds.x1 = Math.min(bounds.x1, c.x); bounds.y1 = Math.min(bounds.y1, c.y);
                    bounds.x2 = Math.max(bounds.x2, c.x + c.w); bounds.y2 = Math.max(bounds.y2, c.y + c.h);
                });
                bounds = { x: bounds.x1 - 150, y: bounds.y1 - 40,
                    width: bounds.x2 - bounds.x1 + 300, height: bounds.y2 - bounds.y1 + 80 };
            } else {
                const zoom = cy.zoom(), pan = cy.pan();
                bounds = { x: (rect.x - pan.x) / zoom, y: (rect.y - pan.y) / zoom,
                    width: rect.width / zoom, height: rect.height / zoom };
                const intersects = visible.some(el => {
                    const b = el.boundingBox();
                    return b.x2 >= bounds.x && b.x1 <= bounds.x + bounds.width
                        && b.y2 >= bounds.y && b.y1 <= bounds.y + bounds.height;
                });
                if (!intersects) throw new Error('export-empty');
            }
            const scale = full ? fullMapScale(bounds.width, bounds.height, quality)
                : cy.zoom() * (window.devicePixelRatio || 1);
            const size = exportSize(bounds.width, bounds.height, scale);
            canvas = document.createElement('canvas'); Object.assign(canvas, size);
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('export-size');
            await renderExportGraph(ctx, cy, bounds, scale, full);
            if (stale()) return;
            ctx.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
            cards.forEach(c => {
                ctx.save(); ctx.globalAlpha = c.opacity;
                ctx.beginPath(); ctx.roundRect(c.x, c.y, c.w, c.h, c.radius);
                ctx.fillStyle = c.bg; ctx.fill(); ctx.strokeStyle = c.border; ctx.lineWidth = 1; ctx.stroke();
                ctx.textAlign = 'center';
                c.lines.forEach(line => { ctx.font = line.font; ctx.fillStyle = line.color;
                    ctx.fillText(line.text, c.x + c.w / 2, c.y + line.y); });
                ctx.restore();
            });
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalCompositeOperation = 'destination-over';
            if (backgroundImage) {
                ctx.drawImage(backgroundImage, -bounds.x * scale, -bounds.y * scale,
                    backgroundImage.naturalWidth * scale, backgroundImage.naturalHeight * scale);
            }
            ctx.fillStyle = getComputedStyle(cy.container()).getPropertyValue('--cy-background').trim() || '#fff';
            ctx.fillRect(0, 0, size.width, size.height);
            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
            if (!blob) throw new Error('export-size');
            if (stale()) return;
            url = URL.createObjectURL(blob);
            const image = document.createElement('img'); image.src = url; image.alt = full ? text.full : text.area;
            const dimensions = document.createElement('p');
            dimensions.textContent = `${size.width} × ${size.height} px`;
            ui.body.replaceChildren(dimensions, image);
            generateButton?.remove();
            const download = document.createElement('a'); download.textContent = text.download;
            download.href = url; download.download = exportFilename(cy.container().dataset.mapName, full ? 'full' : 'area');
            download.onclick = () => {
                // Keep the Blob alive while the browser starts saving a large PNG.
                const savedUrl = url;
                url = null;
                setTimeout(() => { if (!stale()) release(); }, 0);
                setTimeout(() => URL.revokeObjectURL(savedUrl), 60000);
            };
            ui.actions.prepend(download);
        } catch (error) {
            if (stale()) return;
            ui.body.textContent = error.message === 'export-size' ? text.size
                : error.message === 'export-empty' ? text.empty
                    : error.message === 'export-icons' ? text.icons : text.error;
            if (generateButton) generateButton.disabled = false;
        } finally {
            if (full && !disposed && !stale()) {
                restore?.();
                restore=null;
            }
            if (canvas) canvas.width = canvas.height = 0;
        }
    }
    function full() {
        if (!begin()) return;
        const ui = modal(text.full);
        const select = document.createElement('select'); select.setAttribute('aria-label', text.quality);
        [text.standard, text.high, text.maximum].forEach((label, i) => {
            const option = new Option(label, String(2 ** i)); select.append(option);
        });
        select.value = '2';
        const create = document.createElement('button'); create.textContent = text.create;
        create.dataset.generate = 'true';
        create.onclick = () => generate(true, null, Number(select.value), ui);
        ui.actions.prepend(select, create);
        cy.scratch('_pathExport')?.(ui.actions);
    }
    function area() {
        if (overlay) { release(); return; }
        if (!begin()) return;
        areaButton.disabled = false;
        areaButton.classList.add('active');
        areaButton.setAttribute('aria-pressed', 'true');
        areaButton.title = `${text.cancel} (Esc)`;
        const container = cy.container();
        overlay = document.createElement('div'); overlay.className = 'map-export-selection';
        overlay.tabIndex = 0;
        const frame = document.createElement('div'); overlay.append(frame);
        container.append(overlay); overlay.focus();
        const zoomEnabled = cy.userZoomingEnabled(); cy.userZoomingEnabled(false);
        restore = () => { if (!cy.destroyed()) cy.userZoomingEnabled(zoomEnabled); };
        let start;
        const point = event => {
            const b = overlay.getBoundingClientRect();
            return { x: Math.max(0, Math.min(container.clientWidth, (event.clientX - b.left) * container.clientWidth / b.width)),
                y: Math.max(0, Math.min(container.clientHeight, (event.clientY - b.top) * container.clientHeight / b.height)) };
        };
        overlay.onpointerdown = event => {
            if (event.button !== 0) return;
            event.preventDefault(); event.stopPropagation(); start = point(event);
            overlay.setPointerCapture(event.pointerId);
        };
        overlay.onpointermove = event => {
            if (!start) return;
            const r = selectionRect(start, point(event));
            Object.assign(frame.style, { display: 'block', left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
        };
        overlay.onpointerup = event => {
            if (!start) return;
            event.stopPropagation();
            const rect = selectionRect(start, point(event)); start = null;
            overlay.remove(); overlay = null;
            areaButton.disabled = true;
            const ui = modal(text.area);
            if (rect.width < 8 || rect.height < 8) ui.body.textContent = text.empty;
            else generate(false, rect, 1, ui);
        };
        overlay.onpointercancel = release;
    }
    const escape = event => {
        if (busy && event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); release(); }
    };
    document.addEventListener('keydown', escape, true);
    areaButton.addEventListener('click', area); fullButton.addEventListener('click', full);
    return () => {
        disposed = true; release(); document.removeEventListener('keydown', escape, true);
        areaButton.removeEventListener('click', area); fullButton.removeEventListener('click', full);
    };
}
