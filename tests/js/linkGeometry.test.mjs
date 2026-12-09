import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { relativeControl, controlPosition, curveHandlePosition, controlForHandle, visibleHandlePosition, linkLabelAngle } from '../../static/js/src/map/linkGeometry.js';
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.document = { documentElement: { getAttribute: () => 'light' }, getElementById: () => null };
const require = createRequire(import.meta.url);
const cytoscape = require('../../static/js/cytoscape.min.js');
const { CY_STYLE } = await import('../../static/js/src/map/styles.js');
const { recomputeEdgeCurves, cleanup } = await import('../../static/js/src/map/edgeBundling.js');
for (const [source, target] of [[{ x: 0, y: 0 }, { x: 100, y: 0 }], [{ x: 20, y: 50 }, { x: -40, y: 90 }]]) {
    const point = { weight: 0.3, distance: -50 };
    const actual = relativeControl(source, target, controlPosition(source, target, point));
    assert.ok(Math.abs(actual.weight - point.weight) < 1e-8);
    assert.ok(Math.abs(actual.distance - point.distance) < 1e-8);
}
// Handles sit on the quadratic curve and dragging them reaches the requested point.
for (const controls of [[{ x: 50, y: 80 }], [{ x: 20, y: 60 }, { x: 70, y: -30 }],
    [{ x: 20, y: 60 }, { x: 50, y: -30 }, { x: 80, y: 90 }]]) {
    const source = { x: 0, y: 0 }, target = { x: 100, y: 0 };
    for (let i = 0; i < controls.length; i++) {
        const desired = { x: 40, y: 75 };
        const moved = controls.map(p => ({ ...p }));
        moved[i] = controlForHandle(source, target, controls, i, desired);
        const actual = curveHandlePosition(source, target, moved, i);
        assert.ok(Math.abs(actual.x - desired.x) < 1e-8);
        assert.ok(Math.abs(actual.y - desired.y) < 1e-8);
    }
}
assert.deepEqual(curveHandlePosition({ x: 0, y: 0 }, { x: 100, y: 0 }, [{ x: 50, y: 80 }], 0), { x: 50, y: 40 });
function renderedEdge(source, target, { bends, controls } = {}) {
    return { sourceEndpoint: () => source, targetEndpoint: () => target,
        segmentPoints: () => bends, controlPoints: () => controls };
}
const origin = { x: 0, y: 0 };
const steep = { x: 20, y: 100 };
const steepAngle = Math.atan2(100, 20);
assert.equal(linkLabelAngle(renderedEdge(origin, steep)), steepAngle);
assert.equal(linkLabelAngle(renderedEdge(steep, origin)), steepAngle);
assert.equal(linkLabelAngle(renderedEdge({ x: 0, y: 100 }, origin)), Math.PI / 2);
const end = { x: 200, y: 0 };
const middle = [{ x: 45, y: 0 }, { x: 65, y: 100 }];
assert.equal(linkLabelAngle(renderedEdge(origin, end, { bends: middle })), steepAngle);
assert.equal(linkLabelAngle(renderedEdge(origin, end, { controls: middle })), steepAngle);
assert.equal(linkLabelAngle(renderedEdge(origin, end, { controls: [{ x: 120, y: 100 }] })), 0);
assert.equal(linkLabelAngle(renderedEdge(origin, { x: 100, y: 300 }, { bends: [{ x: 0, y: 300 }] })), Math.PI / 2);
const bounds = { left: 24, top: 24, right: 776, bottom: 500 };
for (const existing of [{ x: 776, y: 24 }, { x: 776, y: 500 }, { x: 24, y: 24 }]) {
    const placed = visibleHandlePosition(existing, bounds, [existing]);
    assert.ok(placed.x >= bounds.left && placed.x <= bounds.right);
    assert.ok(placed.y >= bounds.top && placed.y <= bounds.bottom);
    assert.ok(Math.hypot(placed.x - existing.x, placed.y - existing.y) >= 36, 'new point must not hide under an existing point at viewport edges');
}
const route = { mode: 'segments', points: [{ weight: 0.5, distance: 45 }] };
const cy = cytoscape({ headless: true, styleEnabled: true, style: CY_STYLE,
    layout: { name: 'preset' }, elements: [
        { data: { id: 'a' }, position: { x: 0, y: 0 } },
        { data: { id: 'b' }, position: { x: 100, y: 0 } },
        { data: { id: 'c' }, position: { x: 100, y: 2 } },
        { data: { id: 'ab', source: 'a', target: 'b', color: '#123456', enabled: false, manual_route: route } },
        { data: { id: 'ac', source: 'a', target: 'c' } }
    ] });
const edge = cy.$id('ab');
cy.style().selector('edge').style('transition-duration', '0s').update();
recomputeEdgeCurves(cy);
assert.equal(edge.style('curve-style'), 'segments');
assert.equal(edge.style('line-color'), 'rgb(137,145,156)');
edge.data('enabled', true);
assert.equal(edge.style('line-color'), 'rgb(18,52,86)');
cy.$id('b').position({ x: 300, y: 100 }); recomputeEdgeCurves(cy);
assert.deepEqual(edge.data('manual_route'), route);
edge.data('manual_route', null); recomputeEdgeCurves(cy);
assert.equal(edge.style('curve-style'), 'bezier');
cleanup(); cy.destroy();
console.log('Relative control geometry, manual route isolation and disabled link colors passed');
