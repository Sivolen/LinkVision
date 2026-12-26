import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
globalThis.window=new EventTarget();
globalThis.document=Object.assign(new EventTarget(),{documentElement:{getAttribute:()=> 'light'},getElementById:()=>null,querySelector:()=>null});
globalThis.localStorage={getItem:()=>null};
globalThis.MutationObserver=class{observe(){}disconnect(){}};
const route = {mode:'segments',points:[{weight:.4,distance:20}]};
const appearance = {color: '#123456', width: 4, style: 'dashed', font_size: 14};
const require = createRequire(import.meta.url);
const cytoscape = require('../../static/js/cytoscape.min.js');
const graph = cytoscape({
    headless: true, styleEnabled: true, layout: {name: 'preset'},
    elements: [
        {data: {id: '1'}, position: {x: 0, y: 0}},
        {data: {id: '2'}, position: {x: 100, y: 0}},
    ],
});
globalThis.cytoscape = () => graph;
const { initCy } = await import('../../static/js/src/map/core.js');
const { addLinkToGraph, updateLinkInGraph } = await import('../../static/js/src/map/elements.js');
initCy(1);
const viewport = {pan: {...graph.pan()}, zoom: graph.zoom()};
const created = {
    id: 99, source_device_id: 1, target_device_id: 2,
    source_interface: 'old-source', target_interface: 'old-target',
    enabled: false, manual_route: route, line_color: appearance.color,
    line_width: appearance.width, line_style: appearance.style, font_size: appearance.font_size,
};
addLinkToGraph(created);
addLinkToGraph(created);
assert.equal(graph.edges().length, 1, 'HTTP and socket events for one link must add only one edge');
const edge = graph.edges()[0];
const data = edge.data();
assert.equal(data.source_interface, undefined);
assert.equal(data.target_interface, undefined);
// Old maps may still carry both API fields and graph fields.
edge.data({source_interface: created.source_interface, target_interface: created.target_interface});

updateLinkInGraph({id:99,source_interface:'new-source',target_interface:'new-target'});
assert.equal(data.label,'new-source ↔ new-target');
assert.equal(data.srcIface,'new-source');
assert.equal(data.tgtIface,'new-target');
assert.deepEqual(data.manual_route, route);
assert.equal(data.enabled, false);
for (const [field, value] of Object.entries(appearance)) assert.equal(data[field], value);
updateLinkInGraph({id:99,enabled:true});
assert.equal(data.label,'new-source ↔ new-target','A later appearance-only patch must preserve the new ports');
const { captureTopology } = await import('../../static/js/src/map/smartLayout/snapshot.js');
// Headless Cytoscape has no renderer for curve control points.
edge.controlPoints = () => [];
const cy = {
    container: () => ({getBoundingClientRect: () => ({})}), zoom: () => 1,
    nodes: () => [], edges: () => [edge],
};
const [link] = captureTopology(cy, new Set(), false).topology.edges;
assert.deepEqual([link.sourceInterface, link.targetInterface], ['new-source', 'new-target']);
assert.deepEqual({pan: graph.pan(), zoom: graph.zoom()}, viewport);
graph.destroy();
console.log('Port updates change labels and endpoints without changing geometry, appearance or camera');
