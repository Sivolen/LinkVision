import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ELK from 'elkjs/lib/elk.bundled.js';
import { createHierarchy, mesh } from '../static/js/src/map/smartLayout/engines.js';
import { generateCandidates } from '../static/js/src/map/smartLayout/candidates.js';
import { layoutDevice } from '../static/js/src/map/smartLayout/input.js';
import { zeroStateTopology } from '../tests/js/fixtures/zeroStateTopology.mjs';

const [out, baseline, reference] = process.argv.slice(2);
if (!out || !baseline || !reference) throw Error('OUT BASELINE_CANDIDATES_JS REFERENCE_JSON required');
const old = (await import(pathToFileURL(resolve(baseline)))).generateCandidates;
const engines = { hierarchy: createHierarchy(new ELK()), mesh };
await mkdir(out, { recursive: true });

const referenceData = JSON.parse(await readFile(reference, 'utf8')).topology;
const ungrouped = { nodes: referenceData.nodes.filter(node => !node.shape).map(node => ({ ...node, parent: null })),
    edges: referenceData.edges, groups: [] };
const synthetic = { nodes: Array.from({ length: 125 }, (_, i) => layoutDevice({
    id: 'n' + i, name: 'Device-' + i, primaryIp: 'example-' + String(i).padStart(3, '0'), width: 54, height: 54,
    icon: '/static/images/switch.png', x: i % 25 * 85, y: Math.floor(i / 25) * 100, visible: true,
})), groups: [], edges: [{ source: 'n0', target: 'n1' }] };
for (let i = 2; i < 28; i++) synthetic.edges.push({ source: i < 22 ? 'n0' : 'n1', target: 'n' + i });
for (let i = 28; i < 38; i += 2) synthetic.edges.push({ source: 'n' + i, target: 'n' + (i + 1) });
const cases = [['synthetic-125', synthetic], ['reference', referenceData], ['reference-ungrouped', ungrouped],
    ...[100, 400, 1000].map(size => ['prepared-' + size, { ...zeroStateTopology(size), groups: [] }])];
const dense = { ...zeroStateTopology(1000), groups: [] };
for (let i = 0; i < 1000; i++) for (const span of [7, 13]) dense.edges.push({ source: 'node-' + i, target: 'node-' + ((i + span) % 1000) });
cases.push(['dense-1000', dense]);
const metrics = [];
for (const [name, raw] of cases) {
    const topology = { ...raw, edges: raw.edges.map((edge, i) => ({ ...edge, id: String(edge.id ?? i) })) };
    const hasCoordinates = topology.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y));
    const request = { topology, mode: 'full', settings: {}, seed: 42, source: 'map' };
    const started = performance.now();
    const before = await old(request, true, engines);
    const beforeMs = Math.round(performance.now() - started);
    const afterStarted = performance.now();
    const after = await generateCandidates(request, true, engines);
    const afterMs = Math.round(performance.now() - afterStarted);
    const previous = before.candidates.find(candidate => candidate.variant !== 'original' && candidate.applicable);
    const engineering = after.candidates[after.preferred];
    const summarize = result => {
        if (!result) return null;
        const m = result.metrics.after;
        return { variant: result.variant, applicable: result.applicable, overlaps: m.overlaps, labelOverlaps: m.labelOverlaps,
            cross: m.crossings, through: m.edgeNode, length: m.length, area: m.area, aspect: m.aspect };
    };
    let discovery, equivalent;
    if (!topology.groups.length && hasCoordinates) {
        const prepared = { ...topology, nodes: topology.nodes.map(({ x, y, ...node }) => node) };
        const dr = await generateCandidates({ ...request, source: 'discovery', topology: prepared }, true, engines);
        discovery = dr.candidates[dr.preferred];
        equivalent = topology.nodes.every(node => {
            const a = discovery.positions[node.id], b = engineering.positions[node.id];
            return a && b && Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;
        });
    }
    const row = { name, devices: topology.nodes.length, edges: topology.edges.length, previousPreferred: before.candidates[before.preferred]?.variant,
        previous: summarize(previous), engineering: summarize(engineering), beforeMs, afterMs, equivalent };
    metrics.push(row); console.log(JSON.stringify(row));
    if (hasCoordinates) await writeFile(join(out, name + '.json'), JSON.stringify({ topology,
        results: { previous, engineering, ...(discovery && { discovery }) }, initial: true }));
}
await writeFile(join(out, 'metrics.json'), JSON.stringify(metrics, null, 2));
