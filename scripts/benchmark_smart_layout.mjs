import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import cytoscape from 'cytoscape';
import { calculateLayout, layoutPreparedTopology } from '../static/js/src/map/smartLayout/calculate.js';
import { generateCandidates } from '../static/js/src/map/smartLayout/candidates.js';
import ELK from "elkjs/lib/elk.bundled.js";
import { createHierarchy, mesh } from '../static/js/src/map/smartLayout/engines.js';
import { score } from '../static/js/src/map/smartLayout/packing.js';
import { normalize } from '../static/js/src/map/smartLayout/topology.js';
import { zeroStateTopology } from '../tests/js/fixtures/zeroStateTopology.mjs';

const hierarchy = createHierarchy(new ELK());
const args = process.argv.slice(2);
const [out, fixture, baseline] = args.filter(arg => !arg.startsWith('--'));
if (!out) throw new Error('Provide a results directory and optionally an anonymized topology JSON.');
await mkdir(out, { recursive: true });

if (args.includes('--zero-state')) {
    const results = [];
    for (const count of [100, 400, 1000]) {
        const topology = zeroStateTopology(count), times = [];
        let result;
        for (let i = 0; i < 3; i++) {
            result = await layoutPreparedTopology(topology, { hierarchy, mesh });
            times.push(Math.round(result.diagnostics.totalMs));
        }
        const { applicable, metrics, diagnostics } = result;
        const row = { count, edges: topology.edges.length, times, applicable, metrics,
            virtualTopology: diagnostics.virtualTopology, fallbacks: diagnostics.fallbacks };
        results.push(row);
        console.log(count, { times, applicable, overlaps: metrics.after.overlaps,
            clusters: diagnostics.virtualTopology.clusters.length, components: diagnostics.virtualTopology.components.length });
        if (!applicable || metrics.after.overlaps) process.exitCode = 1;
    }
    await writeFile(join(out, 'zero-state-results.json'), JSON.stringify(results));
    process.exit(process.exitCode || 0);
}

function mixed(count) {
    const nodes = [], groups = [], edges = [];
    for (let i = 0; i < count; i++) {
        const zone = Math.floor(i / 48), j = i % 48;
        const cx = zone % 7 * 1100, cy = Math.floor(zone / 7) * 950;
        if (j === 0) groups.push({ id: `g${zone}`, group: true, x: cx, y: cy, w: 940, h: 800, color: '#427cab' });
        if (j === 12) groups.push({ id: `sub${zone}`, group: true, parent: `g${zone}`, x: cx - 92, y: cy - 15, w: 540, h: 350 });
        nodes.push({ id: String(i + 1), name: `Device ${i + 1}`, parent: j >= 12 && j < 30 ? `sub${zone}` : `g${zone}`,
            x: cx + (j % 8 - 3.5) * 75, y: cy + (Math.floor(j / 8) - 2.5) * 75,
            w: 42 + (i % 5) * 9, h: 46 + i % 4 * 3, fixed: j === 0 && zone % 4 === 1 });
        if (j > 0) {
            const root = zone * 48 + 1;
            const predecessors = zone % 3 === 0 ? [root, root + 1, i] : zone % 3 === 1 ? [i, Math.max(root, i - 2)] : [root, i, Math.max(root, i - 5)];
            for (const source of new Set(predecessors.filter(source => source < i + 1))) {
                edges.push({ id: edges.length, source: String(source), target: String(i + 1) });
            }
        } else if (i > 0) {
            edges.push({ id: edges.length, source: String(i - 47), target: String(i + 1), speed: 1e11 });
        }
    }
    return { nodes, groups, edges };
}

function legacy(topology, profile) {
    const graph = normalize(topology);
    const started = performance.now(), memoryBefore = process.memoryUsage().heapUsed;
    const ids = new Set(topology.nodes.map(node => node.id));
    const cy = cytoscape({ headless: true, styleEnabled: true, elements: [
        ...[...topology.groups, ...topology.nodes].map(item => ({ data: { id: item.id, parent: item.parent ?? undefined,
            w: item.w, h: item.h }, position: { x: item.x, y: item.y } })),
        ...topology.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target))
            .map((edge, index) => ({ data: { id: `leg:${index}`, source: edge.source, target: edge.target } })),
    ], layout: { name: 'preset', fit: false }, style: [{ selector: 'node', style: { width: 'data(w)', height: 'data(h)' } }] });
    try {
        cy.layout({ name: profile, animate: false, fit: false, randomize: false, numIter: 650 }).run();
        const positions = new Map(cy.nodes().filter(item => ids.has(item.id())).map(item => [item.id(), { ...item.position() }]));
        return { metrics: score(graph, positions), positions: Object.fromEntries(positions),
            elapsedMs: performance.now() - started, heapDelta: process.memoryUsage().heapUsed - memoryBefore };
    } finally { cy.destroy(); }
}

if (args.includes('--render-matrix')) {
    const engines = { hierarchy, mesh };
    const fixtures = new Map();
    function makeGraph(name, ids, links, roles = {}) {
        const nodes = ids.map((id, i) => ({
            id, x: (i % 9) * 112, y: Math.floor(i / 9) * 112, role: roles[id],
            visible: true, w: 42, h: 38, iconW: 42, iconH: 38, name: id, labelW: 72,
        }));
        const edges = links.map(([source, target], id) => ({ id, source, target, enabled: true }));
        fixtures.set(name, { topology: { nodes, groups: [], edges } });
    }
    const leaves = Array.from({ length: 48 }, (_, index) => 'Access-' + (index + 1));
    makeGraph('star-48', ['Switch', ...leaves], leaves.map(id => ['Switch', id]));
    makeGraph('leaf-spine', ['Spine-A', 'Spine-B', ...leaves.slice(0, 8)],
        leaves.slice(0, 8).flatMap(id => [['Spine-A', id], ['Spine-B', id]]),
        { 'Spine-A': 'Spine', 'Spine-B': 'Spine' });
    makeGraph('redundant-core', ['Core-A', 'Core-B', ...leaves.slice(0, 6)],
        [['Core-A', 'Core-B'], ...leaves.slice(0, 6).flatMap(id => [['Core-A', id], ['Core-B', id]])],
        { 'Core-A': 'Core', 'Core-B': 'Core' });
    const ring = Array.from({ length: 10 }, (_, index) => 'Ring-' + (index + 1));
    makeGraph('ring', ring, ring.map((id, i) => [id, ring[(i + 1) % ring.length]]));
    fixtures.set('mixed-nested', { topology: mixed(144) });
    fixtures.set('mixed-1000', { topology: mixed(1000) });
    fixtures.set('zero-state', { topology: zeroStateTopology(100) });
    makeGraph('incremental', ['Core-A', 'Core-B', 'Pending-A', 'Pending-B'],
        [['Core-A', 'Core-B'], ['Core-A', 'Pending-A'], ['Pending-A', 'Pending-B'], ['Pending-B', 'Core-B']]);
    const addition = fixtures.get('incremental');
    addition.topology.nodes.slice(2).forEach(item => { item.unplaced = true; });
    addition.mode = 'incremental';
    const selection = mixed(100);
    fixtures.set('selection', { topology: selection, scope: { ids: ['sub0', 'g1'] } });
    for (const [name, { topology, mode = 'full', scope }] of fixtures) {
        const initial = topology.nodes.every(item => Number.isFinite(item.x) && Number.isFinite(item.y));
        const layout = await generateCandidates({ topology, mode, scope, seed: 7830, settings: { audit: true } }, true, engines);
        const results = Object.fromEntries(layout.candidates.filter(item => item.variant !== 'original')
            .map(item => [item.variant, item]));
        const final = layout.candidates[layout.preferred];
        results.recommended = final;
        const finalPositions = final.positions || {};
        // A prepared graph has no meaningful original geometry. Seed only
        // the rendering copy, after the solver ran, for native Cytoscape.
        if (!initial) for (const [index, item] of topology.nodes.entries()) {
            const point = finalPositions[item.id] || { x: index * 64, y: 0 };
            Object.assign(item, point);
        }
        await writeFile(join(out, name + '.json'), JSON.stringify({ topology, results, initial }));
        console.log(name, final.variant, final.applicable, Math.round(layout.elapsedMs));
    }
    process.exit(0);
}

const sizes = args.includes('--reference-only') ? [] : [100, 400, 1000, 2000].map(count => [`mixed-${count}`, mixed(count)]);
const reference = fixture ? JSON.parse(await readFile(fixture, 'utf8')) : null;
if (reference) sizes.push(['reference', reference]);
if (!sizes.length) throw new Error('Provide a topology JSON for --reference-only.');
const old = baseline ? JSON.parse(await readFile(baseline, 'utf8')).find(row => row.name === 'reference') : null;
const output = [];
let evaluations;
for (const [name, topology] of sizes) {
    const samples = {};
    for (const mode of ['preserve', 'hybrid', 'full', 'incremental']) {
        const times = [];
        for (let i = 0; i < 3; i++) {
            const memoryBefore = process.memoryUsage().heapUsed;
            const result = await calculateLayout({ topology, mode,
                ...(mode === 'incremental' ? { scope: { ids: topology.nodes.slice(-8).filter(node => !node.shape).map(node => node.id) } } : {})
            }, { hierarchy, mesh });
            times.push(result.diagnostics.totalMs);
            samples[mode] = { ...result, heapDelta: process.memoryUsage().heapUsed - memoryBefore };
        }
        samples[mode].times = times;
    }
    for (const profile of topology.nodes.length <= 450 ? ['grid', 'circle', 'cose'] : ['grid', 'circle']) {
        samples[profile] = legacy(topology, profile);
    }
    if (name === 'reference' && old) {
        const graph = normalize(topology);
        for (const mode of ['preserve', 'hybrid', 'full']) {
            const result = old.samples[mode];
            const after = score(graph, new Map(Object.entries(result.positions)), new Map(Object.entries(result.groupBounds)));
            samples[`previous-${mode}`] = { ...result, metrics: { ...result.metrics, before: samples[mode].metrics.before, after } };
        }
    }
    if (name === 'reference' && args.includes('--audit')) {
        const request = { topology, mode: 'full', settings: { audit: true } };
        const engines = { hierarchy, mesh };
        evaluations = {};
        for (const mode of ['hybrid', 'full']) {
            evaluations[mode] = await generateCandidates({ ...request, mode }, true, engines);
        }
        await writeFile(join(out, 'candidate-audit.json'), JSON.stringify(evaluations));
    }
    output.push({ name, nodes: topology.nodes.length, groups: topology.groups.length, edges: topology.edges.length, samples });
    console.log(name, topology.nodes.length, topology.edges.length, Object.fromEntries(['preserve', 'hybrid', 'full'].map(mode =>
        [mode, { times: samples[mode].times.map(Math.round), moved: samples[mode].metrics.moved, applicable: samples[mode].applicable }])));
}
await writeFile(join(out, 'layout-results.json'), JSON.stringify(output));
if (reference) {
    const ringNodes = Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: `Switch ${i + 1}`, visible: true,
        x: i * 18, y: 120, w: 70, h: 76, iconW: 40, iconH: 36, labelW: 68, color: '#427cab' }));
    const ringEdges = ringNodes.map((item, index) => ({ id: index, source: item.id, target: String((index + 1) % ringNodes.length), enabled: true }));
    const topology = { nodes: ringNodes, groups: [], edges: ringEdges };
    const result = await calculateLayout({ topology, mode: 'full', settings: { profile: 'ring' } }, { hierarchy, mesh });
    const { grid, cose, preserve, hybrid, full, 'previous-full': previous, 'previous-hybrid': previousHybrid } = output.at(-1).samples;
    if (evaluations) {
        const byStrategy = Object.fromEntries(evaluations.full.candidates.filter(item => item.variant !== 'original')
            .map(item => [item.diagnostics.strategy, item]));
        const bestFull = evaluations.full.candidates.find(item => item.variant === 'full') || full;
        const backbone = evaluations.full.candidates.find(item => item.variant === 'backbone')
            || evaluations.hybrid.candidates.find(item => item.variant === 'backbone')
            || byStrategy['backbone-first'];
        const orthogonal = await calculateLayout({ topology: reference, mode: 'full', settings: {
            strategy: bestFull.diagnostics.strategy, routing: 'orthogonal',
        } }, { hierarchy, mesh });
        const horizontal = await calculateLayout({ topology: reference, mode: 'full', settings: {
            strategy: bestFull.diagnostics.strategy, orientation: 'horizontal', audit: true,
        } }, { hierarchy, mesh });
        const root = backbone?.diagnostics.global.find(item => item.scope === null);
        const trunk = new Set(root?.skeleton.flatMap(part => part.skeleton));
        const candidate = evaluations.hybrid.candidates[evaluations.hybrid.preferred];
        const lookup = (item, stage) => item?.diagnostics.stages?.[stage];
        const results = {
            original: null, preserve, 'previous-hybrid': previousHybrid, 'previous-full': previous,
            hybrid: evaluations.hybrid.candidates.find(item => item.variant === 'hybrid'),
            full: bestFull, horizontal, backbone, orthogonal, layered: byStrategy['compound-layered'],
            multiCenter: byStrategy['multi-center'] === bestFull ? undefined : byStrategy['multi-center'],
            recommended: candidate, 'pre-orientation': lookup(bestFull, 'beforeOrientation'),
            'post-orientation': lookup(bestFull, 'afterOrientation'),
        };
        const scene = root && {
            nodes: root.compounds.map(block => ({
                id: block.id, ...root.initial[block.id], iconW: block.w, iconH: block.h, w: block.w, h: block.h,
                name: `${block.id} · ${block.members.length}`, labelW: 88,
                color: trunk.has(block.id) ? '#1f4e70' : '#9eb6c4', visible: true,
            })),
            groups: [],
            edges: root.routes.map(edge => ({ source: edge.source, target: edge.target, enabled: true,
                color: trunk.has(edge.source) && trunk.has(edge.target) ? '#1f4e70' : '#8fa4af' })),
        };
        await writeFile(join(out, 'comparison-data.json'), JSON.stringify({
            topology: reference, renderOnly: true, results: Object.fromEntries(Object.entries(results).filter(([, value]) => value !== undefined)),
            example: scene && { name: 'skeleton', topology: scene, result: { positions: {}, groupBounds: {} } },
        }));
    }
    await writeFile(join(out, 'preview-data.json'), JSON.stringify({
        topology: reference, results: { original: null, grid, cose, preserve, hybrid, full, ...(previous && { previous }) }, example: { topology, result },
    }));
    const incNodes = [
        ['west', 80, 160, false], ['east', 590, 160, false], ['access', 350, 60, false],
        ['pending-a', 350, 300, true], ['pending-b', 365, 320, true], ['pending-c', 380, 340, true],
    ].map(([id, x, y, unplaced]) => ({
        id, x, y, unplaced, name: id, visible: true, w: 42, h: 38, iconW: 42, iconH: 38, labelW: 76,
        color: unplaced ? '#ba6e31' : '#427cab',
    }));
    const incEdges = [['west', 'access'], ['east', 'access'], ['west', 'pending-a'], ['east', 'pending-c'],
        ['pending-a', 'pending-b'], ['pending-b', 'pending-c']]
        .map(([source, target], id) => ({ id, source, target, enabled: true }));
    const incrementalTopology = { nodes: incNodes, groups: [], edges: incEdges };
    const incremental = await calculateLayout({ topology: incrementalTopology, mode: 'incremental' }, { hierarchy, mesh });
    await writeFile(join(out, 'incremental-preview.json'), JSON.stringify({
        topology: incrementalTopology, renderOnly: true, results: { original: null, incremental },
    }));
}
