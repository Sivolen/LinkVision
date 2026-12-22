import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calculateLayout, layoutPreparedTopology } from '../../static/js/src/map/smartLayout/calculate.js';
import { components, coreNumbers, networkRoles, normalize, structuralStats } from '../../static/js/src/map/smartLayout/topology.js';
import { detectProfile } from '../../static/js/src/map/smartLayout/strategies.js';
import ELK from "elkjs/lib/elk.bundled.js";
import { createHierarchy, mesh } from '../../static/js/src/map/smartLayout/engines.js';
import { pack, rectangle, score, throughRectangle } from '../../static/js/src/map/smartLayout/packing.js';
import { generateCandidates, rankFullCandidates } from '../../static/js/src/map/smartLayout/candidates.js';
import { canonicalRequest } from '../../static/js/src/map/smartLayout/input.js';
import { fitMapContent } from '../../static/js/src/map/fit.js';
import { accessRegions } from '../../static/js/src/map/smartLayout/spatial.js';
import { extractBackbone, orientGroups, planBackbone, placeBackbone } from '../../static/js/src/map/smartLayout/backbone.js';
import { routeDiagram } from '../../static/js/src/map/smartLayout/routing.js';
import { compactSegments, segmentGeometry } from '../../static/js/src/map/smartLayout/segments.js';
import { zeroStateTopology } from './fixtures/zeroStateTopology.mjs';

const hierarchy = createHierarchy(new ELK());
const node = (id, x = 0, y = 0, props = {}) => ({ id, x, y, w: 40, h: 36, ...props });
const graph = (nodes, pairs, groups = []) => ({ nodes, groups, edges: pairs.map(([source, target], id) => ({ id, source, target })) });
const run = (topology, request = {}) => calculateLayout({ topology, mode: 'full', ...request }, { hierarchy, mesh });

test('spatial decomposition keeps transit cycle vertices and attaches pendant trees exactly once', () => {
    const input = graph(['a','b','c','d','e','f','g'].map(id => node(id)),
        [['a','b'],['b','c'],['c','a'],['a','d'],['d','e'],['b','f'],['f','g']]);
    const normalized = normalize(input);
    const regions = accessRegions([...normalized.nodes.values()], normalized.adjacency);
    assert.deepEqual(regions.map(region => [...region].sort()).sort((a,b)=>a[0].localeCompare(b[0])),
        [['a','d','e'],['b','f','g'],['c']]);
});

test('spatial decomposition preserves a bridge-separated transport ring as a region', () => {
    const input = graph(['a','b','c','d','e','f','g','h','i'].map(id => node(id)),
        [['a','b'],['b','c'],['c','d'],['d','a'],['b','e'],['e','f'],['f','g'],['g','e'],['c','h'],['h','i']]);
    const normalized = normalize(input);
    const regions = accessRegions([...normalized.nodes.values()], normalized.adjacency);
    assert.ok(regions.some(region => ['a','b','c','d','h','i'].every(id => region.includes(id))));
    assert.equal(new Set(regions.flat()).size, input.nodes.length);
    assert.equal(regions.flat().length, input.nodes.length);
});

test('spatial region solver preserves the physical graph and separates mixed areas deterministically', async () => {
    const nodes = Array.from({length: 48}, (_,i) => node('area-' + i, i * 100, i % 5 * 200));
    const pairs = [['area-0','area-12'],['area-12','area-24'],['area-24','area-36'],['area-36','area-0'],['area-0','area-24']];
    for (let region=0; region<4; region++) for (let i=1; i<12; i++) pairs.push(['area-'+region*12,'area-'+(region*12+i)]);
    const topology = graph(nodes, pairs), serialized = JSON.stringify(topology);
    const settings = { strategy: 'spatial' };
    const first = await run(topology, { settings, seed: 42 });
    const second = await run(topology, { settings, seed: 42 });
    assert.ok(first.applicable);
    assert.equal(first.metrics.after.physicalLinks, pairs.length);
    assert.equal(first.metrics.after.overlaps, 0);
    assert.deepEqual(first.positions, second.positions);
    assert.equal(JSON.stringify(topology), serialized);
    assert.ok(first.diagnostics.global.some(entry => entry.method === 'multilevel-spatial'));
});

test('V5 rejects missing physical endpoints and duplicate IDs while retaining parallel links', () => {
    const topology = graph([node('a'), node('b')], [['a', 'b'], ['a', 'b']]);
    assert.equal(canonicalRequest({ topology }).request.topology.edges.length, 2);
    assert.throws(() => canonicalRequest({ topology: { ...topology, edges: [topology.edges[0], topology.edges[0]] } }), /invalid-topology/);
    assert.throws(() => canonicalRequest({ topology: { ...topology, edges: [{ id: 1, source: 'a', target: 'missing' }] } }), /invalid-topology/);
});

test('V5 accepts collapsed editor proxies while excluding them from physical topology', () => {
    const topology = graph([node('a', 0, 0, { parent: 'g' }), node('b', 300, 0)], [['a', 'b']],
        [node('g', 0, 0, { w: 200, h: 200 })]);
    topology.edges.push({ id: 'proxy', source: 'g', target: 'b', collapsedProxy: true });
    const canonical = canonicalRequest({ topology }).request.topology;
    assert.equal(canonical.edges.length, 2);
    const normalized = normalize(canonical);
    assert.equal(normalized.pairs.length, 1);
    assert.equal(normalized.pairs[0].physical, 1);
});

test('V5 ranking rejects dominated geometry and protects zero device obstructions before area', () => {
    const candidate = (variant, edgeNode, area, crossings, cost, applicable = true) => ({ variant, applicable,
        quality: { cost }, metrics: { after: { edgeNode, edgeLabel: 0, edgeForeignGroup: 0, area, crossings, length: 100 } } });
    const candidates = [candidate('original', 0, 1, 0, 0), candidate('full', 0, 1000, 3, .5),
        candidate('compact', 1, 10, 2, .01), candidate('layered', 0, 1500, 4, .2),
        candidate('force', 0, 1, 0, 0, false)];
    const ranking = rankFullCandidates(candidates);
    assert.equal(ranking.preferred, 1);
    assert.deepEqual(ranking.frontier, [1, 2]);
});

test('V5 overlap validation records the identity of device cards rather than just their count', () => {
    const topology = graph([node('a', 0, 0, { label: { x: 0, y: 70, w: 100, h: 30 } }),
        node('b', 0, 70), node('c', 300, 70)], []);
    const g = normalize(topology), old = new Set(), next = new Set();
    score(g, new Map(), new Map(), old);
    score(g, new Map([['b', { x: 300, y: 70 }], ['c', { x: 0, y: 70 }]]), new Map(), next);
    assert.ok(old.has(JSON.stringify(['device-card-overlap', 'b', 'a'])));
    assert.ok(next.has(JSON.stringify(['device-card-overlap', 'c', 'a'])));
    assert.ok([...next].some(item => !old.has(item)));
});

test('V5 Fit lowers only the required viewport bound to contain the complete large map', () => {
    let minimum = .1, fitted;
    const content = { boundingBox: () => ({ w: 20000, h: 10000 }) };
    const cy = { elements: () => content, width: () => 1000, height: () => 800,
        minZoom: value => value === undefined ? minimum : minimum = value,
        fit: (elements, padding) => { fitted = { elements, padding }; } };
    fitMapContent(cy);
    assert.ok(minimum < .045);
    assert.equal(fitted.elements, content);
    assert.equal(fitted.padding, 50);
});

test('V5 pendant access trees remain local regions instead of separate backbone communities', async () => {
    const nodes = Array.from({ length: 4 }, (_, i) => node('core-' + i));
    const pairs = [['core-0', 'core-1'], ['core-1', 'core-2'], ['core-2', 'core-3'],
        ['core-3', 'core-0'], ['core-0', 'core-2']];
    for (let i = 0; i < 4; i++) for (let j = 0; j < 6; j++) {
        const a = 'access-' + i + '-' + j, b = 'host-' + i + '-' + j;
        nodes.push(node(a), node(b)); pairs.push(['core-' + i, a], [a, b]);
    }
    const topology = graph(nodes, pairs), original = JSON.stringify(topology);
    const result = await run(topology);
    assert.ok(result.applicable);
    assert.ok(result.diagnostics.segments.length < 24, JSON.stringify(result.diagnostics.segments));
    assert.equal(result.metrics.after.physicalLinks, pairs.length);
    assert.equal(result.metrics.after.overlaps, 0);
    assert.equal(Object.keys(result.positions).length, nodes.length);
    assert.equal(JSON.stringify(topology), original);
});

test('V5 card-aware packing protects the full asymmetric label footprint', () => {
    const items = [node('a', 0, 0, { label: { x: 0, y: 70, w: 120, h: 30 } }), node('b', 0, 70)];
    const positions = pack(items, new Map(items.map(item => [item.id, item])), null, 28, 0, { cards: true });
    const metrics = score(normalize(graph(items, [])), positions);
    assert.equal(metrics.overlaps + metrics.labelOverlaps + metrics.deviceLabelOverlaps, 0);
});

test('V4 compacts independent engineering regions by translation and preserves every relative coordinate', () => {
    const topology = graph([node('a', 0, 0), node('b', 0, 150), node('c', 900, 20), node('d', 900, 170),
        node('e', 1800, 0), node('f', 1800, 150)], [['a', 'b'], ['c', 'd']]);
    const g = normalize(topology), regions = [{ members: ['a', 'b'] }, { members: ['c', 'd'] }, { members: ['e', 'f'], profile: 'isolated' }];
    const positions = Object.fromEntries(topology.nodes.map(({ id, x, y }) => [id, { x, y }]));
    const baseline = { positions, roles: {}, diagnostics: { segments: regions }, metrics: { after: score(g, new Map(Object.entries(positions))) } };
    const result = compactSegments(g, topology, baseline, { gap: 28 }, regions);
    assert.ok(result.best, JSON.stringify(result.attempts?.map(attempt => attempt.reasons)));
    assert.ok(result.best.saving > .2);
    assert.equal(result.best.after.overlaps, 0);
    assert.equal(result.best.after.clearanceViolations, 0);
    assert.ok(result.best.distortion < 1e-6);
    assert.equal(result.best.next.edgeNode, 0);
    assert.equal(result.best.next.edgeLabel, 0);
    for (const { members: [a, b] } of regions) {
        assert.equal(result.best.positions[b].x - result.best.positions[a].x, positions[b].x - positions[a].x);
        assert.ok(Math.abs(result.best.positions[b].y - result.best.positions[a].y - (positions[b].y - positions[a].y)) < 1e-6);
    }
});

test('V4 rejects compacting already conflicting segment envelopes and measures routed foreign crossings', () => {
    const topology = graph([node('a', 0, 0), node('b', 220, 0), node('f', 110, 0), node('g', 110, 70)], [['a', 'b'], ['f', 'g']]);
    const g = normalize(topology), regions = [{ members: ['a', 'b'] }, { members: ['f', 'g'] }];
    const positions = Object.fromEntries(topology.nodes.map(({ id, x, y }) => [id, { x, y }]));
    const direct = segmentGeometry(g, topology, regions, positions, {}, 28);
    const routed = segmentGeometry(g, topology, regions, positions, { '0': [{ x: 0, y: 0 }, { x: 0, y: -150 }, { x: 220, y: -150 }, { x: 220, y: 0 }] }, 28);
    assert.ok(direct.foreignSegmentCrossings > routed.foreignSegmentCrossings);
    const baseline = { positions, roles: {}, diagnostics: { segments: regions }, metrics: { after: score(g, new Map(Object.entries(positions))) } };
    assert.equal(compactSegments(g, topology, baseline, { gap: 28 }, regions).reason, 'engineering-segments-already-close');
});

for (const spokes of [8, 24, 48, 96]) test(`V4 preserves a readable ${spokes}-neighbor star`, async () => {
    const nodes = Array.from({ length: spokes + 1 }, (_, index) => node(String(index), 0, 0, { label: { x: 0, y: 38, w: 110, h: 24 } }));
    const topology = graph(nodes, nodes.slice(1).map(item => ['0', item.id]));
    const result = await generateCandidates({ topology, mode: 'full', seed: 42 }, true, { hierarchy, mesh });
    const best = result.candidates[result.preferred];
    assert.ok(best.applicable);
    assert.equal(best.metrics.after.overlaps, 0);
    assert.equal(best.metrics.after.labelOverlaps, 0);
    assert.equal(best.metrics.after.edgeNode, 0);
    assert.equal(best.metrics.after.physicalLinks, spokes);
});

test('anonymized exported topology preserves its redundant tier and all physical links across both adapters', async () => {
    const topology = JSON.parse(readFileSync(new URL('./fixtures/realTopology132.json', import.meta.url)));
    const before = JSON.stringify(topology);
    const normalized = normalize(topology);
    const parts = components([...normalized.nodes.keys()], normalized.adjacency).sort((a, b) => b.length - a.length);
    assert.deepEqual(parts.filter(part => part.length > 1).map(part => part.length), [49, 4, 2, 2]);
    assert.equal(parts.filter(part => part.length === 1).length, 75);
    assert.equal(normalized.pairs.length, 65);
    assert.equal(topology.edges.length, 73);
    const request = { topology, mode: 'full', settings: {}, seed: 42, source: 'map', diagnostic: true };
    const result = await generateCandidates(request, true, { hierarchy, mesh });
    const selected = result.candidates[result.preferred];
    assert.notEqual(selected.variant, 'original');
    assert.ok(selected.applicable);
    assert.equal(Object.keys(selected.positions).length, 132);
    assert.equal(selected.metrics.after.overlaps, 0);
    assert.equal(selected.metrics.after.labelOverlaps, 0);
    assert.equal(selected.metrics.after.deviceLabelOverlaps, 0);
    assert.equal(selected.metrics.after.edgeNode, 0);
    assert.equal(selected.metrics.after.physicalLinks, 73);
    assert.ok(selected.metrics.after.physicalLength >= selected.metrics.after.length);
    if (selected.variant === 'compact') {
        const packing = selected.diagnostics.compactPacking;
        const engineering = result.candidates.find(candidate => candidate.variant === packing.reference);
        assert.ok(packing.internalGeometryDistortion < 1e-6);
        assert.equal(packing.after.overlaps, 0);
        assert.equal(packing.after.clearanceViolations, 0);
        for (const key of ['crossings', 'edgeNode', 'edgeLabel']) assert.ok(selected.metrics.after[key] <= engineering.metrics.after[key]);
    }
    assert.ok(selected.metrics.after.crossings < result.candidates[0].metrics.after.crossings);
    assert.ok(selected.quality.cost < result.candidates[0].quality.cost);
    assert.ok(result.diagnostics.redundantTiers.some(tier => tier.shared.length === 11));
    const geometry = part => {
        const boxes = part.map(id => {
            const item = normalized.nodes.get(id), point = selected.positions[id];
            return rectangle({ w: Math.max(item.w, item.label.w), h: item.h + item.label.h }, point);
        });
        return { x1: Math.min(...boxes.map(box => box.x1)), x2: Math.max(...boxes.map(box => box.x2)),
            y1: Math.min(...boxes.map(box => box.y1)), y2: Math.max(...boxes.map(box => box.y2)) };
    };
    const blocks = [...parts.filter(part => part.length > 1), parts.filter(part => part.length === 1).flat()].map(geometry);
    for (const [index, a] of blocks.entries()) for (const b of blocks.slice(index + 1)) {
        assert.ok(a.x2 <= b.x1 || b.x2 <= a.x1 || a.y2 <= b.y1 || b.y2 <= a.y1, 'independent components overlap');
    }
    const draft = { ...topology, nodes: topology.nodes.map(({ x, y, ...item }) => item) };
    const discovery = await generateCandidates({ ...request, topology: draft, source: 'discovery' }, true, { hierarchy, mesh });
    const candidate = discovery.candidates[discovery.preferred];
    assert.equal(candidate.variant, selected.variant);
    assert.deepEqual(candidate.positions, selected.positions);
    assert.deepEqual(candidate.routes || {}, selected.routes || {});
    assert.equal(JSON.stringify(topology), before);
});

test('orthogonal preview detours around an unrelated group and preserves hand-routed links', () => {
    const topology = graph([node('a', 0, 0), node('b', 280, 0)],
        [['a', 'b'], ['a', 'b'], ['a', 'b']], [node('foreign', 140, 0, { w: 80, h: 80 })]);
    topology.edges[2].manual = { mode: 'segments', points: [{ weight: 0.5, distance: -80 }] };
    const result = routeDiagram(topology, normalize(topology), new Map(), new Map(), {});
    assert.equal(result.metrics.routed, 2);
    assert.equal(result.metrics.manual, 1);
    assert.equal(result.routes['2'], undefined);
    assert.notDeepEqual(result.routes['0'], result.routes['1']);
    for (const route of Object.values(result.routes)) {
        assert.deepEqual(route[0], { x: 0, y: 0 });
        assert.deepEqual(route.at(-1), { x: 280, y: 0 });
        assert.ok(route.some(point => Math.abs(point.y) > 40));
        assert.ok(route.slice(1).every((point, index) => point.x === route[index].x || point.y === route[index].y));
    }
});

for (const count of [100, 400, 1000]) {
    test(`zero-state places ${count} ungrouped devices without coordinates or roles`, async () => {
        const topology = zeroStateTopology(count);
        const original = JSON.stringify(topology);
        const result = await layoutPreparedTopology(topology, { hierarchy, mesh }, { seed: 70 });
        const inferred = result.diagnostics.virtualTopology;
        assert.ok(result.applicable, JSON.stringify(result.warnings));
        assert.equal(Object.keys(result.positions).length, count);
        assert.equal(result.metrics.after.overlaps, 0);
        assert.deepEqual(result.groupBounds, {});
        assert.equal(inferred.components.length, count / 100);
        assert.ok(inferred.clusters.length > 1);
        assert.ok(inferred.backbone.length > 1);
        assert.ok(result.diagnostics.global.some(entry => entry.links && entry.blocks < count));
        assert.ok(result.roles['node-1'].role !== 'Core');
        assert.equal(JSON.stringify(topology), original);
    });
}

test('zero-state equivalent inputs include an all-zero coordinate snapshot', async () => {
    const topology = zeroStateTopology(100);
    const coincident = { ...topology, nodes: topology.nodes.map(item => ({ ...item, x: 0, y: 0 })) };
    const first = await layoutPreparedTopology(topology, { hierarchy, mesh });
    const second = await layoutPreparedTopology(coincident, { hierarchy, mesh });
    assert.ok(first.applicable && second.applicable);
    for (const { id } of topology.nodes) {
        assert.deepEqual(second.positions[id] || { x: 0, y: 0 }, first.positions[id]);
    }
    const plan = await generateCandidates({ topology, mode: 'full' }, true, { hierarchy, mesh });
    assert.ok(plan.candidates[plan.preferred].applicable);
    assert.ok(plan.candidates.every(candidate => candidate.variant !== 'original'));
});

test('zero-state preserves user groups and does not infer a backbone from a star hub', async () => {
    const topology = zeroStateTopology(100);
    topology.groups = [{ id: 'existing' }];
    topology.nodes.slice(0, 20).forEach(item => { item.parent = 'existing'; });
    const result = await layoutPreparedTopology(topology, { hierarchy, mesh });
    assert.ok(result.applicable, JSON.stringify(result.warnings));
    assert.deepEqual(Object.keys(result.groupBounds), ['existing']);
    const grouped = new Set(topology.nodes.slice(0, 20).map(item => item.id));
    assert.ok(result.diagnostics.virtualTopology.clusters.flat().every(id => !grouped.has(id)));
    const star = {
        nodes: Array.from({ length: 10 }, (_, id) => ({ id })),
        edges: Array.from({ length: 9 }, (_, i) => ({ source: 0, target: i + 1 })),
    };
    const starResult = await layoutPreparedTopology(star);
    assert.ok(starResult.applicable);
    assert.equal(starResult.roles[0].role, 'Hub');
    assert.deepEqual(starResult.diagnostics.virtualTopology.backbone, []);
    assert.equal(normalize(star, { prepared: true }).pairs.length, 9);
    await assert.rejects(() => layoutPreparedTopology(star, undefined, { constraints: { pinned: [0] } }), /unplaced-pin/);
});

test('normalizes physical parallels, loops and disconnected devices', () => {
    const topology = graph(['a', 'b', 'c', 'd'].map(id => node(id)), [['a', 'a'], ['a', 'b'], ['b', 'a'], ['b', 'c']]);
    const normalized = normalize(topology);
    assert.equal(normalized.adjacency.get('a').size, 1);
    assert.equal(normalized.pairs.find(edge => edge.source === 'a').physical, 2);
    assert.deepEqual(components([...normalized.nodes.keys()], normalized.adjacency), [['a', 'b', 'c'], ['d']]);
    assert.deepEqual(structuralStats([...normalized.nodes.keys()], normalized.adjacency).articulation, ['b']);
    assert.throws(() => normalize(graph([node('bad', NaN)], [])), /invalid-topology/);
    assert.throws(() => normalize(graph([], [], [node('self', 0, 0, { group: true, parent: 'self' })])), /invalid-hierarchy/);
});

test('identifies ring, hub, leaf-spine and keeps explicit device roles', async () => {
    const ring = graph(['a', 'b', 'c', 'd', 'e'].map(id => node(id)), [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'a'], ['a', 'e']]);
    const hub = graph(Array.from({ length: 49 }, (_, i) => node(String(i))), Array.from({ length: 48 }, (_, i) => ['0', String(i + 1)]));
    const fabric = graph([node('s1', 0, 0, { role: 'Spine' }), node('s2'), ...['a', 'b', 'c'].map(id => node(id))],
        ['s1', 's2'].flatMap(id => ['a', 'b', 'c'].map(peer => [id, peer])).slice(0, 5));
    for (const [topology, expected] of [[ring, 'ring'], [hub, 'hub'], [fabric, 'leaf-spine']]) {
        const normalized = normalize(topology);
        assert.equal(detectProfile([...normalized.nodes.values()], normalized.adjacency, networkRoles(normalized)), expected);
        const result = await run(topology);
        assert.ok(result.applicable);
        assert.equal(result.metrics.after.overlaps, 0);
    }
    assert.deepEqual((await run(fabric)).roles.s1, { role: 'Spine', confidence: 1 });
});

test('preserves deep nesting, fixed devices, hidden objects and mandatory bounds', async () => {
    const groups = [
        node('outer', 0, 0, { w: 800, h: 600, group: true }),
        node('middle', 0, 0, { w: 440, h: 340, group: true, parent: 'outer' }),
        node('inner', 0, 0, { w: 240, h: 170, group: true, parent: 'middle' }),
    ];
    const topology = graph([
        node('a', -35, 0, { parent: 'inner' }), node('b', 35, 0, { parent: 'inner' }),
        node('c', 170, 140, { parent: 'middle', fixed: true }), node('hidden', 360, 20, { parent: 'outer', visible: false }),
        node('portal', 550, 20, { shape: true, portal: true }),
    ], [['a', 'b'], ['b', 'c']], groups);
    const original = JSON.stringify(topology);
    const result = await run(topology, { mode: 'preserve', settings: { profile: 'grid', gap: 12, levelGap: 12 } });
    assert.equal(JSON.stringify(topology), original);
    assert.equal(result.groupBounds.outer.x, 0);
    assert.equal(result.groupBounds.inner.x, 0);
    for (const id of ['c', 'hidden', 'portal']) assert.equal(result.positions[id], undefined);
    assert.ok(result.applicable);
    assert.equal(result.metrics.after.overlaps, 0);
    const partial = await run(topology, { mode: 'hybrid', scope: { ids: ['a'] } });
    assert.deepEqual(Object.keys(partial.positions).filter(id => id !== 'a'), []);
});

test('incremental keeps existing coordinates and places new devices near their neighbor', async () => {
    const topology = graph([node('existing', 240, 240), node('new1', 240, 240), node('new2', 240, 240)],
        [['existing', 'new1'], ['existing', 'new2']]);
    const result = await run(topology, { mode: 'incremental', scope: { ids: ['new1', 'new2'] } });
    assert.ok(result.applicable);
    assert.equal(result.positions.existing, undefined);
    assert.equal(result.metrics.after.overlaps, 0);
    assert.ok(Math.abs(result.positions.new1.x - 240) < 200);
    const impossible = await run(topology, { mode: 'incremental', scope: { ids: ['new1', 'new2'] },
        constraints: { bounds: { x1: 220, y1: 220, x2: 260, y2: 260 } } });
    assert.equal(impossible.metrics.moved, 0);
    assert.ok(impossible.warnings.some(warning => warning.code === 'no-space'));
});

test('incremental with no pending devices does not infer a target from the origin', async () => {
    const topology = graph([node('origin', 0, 0), node('other', 320, 100)], [['origin', 'other']]);
    const result = await run(topology, { mode: 'incremental' });
    assert.deepEqual(result.positions, {});
    assert.ok(result.warnings.some(warning => warning.code === 'no-incremental-targets'));
});

test('incremental seats a pending component between two fixed gateways', async () => {
    const topology = graph([
        node('west', 0, 0), node('east', 480, 0),
        node('new1', 0, 0, { unplaced: true }), node('new2', 0, 0, { unplaced: true }),
    ], [['west', 'new1'], ['new1', 'new2'], ['new2', 'east']]);
    const result = await run(topology, { mode: 'incremental' });
    assert.ok(result.applicable);
    assert.deepEqual(Object.keys(result.positions).sort(), ['new1', 'new2']);
    assert.equal(result.metrics.after.overlaps, 0);
    for (const point of Object.values(result.positions)) assert.ok(point.x > 0 && point.x < 480);
});

test('incremental places a pending device within a nested group and records outward gateways', async () => {
    const groups = [
        node('outer', 0, 0, { group: true, w: 600, h: 420 }),
        node('inner', 0, 0, { group: true, parent: 'outer', w: 300, h: 220 }),
    ];
    const topology = graph([
        node('local', 60, 10, { parent: 'inner' }),
        node('pending', 60, 10, { parent: 'inner', unplaced: true }),
        node('border', 420, 10, { role: 'Core' }),
    ], [['local', 'pending'], ['pending', 'border']], groups);
    const result = await run(topology, { mode: 'incremental' });
    assert.ok(result.applicable);
    assert.deepEqual(Object.keys(result.positions), ['pending']);
    for (const { id, x, y, w, h } of groups) {
        assert.deepEqual(result.groupBounds[id], { x, y, w, h });
    }
    assert.equal(result.metrics.after.boundary, 0);
    assert.equal(result.metrics.after.overlaps, 0);
    const inner = result.diagnostics.gateways.find(item => item.group === 'inner');
    assert.ok(inner.ports.some(port => port.id === 'pending' && port.backbone.includes('border')));
});

test('a bridge between separate rings yields two ring strategies', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const topology = graph(ids.map(id => node(id)),
        [['a', 'b'], ['b', 'c'], ['c', 'a'], ['c', 'd'], ['d', 'e'], ['e', 'f'], ['f', 'd']]);
    const result = await run(topology);
    assert.equal(result.strategies.filter(item => item.profile === 'ring').length, 2);
    assert.equal(result.metrics.after.overlaps, 0);
});

test('ELK and fCoSE are deterministic with fixed input and manual geometry stays intact', async () => {
    const topology = graph(Array.from({ length: 9 }, (_, i) => node(String(i), i * 6, i % 2, { w: 24 + i * 5 })),
        Array.from({ length: 8 }, (_, i) => [String(i), String(i + 1)]));
    topology.edges[0].manual = { mode: 'segments', points: [{ weight: 0.3, distance: 18 }] };
    for (const profile of ['hierarchy', 'mesh']) {
        const request = { seed: 70, settings: { profile } };
        const first = await run(topology, request), second = await run(topology, request);
        assert.ok(first.strategies.some(item => item.actual === (profile === 'hierarchy' ? 'ELK Layered' : 'fCoSE')));
        assert.deepEqual(first.positions, second.positions);
        assert.ok(first.warnings.some(warning => warning.code === 'manual-routes'));
        assert.equal(first.metrics.after.overlaps, 0);
    }
    assert.equal(topology.edges[0].manual.points[0].distance, 18);
});

test('a failed engine is identifiable and the local fallback returns finite positions', async () => {
    const topology = graph([node('a'), node('b'), node('c')], [['a', 'b'], ['b', 'c']]);
    const plan = await calculateLayout({ topology, mode: 'full', settings: { profile: 'mesh' } }, {
        mesh() { throw new Error('test engine failure'); },
    });
    assert.ok(plan.applicable);
    assert.equal(plan.diagnostics.fallbacks.length, 1);
    assert.deepEqual(plan.diagnostics.fallbacks.map(({ planned, actual, nodes, reason }) => [planned, actual, nodes, reason]),
        [['fCoSE', 'bounded levels', 3, 'test engine failure']]);
});

test('quality separates icons, labels, nesting and unique independent edge crossings', () => {
    const topology = graph([
        node('a', -60, -60, { parent: 'inner', label: { x: 65, y: 0, w: 40, h: 12 } }),
        node('b', 60, 60), node('c', -60, 60),
        node('d', 60, -60, { label: { x: -55, y: 0, w: 40, h: 12 } }),
    ], [['a', 'b'], ['b', 'a'], ['c', 'd'], ['a', 'd']], [
        node('outer', -60, -60, { group: true, w: 100, h: 100 }),
        node('inner', -60, -60, { group: true, parent: 'outer', w: 80, h: 80 }),
    ]);
    const metrics = score(normalize(topology), new Map());
    assert.equal(metrics.overlaps, 0);
    assert.equal(metrics.labelOverlaps, 1);
    assert.equal(metrics.groupOverlaps, 0);
    assert.equal(metrics.tested, 1);
    assert.equal(metrics.crossings, 1);
    assert.equal(metrics.exact, true);
});

test('legacy combined footprints do not introduce phantom collisions in preserve mode', async () => {
    const topology = graph([
        node('a', 100, 100, { w: 85, h: 110, iconW: 40, iconH: 36 }),
        node('b', 150, 100, { w: 85, h: 110, iconW: 40, iconH: 36 }),
    ], [['a', 'b']]);
    const result = await run(topology, { mode: 'preserve' });
    assert.equal(result.metrics.moved, 0);
    assert.equal(result.metrics.after.overlaps, 0);
});

test('original is preferred for a clean map when preserve proposes no improvement', async () => {
    const topology = graph([node('a', 100, 100), node('b', 200, 200)], [['a', 'b']]);
    const result = await generateCandidates({ topology, mode: 'preserve' }, false, { hierarchy, mesh });
    assert.equal(result.candidates[result.preferred].variant, 'original');
    assert.equal(result.candidates[0].metrics.moved, 0);
});

test('group reflection can move the actual uplink toward its neighbor without moving the group', () => {
    const topology = graph([
        node('port', -60, 0, { parent: 'g' }), node('local', 60, 0, { parent: 'g' }),
        node('peer', 450, 0),
    ], [['port', 'peer'], ['local', 'port']], [node('g', 0, 0, { w: 200, h: 120, group: true })]);
    const bounds = new Map([['g', topology.groups[0]]]), positions = new Map();
    orientGroups(normalize(topology), new Map(), positions, bounds);
    assert.equal(positions.get('port').x, 60);
    assert.equal(positions.get('local').x, -60);
    assert.equal(bounds.get('g').x, 0);
    const pinned = new Map();
    orientGroups(normalize(topology), new Map([['g', { fixed: true }]]), pinned, bounds);
    assert.equal(pinned.size, 0);
});

test('a quarter turn can align a two-port segment without rotating the devices', () => {
    const topology = graph([
        node('left', -60, 0, { parent: 'g' }), node('right', 60, 0, { parent: 'g' }),
        node('top', 0, -240), node('bottom', 0, 240),
    ], [['left', 'top'], ['right', 'bottom']], [node('g', 0, 0, { w: 200, h: 115, group: true })]);
    const frames = new Map([['g', topology.groups[0]]]), positions = new Map();
    const result = orientGroups(normalize(topology), new Map(), positions, frames);
    assert.equal(result.quarterTurns, 1);
    assert.deepEqual(positions.get('left'), { x: 0, y: -60 });
    assert.deepEqual(positions.get('right'), { x: 0, y: 60 });
    topology.edges[0].manual = { mode: 'segments', points: [{ weight: 0.3, distance: 18 }] };
    const locked = new Map();
    assert.equal(orientGroups(normalize(topology), new Map(), locked, new Map([['g', topology.groups[0]]])).skippedManual, 1);
    assert.equal(locked.size, 0);
});

test('crossing and corridor metrics use the saved manual route in its source direction', () => {
    const topology = graph([
        node('z', 50, 100), node('a', 250, 100),
        node('b', 150, 150), node('c', 150, 250),
    ], [['z', 'a'], ['b', 'c']]);
    const straight = score(normalize(topology), new Map());
    topology.edges[0].manual = { mode: 'segments', points: [{ weight: 0.35, distance: 100 }] };
    const bent = score(normalize(topology), new Map());
    assert.equal(straight.crossings, 0);
    assert.equal(bent.crossings, 1);
    assert.ok(bent.length > straight.length);
});

test('the contracted ring keeps distinct groups and records both attachment devices per group', async () => {
    const groups = Array.from({ length: 5 }, (_, i) => node(`g${i}`, i * 320, 100, { group: true, w: 180, h: 160 }));
    const nodes = groups.flatMap(({ id, x }) => [
        node(`${id}a`, x - 40, 100, { parent: id }), node(`${id}b`, x + 40, 100, { parent: id }),
    ]);
    const topology = graph(nodes, groups.flatMap(({ id }, index) => [
        [`${id}a`, `${id}b`], [`${id}b`, `g${(index + 1) % groups.length}a`],
    ]), groups);
    const plan = await run(topology);
    assert.ok(plan.applicable);
    const root = plan.diagnostics.global.find(item => item.scope === null);
    assert.equal(root.blocks, groups.length);
    assert.equal(root.links, groups.length);
    assert.equal(root.ports.length, 2 * groups.length);
    assert.equal(plan.strategies.find(item => item.backbone)?.profile, 'ring');
    assert.equal(plan.metrics.after.groupOverlaps, 0);
});

test('Backbone First has the same full composition from five coordinate distributions', async () => {
    const groups = [
        node('zone-a', -220, -100, { group: true, w: 400, h: 300 }),
        node('zone-b', 380, 100, { group: true, w: 320, h: 270 }),
        node('sub', -210, -105, { group: true, parent: 'zone-a', w: 250, h: 200 }),
        node('inner', -210, -100, { group: true, parent: 'sub', w: 120, h: 110 }),
    ];
    const devices = [
        node('a', -215, -120, { parent: 'inner', role: 'Core' }),
        node('a1', -215, -80, { parent: 'inner' }), node('a2', -130, -120, { parent: 'sub' }),
        node('a3', -350, -90, { parent: 'zone-a' }),
        node('b', 320, 80, { parent: 'zone-b', role: 'Core' }), node('b1', 440, 130, { parent: 'zone-b' }),
        node('core', 60, 10, { role: 'Core' }), node('out', 80, 260),
        node('free', 890, 900),
    ];
    const topology = graph(devices, [['a', 'a1'], ['a', 'a2'], ['a', 'a3'], ['b', 'b1'],
        ['a', 'core'], ['b', 'core'], ['a', 'b'], ['core', 'out']], groups);
    const positionSets = [
        item => item,
        (item, i) => ({ ...item, x: (i * 197 % 89) * 70, y: (i * 31 % 53) * 73 }),
        (item, i) => ({ ...item, x: (i % 5) * 150, y: Math.floor(i / 5) * 120 }),
        item => ({ ...item, x: -item.x, y: item.y }),
        item => ({ ...item, x: item.x * 17, y: item.y * 0.13 }),
    ];
    let expected;
    for (const transform of positionSets) {
        const input = { ...topology, nodes: devices.map(transform), groups: groups.map((item, index) => transform(item, index + devices.length)) };
        const result = await run(input, { seed: 70, settings: { strategy: 'backbone-first' } });
        assert.ok(result.applicable, JSON.stringify(result.warnings));
        const actual = [...input.nodes.map(item => result.positions[item.id] || item), ... Object.values(result.groupBounds)]
            .map(({ x, y }) => [Math.round(x * 1000), Math.round(y * 1000)]);
        if (expected) assert.deepEqual(actual, expected);
        else expected = actual;
    }
});

test('pinned descendant and manual route are diagnosed without suppressing safe previews', async () => {
    const groups = [
        node('outer', 0, 0, { group: true, w: 700, h: 500 }),
        node('inner', 0, 0, { group: true, parent: 'outer', w: 450, h: 280 }),
    ];
    const topology = graph([
        node('core', 0, 0, { parent: 'inner', role: 'Core', fixed: true }),
        node('leaf', 115, 10, { parent: 'inner' }), node('outside', 600, 100),
    ], [['core', 'leaf'], ['core', 'outside']], groups);
    topology.edges[1].manual = { mode: 'segments', points: [{ weight: 0.4, distance: 18 }] };
    const plan = await run(topology, { settings: { audit: true } });
    assert.ok(plan.applicable);
    assert.equal(plan.positions.core, undefined);
    for (const id of ['outer', 'inner']) {
        const row = plan.diagnostics.fixedGroups.find(item => item.id === id);
        assert.ok(row.reasons.includes('fixed-descendant'));
        assert.equal(row.pinnedDevices, 1);
        assert.equal(row.manual, true);
    }
    assert.ok(plan.diagnostics.stages.sectionPacking.length);
});

test('scoped quality ignores untouched topology but counts crossings with its links', () => {
    const topology = graph([
        node('a', 0, 0), node('b', 200, 200),
        node('c', 200, 0), node('d', 0, 200),
        node('e', 0, 140), node('f', 200, 140),
    ], [['a', 'b'], ['c', 'd'], ['e', 'f']]);
    const network = normalize(topology);
    const original = score(network, new Map());
    const scoped = score(network, new Map(), undefined, undefined, new Set(['a']));
    assert.equal(original.crossings, 3);
    assert.equal(scoped.crossings, 2);
    assert.equal(scoped.length, Math.hypot(200, 200));
});

test('scoped candidates include selected group descendants without moving outsiders', async () => {
    const topology = graph([
        node('a', 0, 0, { parent: 'sub' }), node('b', 15, 15, { parent: 'sub' }),
        node('outside', 400, 0),
    ], [['a', 'b'], ['a', 'outside']], [
        node('root', 0, 0, { w: 300, h: 300 }),
        node('sub', 0, 0, { w: 180, h: 180, parent: 'root' }),
    ]);
    const result = await generateCandidates({ topology, scope: { ids: ['sub'] }, mode: 'full', seed: 42 }, true,
        { hierarchy, mesh });
    const candidate = result.candidates.find(item => item.variant === 'full');
    assert.ok(candidate.applicable && candidate.metrics.moved > 0);
    assert.deepEqual(new Set(candidate.metrics.scoped.ids), new Set(['sub', 'a', 'b']));
    assert.equal(candidate.positions.outside, undefined);
});

test('linear backbone packs both sides and keeps its planned axis through refinement', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const blocks = ids.map(id => node(id, 0, 0, { group: [node(id)] }));
    const pairs = [['a', 'b'], ['b', 'c'], ['b', 'd'], ['b', 'e'], ['b', 'f']];
    const adjacency = normalize(graph(blocks, pairs)).adjacency;
    const offsets = { x: 0, y: 0 };
    const routes = pairs.map(([source, target]) => ({ source, target, sourcePort: source, targetPort: target,
        from: offsets, to: offsets }));
    const rank = new Map(ids.map((id, i) => [id, { core: i < 3, priority: i < 3 ? 5 : 1 }]));
    const options = { strategy: 'backbone-first', orientation: 'horizontal', groupGap: 60, levelGap: 100 };
    const plan = await planBackbone(blocks, adjacency, routes, rank, options, { hierarchy, mesh });
    const planned = plan.points;
    assert.ok((planned.get('d').y - planned.get('b').y) * (planned.get('e').y - planned.get('b').y) < 0);
    const { points } = placeBackbone(blocks, planned, routes, rank, options, undefined, [], plan.diagnostics);
    assert.equal(points.get('a').y, points.get('b').y);
    assert.equal(points.get('b').y, points.get('c').y);
    assert.ok(points.get('a').x < points.get('b').x && points.get('b').x < points.get('c').x);
});

test('orthogonal search routes through an alternating corridor beyond direct doglegs', () => {
    const geometry = [[-60, 0, 20, 350], [220, -170, 570, 20], [220, 170, 570, 20],
        [120, -50, 20, 230], [220, 50, 20, 230], [320, -50, 20, 230], [420, 50, 20, 230]];
    const groups = geometry.map(([x, y, w, h], i) => node('wall' + i, x, y, { w, h }));
    const topology = graph([node('a', 0, 0), node('b', 500, 0)], [['a', 'b']], groups);
    const result = routeDiagram(topology, normalize(topology), new Map(), new Map(), {});
    assert.equal(result.metrics.fallback, 0);
    assert.ok(result.metrics.bends > 3);
    const path = result.routes['0'];
    for (let i = 1; i < path.length; i++) {
        const a = path[i - 1], b = path[i];
        assert.ok(a.x === b.x || a.y === b.y);
        assert.ok(groups.every(group => !throughRectangle(a, b, rectangle(group))));
    }
});

test('scoring an orthogonal preview uses its physical path rather than the diagonal', () => {
    const topology = graph([
        node('a', 0, 0), node('b', 200, 200),
        node('c', 170, 30), node('d', 30, 170),
    ], [['a', 'b'], ['c', 'd']]);
    const network = normalize(topology);
    const original = score(network, new Map(), undefined, undefined, undefined, { edges: topology.edges });
    const routed = score(network, new Map(), undefined, undefined, undefined, { edges: topology.edges,
        routes: { 0: [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }] } });
    assert.equal(original.crossings, 1);
    assert.equal(routed.crossings, 0);
    assert.ok(routed.length > original.length);
});

test('k-core corroborates a redundant transit cycle without promoting a 48-port access star', () => {
    const ids = ['a', 'b', 'c', 'd', 'hub', ...Array.from({ length: 48 }, (_, index) => 'leaf' + index)];
    const pairs = [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'a'],
        ...ids.slice(5).map(id => ['hub', id])];
    const topology = graph(ids.map(id => node(id)), pairs);
    const { adjacency } = normalize(topology);
    const cohesion = coreNumbers(adjacency);
    assert.deepEqual(['a', 'b', 'c', 'd', 'hub'].map(id => cohesion.get(id)), [2, 2, 2, 2, 1]);
    const backbone = extractBackbone(ids.map(id => ({ id, group: [{ id }] })), adjacency);
    assert.equal(backbone.get('hub').core, false);
    assert.ok(backbone.get('a').resilientTransit);
});

test('explicit backbone mode protects the ring order through final refinement', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const topology = graph(ids.map(id => node(id)), ids.map((id, i) => [id, ids[(i + 1) % ids.length]]));
    const result = await run(topology, { mode: 'backbone', settings: { audit: true } });
    assert.ok(result.applicable);
    const { beforeOrientation, afterRefinement } = result.diagnostics.stages;
    assert.deepEqual(new Set(result.diagnostics.protectedBackbone.nodes), new Set(ids));
    assert.deepEqual(afterRefinement.positions, beforeOrientation.positions);
});

test('whole selected groups include descendants without moving nonselected peers', async () => {
    const groups = [
        node('g1', 0, 0, { w: 240, h: 220 }),
        node('sub', 0, 0, { parent: 'g1', w: 160, h: 140 }),
        node('g2', 0, 0, { w: 120, h: 120 }),
        node('outside', 900, 0, { w: 160, h: 160 }),
    ];
    const topology = graph([
        node('a', 0, 0, { parent: 'sub' }), node('b', 15, 15, { parent: 'sub' }),
        node('c', 35, 40, { parent: 'g2' }), node('d', 900, 0, { parent: 'outside' }),
    ], [['a', 'b'], ['a', 'c'], ['c', 'd']], groups);
    const result = await run(topology, { scope: { ids: ['g1', 'g2'] } });
    assert.ok(result.applicable && result.metrics.moved > 0);
    assert.equal(result.positions.d, undefined);
    assert.ok(result.metrics.scoped.ids.includes('sub'));
    assert.equal(result.groupBounds.outside.x, 900);
});

test('empty group frames remain static obstacles throughout calculation and apply preview', async () => {
    const group = node('empty', 450, 150, { w: 240, h: 150 });
    const topology = graph([node('a', 450, 150), node('b', 500, 140), node('c', 600, 140)],
        [['a', 'b'], ['b', 'c']], [group]);
    const result = await run(topology);
    assert.ok(result.applicable);
    assert.deepEqual(result.groupBounds.empty, { x: group.x, y: group.y, w: group.w, h: group.h });
    assert.ok(result.diagnostics.fixedGroups.find(item => item.id === 'empty').reasons.includes('empty-group'));
});

test('orthogonal plans omit straight paths and synthetic collapsed proxy links', () => {
    const topology = graph([node('a', 0, 0), node('b', 280, 0), node('c', 280, 280)],
        [['a', 'b'], ['a', 'c']]);
    topology.edges[1].collapsedProxy = true;
    const result = routeDiagram(topology, normalize(topology), new Map(), new Map(), {});
    assert.deepEqual(Object.keys(result.routes), []);
    assert.equal(result.metrics.preserved, 1);
    assert.equal(result.metrics.fallback, 0);
});

test('structure-preserving packing can resolve a slight intrusion at the obstacle boundary', () => {
    const fixed = node('obstacle', 0, 0, { fixed: true, w: 60, h: 60 });
    const target = node('target', 65, 0, { w: 60, h: 60 });
    const desired = new Map([['target', target]]);
    const points = pack([fixed, target], desired, undefined, 20, 0, { repairAtObstacle: true });
    assert.deepEqual(points.get('obstacle'), { x: 0, y: 0 });
    assert.ok(points.get('target').x >= 70 && points.get('target').x < 71);
    assert.equal(points.get('target').y, 0);
});

test('candidate generation keeps the recognized ungrouped Leaf-Spine topology', async () => {
    const spines = ['s1', 's2'], leaves = ['l1', 'l2', 'l3', 'l4'];
    const topology = graph([...spines, ...leaves].map((id, i) => node(id, i * 95, 0,
        { role: spines.includes(id) ? 'Spine' : 'Leaf' })), spines.flatMap(id => leaves.map(leaf => [id, leaf])));
    const result = await generateCandidates({ topology, mode: 'full', seed: 42 }, true, { hierarchy, mesh });
    const full = result.candidates.find(candidate => candidate.variant === 'full');
    assert.ok(full.strategies.some(strategy => strategy.actual === 'leaf-spine'));
    assert.ok(!result.candidates.some(candidate => candidate.variant === 'layered' || candidate.variant === 'force'));
});

test('engineering layout keeps redundant tiers, external ring branches, a separate isolate grid and all physical links', async () => {
    const { engineeringFixture } = await import('./fixtures/networkEngineeringTopology.mjs');
    const { topology, core, distribution, access, endpoints, ring, branches, spines, leaves, chain, isolated } = engineeringFixture();
    const prepared = { ...topology, nodes: topology.nodes.map(({ x, y, ...item }) => item) };
    const original = JSON.stringify(prepared);
    for (const orientation of ['vertical', 'horizontal']) {
        const result = await layoutPreparedTopology(prepared, { hierarchy, mesh }, { settings: { orientation } });
        assert.ok(result.applicable, JSON.stringify(result.warnings));
        assert.equal(Object.keys(result.positions).length, topology.nodes.length);
        assert.equal(result.metrics.after.overlaps, 0);
        assert.ok(core.every(id => result.roles[id].role === 'Core'));
        assert.ok(distribution.every(id => result.roles[id].role === 'Distribution'));
        assert.ok(access.every(id => result.roles[id].role === 'Access'));
        assert.equal(result.metrics.after.labelOverlaps, 0);
        assert.equal(result.metrics.after.deviceLabelOverlaps, 0);
        assert.deepEqual(result.groupBounds, {});
        const p = id => result.positions[id];
        const axis = orientation === 'vertical' ? 'y' : 'x';
        const other = axis === 'y' ? 'x' : 'y';
        const rows = [core, distribution, access, endpoints];
        for (const tier of rows) assert.ok(tier.every(id => Math.abs(p(id)[axis] - p(tier[0])[axis]) < 1e-6));
        for (let index = 1; index < rows.length; index++) assert.ok(p(rows[index][0])[axis] > p(rows[index - 1][0])[axis]);
        assert.ok(Math.abs((p(core[0])[other] + p(core[1])[other]) / 2 - p(distribution[1])[other]) < 1e-6);
        assert.ok(spines.every(id => p(id)[axis] === p(spines[0])[axis]));
        assert.ok(leaves.every(id => p(id)[axis] === p(leaves[0])[axis]));
        assert.ok(chain.every(id => Math.abs(p(id)[other] - p(chain[0])[other]) < 1e-6));
        const center = ring.reduce((acc, id) => ({ x: acc.x + p(id).x / ring.length, y: acc.y + p(id).y / ring.length }), { x: 0, y: 0 });
        const radius = id => Math.hypot(p(id).x - center.x, p(id).y - center.y);
        assert.ok(branches.every(id => radius(id) > Math.max(...ring.map(radius))));
        const grid = result.strategies.find(strategy => strategy.profile === 'grid');
        assert.equal(grid.nodes, isolated.length);
        assert.ok(result.metrics.engineering.after.alignment < 1e-6);
    }
    assert.equal(JSON.stringify(prepared), original);
});

test('large hub fanout keeps the hub centred in a balanced perimeter and avoids label overlaps', async () => {
    const nodes = Array.from({ length: 49 }, (_, i) => node(String(i), 0, 0,
        { label: { x: 0, y: 35, w: 96, h: 28 } }));
    const result = await run(graph(nodes, nodes.slice(1).map(item => ['0', item.id])));
    assert.ok(result.applicable);
    const points = nodes.slice(1).map(item => result.positions[item.id]);
    const hub = result.positions['0'];
    const width = Math.max(...points.map(point => point.x)) - Math.min(...points.map(point => point.x));
    const height = Math.max(...points.map(point => point.y)) - Math.min(...points.map(point => point.y));
    assert.ok(width / height > 0.65 && width / height < 1.55);
    assert.ok(Math.abs(hub.x - (Math.max(...points.map(point => point.x)) + Math.min(...points.map(point => point.x))) / 2) < 1e-6);
    assert.equal(result.metrics.after.labelOverlaps, 0);
});

test('compound engineering places a redundant backbone above actual-sized user group blocks', async () => {
    const ids = ['core-a', 'core-b', 'segment-a', 'segment-b', 'segment-c'];
    const blocks = ids.map((id, i) => ({ id, x: i * 10, y: 0, w: i < 2 ? 50 : 200 + i * 20,
        h: i < 2 ? 50 : 140, fixed: false, backbone: i < 2, group: [{ id, group: i >= 2 }] }));
    const adjacency = new Map(ids.map(id => [id, new Map()]));
    const routes = [];
    const add = (source, target) => {
        const edge = { source, target, physical: 1, speed: 1e10, from: { x: 0, y: 0 }, to: { x: 0, y: 0 } };
        routes.push(edge); adjacency.get(source).set(target, edge); adjacency.get(target).set(source, edge);
    };
    add(ids[0], ids[1]);
    for (const root of ids.slice(0, 2)) for (const region of ids.slice(2)) add(root, region);
    const rank = new Map(ids.map((id, i) => [id, { core: i < 2, priority: 5, confidence: 0.85 }]));
    const options = { engineering: true, strategy: 'backbone-first', orientation: 'vertical', groupGap: 70,
        gap: 30, levelGap: 75, grid: 0, intent: 'balanced' };
    const plan = await planBackbone(blocks, adjacency, routes, rank, options, { hierarchy, mesh });
    assert.equal(plan.diagnostics[0].placement, 'layered-segments');
    const placed = placeBackbone(blocks, plan.points, routes, rank, options, null, [], plan.diagnostics);
    const p = id => placed.points.get(id);
    assert.equal(p(ids[0]).y, p(ids[1]).y);
    assert.ok(ids.slice(2).every(id => p(id).y === p(ids[2]).y && p(id).y > p(ids[0]).y));
    assert.equal(placed.protected.size, ids.length);
});

test('mixed zero-state graph preserves both rings and an access fanout linked between them', async () => {
    const rings = [['r1a', 'r1b', 'r1c', 'r1d'], ['r2a', 'r2b', 'r2c', 'r2d']];
    const leaves = Array.from({ length: 8 }, (_, i) => 'terminal-' + i);
    const ids = [...rings.flat(), 'transit', 'access', ...leaves];
    const pairs = rings.flatMap(ring => ring.map((id, i) => [id, ring[(i + 1) % ring.length]]));
    pairs.push(['transit', 'r1a'], ['transit', 'r2a'], ['transit', 'access'],
        ...leaves.map(id => ['access', id]));
    const topology = graph(ids.map(id => {
        const { x, y, ...item } = node(id);
        return item;
    }), pairs);
    const result = await layoutPreparedTopology(topology, { hierarchy, mesh });
    assert.ok(result.applicable);
    assert.equal(result.strategies.filter(strategy => strategy.profile === 'ring' && strategy.nodes === 4).length, 2);
    assert.ok(result.strategies.some(strategy => strategy.profile === 'hub' && strategy.nodes === leaves.length + 1));
    assert.equal(result.metrics.after.overlaps, 0);
    assert.equal(Object.keys(result.positions).length, ids.length);
});

test('compound fallback can be calculated without engineering subplans', async () => {
    const topology = graph(['core', 'a', 'b', 'c', 'd'].map(id => node(id)),
        ['a', 'b', 'c', 'd'].map(id => ['core', id]));
    const specialized = await run(topology);
    const fallback = await run(topology, { settings: { engineering: false } });
    assert.ok(specialized.applicable && fallback.applicable);
    assert.equal(specialized.metrics.engineering.after.measuredDevices, 5);
    assert.equal(fallback.metrics.engineering.after.measuredDevices, 0);
    assert.ok(fallback.strategies.every(strategy => !strategy.engineering));
});

test('ULE full calculation is invariant to imported IDs, coordinates and automatic routes', async () => {
    const { layoutDevice } = await import('../../static/js/src/map/smartLayout/input.js');
    const { engineeringFixture } = await import('./fixtures/networkEngineeringTopology.mjs');
    const { topology } = engineeringFixture();
    const nodes = topology.nodes.map((node, i) => layoutDevice({ id: 'draft-' + i, name: node.name,
        hostname: node.name, primaryIp: 'test-' + String(i).padStart(4, '0'), type: node.type,
        width: node.w, height: node.h, icon: '/icon.png', visible: true }));
    const mapping = new Map(topology.nodes.map((node, i) => [node.id, nodes[i].id]));
    const edges = topology.edges.map((edge, i) => ({ ...edge, id: 'draft-link-' + i,
        source: mapping.get(edge.source), target: mapping.get(edge.target), sourceInterface: 'port-' + i, targetInterface: 'uplink', speed: 1e9 }));
    const settings = { routing: 'orthogonal', profile: 'auto', orientation: 'vertical' };
    const draft = await generateCandidates({ topology: { nodes, edges, groups: [] }, source: 'discovery',
        mode: 'full', settings, seed: 42, diagnostic: true }, true, { hierarchy, mesh });
    const chosen = draft.candidates[draft.preferred];
    assert.ok(chosen.applicable && chosen.variant !== 'original');
    const ids = new Map(nodes.map((node, i) => [node.id, String(1000 - i)]));
    const imported = nodes.map(node => ({ ...node, id: ids.get(node.id), ...chosen.positions[node.id], unplaced: false }));
    const importedEdges = edges.map((edge, i) => ({ ...edge, id: 'link_' + (500 - i), source: ids.get(edge.source), target: ids.get(edge.target),
        ...(chosen.routes?.[edge.id] && { manual: { mode: 'segments', origin: 'layout', points: [] } }) }));
    const editor = await generateCandidates({ topology: { nodes: imported.reverse(), edges: importedEdges.reverse(), groups: [] },
        source: 'map', mode: 'full', settings, seed: 42, diagnostic: true }, true, { hierarchy, mesh });
    const result = editor.candidates[editor.preferred];
    assert.equal(result.variant, chosen.variant);
    assert.ok(editor.candidates.some(candidate => candidate.variant === 'original'));
    for (const node of nodes) assert.deepEqual(result.positions[ids.get(node.id)], chosen.positions[node.id]);
    for (const [i, edge] of edges.entries()) assert.deepEqual(result.routes?.['link_' + (500 - i)], chosen.routes?.[edge.id]);
    const quality = result => Object.fromEntries(Object.entries(result.metrics.geometry.after).filter(([key]) => key !== 'displacement'));
    assert.deepEqual(quality(result), quality(chosen));
    assert.ok(!JSON.stringify(editor.report).includes('test-0000'));
});


test('full ULE keeps two large access fanouts compact and isolates independent components', async () => {
    const nodes = Array.from({ length: 125 }, (_, i) => node('n' + i, i % 25 * 85, Math.floor(i / 25) * 100));
    const pairs = [['n0', 'n1']];
    for (let i = 2; i < 28; i++) pairs.push([i < 22 ? 'n0' : 'n1', 'n' + i]);
    for (let i = 28; i < 38; i += 2) pairs.push(['n' + i, 'n' + (i + 1)]);
    const result = await generateCandidates({ topology: graph(nodes, pairs), mode: 'full', seed: 42 }, true, { hierarchy, mesh });
    const best = result.candidates[result.preferred];
    assert.ok(best.applicable && best.variant !== 'original');
    assert.equal(result.diagnostics.connectedComponents, 6);
    assert.equal(result.diagnostics.isolated, 87);
    assert.ok(best.strategies.some(item => item.profile === 'hub' && item.nodes === 21));
    assert.ok(best.strategies.some(item => item.profile === 'hub' && item.nodes === 7));
    assert.equal(best.metrics.after.overlaps, 0);
    assert.equal(best.metrics.after.componentGeometry.length, 6);
    assert.ok(best.metrics.after.aspect < 2.5);
});
