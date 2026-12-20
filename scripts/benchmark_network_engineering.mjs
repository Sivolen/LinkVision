import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ELK from 'elkjs/lib/elk.bundled.js';
import { createHierarchy, mesh } from '../static/js/src/map/smartLayout/engines.js';
import { calculateLayout } from '../static/js/src/map/smartLayout/calculate.js';
import { engineeringFixture } from '../tests/js/fixtures/networkEngineeringTopology.mjs';
import { zeroStateTopology } from '../tests/js/fixtures/zeroStateTopology.mjs';

const [out, baseline, reference] = process.argv.slice(2);
if (!out || !baseline) throw Error('Usage: node scripts/benchmark_network_engineering.mjs OUT BASELINE_CALCULATE_JS [REFERENCE_JSON]');
const { calculateLayout: oldLayout } = await import(pathToFileURL(resolve(baseline)));
const engines = { hierarchy: createHierarchy(new ELK()), mesh };
await mkdir(out, { recursive: true });

function star(count) {
    const nodes = Array.from({ length: count + 1 }, (_, index) => ({
        id: String(index), name: index ? 'Access-' + index : 'Switch',
        x: index % 8 * 125, y: Math.floor(index / 8) * 95,
        w: 44, h: 40, iconW: 44, iconH: 40,
        label: { x: 0, y: 40, w: 96, h: 32 }, visible: true,
    }));
    return { nodes, groups: [], edges: nodes.slice(1).map(item => ({ source: '0', target: item.id })) };
}

const cases = [
    ['mixed-network', engineeringFixture().topology],
    ['star-48', star(48)],
    ...[50, 100, 400, 1000].map(size => ['prepared-' + size, { ...zeroStateTopology(size), groups: [] }]),
];
const dense = { ...zeroStateTopology(1000), groups: [] };
for (let i = 0; i < dense.nodes.length; i++) {
    for (const span of [7, 13]) dense.edges.push({ source: 'node-' + i, target: 'node-' + (i + span) % dense.nodes.length });
}
cases.push(['dense-1000', dense]);
if (reference) {
    const data = JSON.parse(await readFile(reference, 'utf8'));
    const topology = data.topology || data;
    cases.push(['reference', topology]);
    const devices = topology.nodes.filter(node => !node.shape).map(node => ({ ...node, parent: null }));
    const ids = new Set(devices.map(node => node.id));
    const edges = topology.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target));
    cases.push(['reference-ungrouped', { nodes: devices, groups: [], edges }]);
}
const results = [];
for (const [name, topology] of cases) {
    const initial = topology.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y));
    const variants = {};
    for (const [label, solve] of [['previous', oldLayout], ['engineering', calculateLayout]]) {
        const times = [];
        let result;
        for (let i = 0; i < 3; i++) {
            const start = performance.now();
            result = await solve({ topology, mode: 'full', settings: { zeroState: !topology.groups.length }, seed: 42 }, engines);
            times.push(performance.now() - start);
        }
        variants[label] = { ...result, elapsedMs: Math.round(times.sort((a, b) => a - b)[1]) };
    }
    const metrics = result => {
        const { overlaps, labelOverlaps, deviceLabelOverlaps, crossings, crossingRate, edgeNode, edgeLabel, edgeForeignGroup,
            length, area, aspect, groupOverlaps } = result.metrics.after;
        return { overlaps, labelOverlaps, deviceLabelOverlaps, crossings, crossingRate, edgeNode, edgeLabel, edgeForeignGroup,
            length: Math.round(length), area: Math.round(area), aspect, groupOverlaps, applicable: result.applicable, elapsedMs: result.elapsedMs };
    };
    const row = { name, nodes: topology.nodes.length, groups: topology.groups.length, edges: topology.edges.length,
        original: initial ? metrics({ metrics: { after: variants.previous.metrics.before }, applicable: true, elapsedMs: 0 }) : null,
        previous: metrics(variants.previous), engineering: metrics(variants.engineering),
        engineeringGeometry: variants.engineering.metrics.engineering };
    console.log(JSON.stringify(row));
    results.push(row);
    if (initial) await writeFile(join(out, name + '.json'), JSON.stringify({ topology, results: variants, initial }));
}
await writeFile(join(out, 'metrics.json'), JSON.stringify(results, null, 2));
