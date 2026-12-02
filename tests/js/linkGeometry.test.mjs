import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { relativeControl, controlPosition } from '../../static/js/src/map/linkGeometry.js';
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
