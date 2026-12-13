import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateLayout } from '../../static/js/src/map/smartLayout/calculate.js';
import { components, networkRoles, normalize, structuralStats } from '../../static/js/src/map/smartLayout/topology.js';
import { detectProfile } from '../../static/js/src/map/smartLayout/strategies.js';
import ELK from "elkjs/lib/elk.bundled.js";
import { createHierarchy, mesh } from '../../static/js/src/map/smartLayout/engines.js';
import { score } from '../../static/js/src/map/smartLayout/packing.js';
import { generateCandidates } from '../../static/js/src/map/smartLayout/candidates.js';
import { orientGroups } from '../../static/js/src/map/smartLayout/backbone.js';

const hierarchy = createHierarchy(new ELK());
const node = (id, x = 0, y = 0, props = {}) => ({ id, x, y, w: 40, h: 36, ...props });
const graph = (nodes, pairs, groups = []) => ({ nodes, groups, edges: pairs.map(([source, target], id) => ({ id, source, target })) });
const run = (topology, request = {}) => calculateLayout({ topology, mode: 'full', ...request }, { hierarchy, mesh });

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
