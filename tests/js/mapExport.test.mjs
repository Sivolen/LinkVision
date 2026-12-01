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
assert.throws(() => exportSize(100000, 100000, fullMapScale(100000, 100000, 4)), /export-size/);
for (const args of [[20000, 10, 1], [6000, 6000, 1], [NaN, 10, 1], [0, 10, 1], [100, 100, -1]]) {
    assert.throws(() => exportSize(...args), /export-size/);
}
assert.equal(exportFilename('PSO/test', 'area', new Date(2026, 10, 30, 12, 5)), 'LinkVision_PSO_test_area_2026-11-30_12-05.png');
console.log('Map export geometry, quality limits and filenames passed');
