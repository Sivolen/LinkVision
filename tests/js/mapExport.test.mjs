import assert from 'node:assert/strict';
import { exportSize, fullMapScale, selectionRect, exportFilename } from '../../static/js/src/map/exportGeometry.js';

for (const end of [{ x: 80, y: 90 }, { x: 0, y: 90 }, { x: 80, y: 10 }, { x: 0, y: 10 }]) {
    const r = selectionRect({ x: 40, y: 50 }, end);
    assert.equal(r.width, 40); assert.equal(r.height, 40);
    assert.equal(r.x, Math.min(40, end.x)); assert.equal(r.y, Math.min(50, end.y));
}
for (const scale of [1, 2, 4]) assert.deepEqual(exportSize(800, 600, scale), { width: 800 * scale, height: 600 * scale });
// Large graph coordinates must not make the default full export fail.
for (const [width, height] of [[100000, 100000], [90000, 30000], [30000, 90000]]) {
    const standard = exportSize(width, height, fullMapScale(width, height, 1));
    const high = exportSize(width, height, fullMapScale(width, height, 2));
    assert.ok(Math.max(high.width, high.height) <= 4096);
    assert.ok(Math.abs(high.width / high.height - width / height) < 0.002);
    assert.ok(Math.abs(high.width - standard.width * 2) <= 1);
}
assert.equal(fullMapScale(800, 600, 2), 2);
assert.throws(() => fullMapScale(0, 100, 2), /export-size/);
const maximum = exportSize(100000, 100000, fullMapScale(100000, 100000, 4));
assert.ok(maximum.width > 4096);
assert.ok(maximum.width * maximum.height <= 24000000);
for (const args of [[20000, 10, 1], [6000, 6000, 1], [NaN, 10, 1], [0, 10, 1], [100, 100, -1]]) {
    assert.throws(() => exportSize(...args), /export-size/);
}
assert.equal(exportFilename('PSO/test', 'area', new Date(2026, 10, 30, 12, 5)), 'LinkVision_PSO_test_area_2026-11-30_12-05.png');
console.log('Map export geometry, quality limits and filenames passed');

// Reproduce cancellation through the same toolbar entry point as the browser.
const { initMapExport } = await import('../../static/js/src/map/mapExport.js');
function element() {
    const classes = new Set(), attributes = new Map(), handlers = new Map();
    return { disabled: false, style: {},
        classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
        setAttribute: (k, v) => attributes.set(k, v), getAttribute: k => attributes.get(k),
        addEventListener: (k, v) => handlers.set(k, v), removeEventListener: k => handlers.delete(k),
        click() { if (!this.disabled) handlers.get('click')?.(); },
        append() {}, focus() {}, remove() { this.removed = true; }
    };
}
const area = element(), full = element(), keys = new Map();
let lastOverlay, zoomEnabled = true;
globalThis.window = { t: key => key };
globalThis.document = {
    getElementById: id => id === 'captureMapArea' ? area : full,
    createElement: () => (lastOverlay = element()),
    addEventListener: (k, v) => keys.set(k, v), removeEventListener: k => keys.delete(k)
};
const dispose = initMapExport({ container: () => element(), destroyed: () => false,
    userZoomingEnabled(value) { if (value !== undefined) zoomEnabled = value; return zoomEnabled; } });
area.click();
assert.equal(area.disabled, false);
assert.equal(area.classList.contains('active'), true);
assert.equal(area.getAttribute('aria-pressed'), 'true');
assert.equal(zoomEnabled, false);
area.click();
assert.equal(area.classList.contains('active'), false);
assert.equal(area.getAttribute('aria-pressed'), 'false');
assert.equal(full.disabled, false);
assert.equal(zoomEnabled, true);
area.click();
keys.get('keydown')({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
assert.equal(area.classList.contains('active'), false);
assert.equal(zoomEnabled, true);
dispose();
assert.equal(keys.size, 0);
console.log('Area capture active state, toggle cancellation and Escape passed');

const { renderExportGraph } = await import('../../static/js/src/map/exportRenderer.js');
const draws = [], calls = [];
let closed = 0;
globalThis.createImageBitmap = async () => ({ close() { closed++; } });
const graph = {
    elements: () => ({ boundingBox: () => ({ x1: -100, y1: -200, w: 2000, h: 1000 }) }),
    zoom: () => 0.1, pan: () => ({ x: 50, y: 30 }), width: () => 800, height: () => 600,
    png: async options => { calls.push(options); return new Blob(); },
    renderTo: () => { throw new Error('viewport-culling renderer must not be used'); }
};
const context = { drawImage: (...args) => draws.push(args.slice(1)) };
await renderExportGraph(context, graph, { x: -124, y: -224 }, 2, true);
assert.equal(calls[0].full, true);
assert.equal(calls[0].scale, 2);
assert.equal(calls[0].maxWidth, 4000);
assert.deepEqual(draws[0], [48, 48]);
// Current viewport at graph x=100,y=200 translates to screen x=60,y=50.
await renderExportGraph(context, graph, { x: 100, y: 200 }, 0.2, false);
assert.equal(calls[1].scale, 2);
assert.deepEqual(draws[1], [-120, -100]);
graph.zoom = () => 4;
await renderExportGraph(context, graph, { x: -124, y: -224 }, 2, true);
assert.deepEqual(calls[2], calls[0], 'full export must not depend on camera zoom');
assert.equal(closed, 3);
console.log('Full export bypasses viewport culling, area crop preserves coordinates and bitmaps are closed');
