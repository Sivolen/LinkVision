import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import ELK from 'elkjs/lib/elk.bundled.js';
import { createHierarchy, mesh } from '../static/js/src/map/smartLayout/engines.js';
import { layoutDevice } from '../static/js/src/map/smartLayout/input.js';
import { generateCandidates } from '../static/js/src/map/smartLayout/candidates.js';
import { normalize, components } from '../static/js/src/map/smartLayout/topology.js';

const [output, fixture, ...options] = process.argv.slice(2);
const privateExport = options.find(value => !value.startsWith('--'));
if (!output || !fixture) throw Error('Usage: node scripts/benchmark_real_layout.mjs OUTPUT FIXTURE [PRIVATE_EXPORT] [--orthogonal]');
await mkdir(output, { recursive: true });

// Anonymize before writing any files. Preserve model-scale label geometry,
// semantic ordering, physical multiplicity and known role tokens only.
if (privateExport) {
    const map = JSON.parse(await readFile(privateExport, 'utf8'));
    const ordered = map.devices.slice().sort((a, b) => String(a.primary_ip || '').localeCompare(String(b.primary_ip || ''), 'en')
        || String(a.name).localeCompare(String(b.name), 'en'));
    const ids = new Map(ordered.map((device, i) => [device.id, `device-${String(i + 1).padStart(3, '0')}`]));
    const nodes = ordered.map((device, i) => {
        const id = ids.get(device.id);
        const roleHints = String(device.name).match(/\b(core|spine|leaf|border|gateway|router|distribution|dist|aggregation|access|management|mgmt|oob)\b/gi) || [];
        const measured = layoutDevice({ id, name: device.name, primaryIp: device.primary_ip, width: device.width,
            height: device.height, fontSize: device.font_size, icon: 'switch', x: device.pos_x, y: device.pos_y, visible: true });
        const name = `D${String(i + 1).padStart(3, '0')}`.padEnd(Math.max(4, String(device.name).length), 'x');
        const ips = Array.from({ length: device.ips?.length || 0 }, (_, index) => `198.18.${i + 1}.${index + 1}`);
        return { ...measured, name, primaryIp: `example-${String(i + 1).padStart(3, '0')}`, hostname: roleHints.join(' '),
            type: 'Switch', icon: '/static/images/switch.png', ips, parent: null };
    });
    const edges = map.links.map((edge, i) => ({ id: `link-${String(i + 1).padStart(3, '0')}`,
        source: ids.get(edge.source_device_id), target: ids.get(edge.target_device_id), enabled: edge.enabled !== false,
        visible: true, style: edge.line_style, width: edge.line_width,
        sourceInterface: `port-${i + 1}`, targetInterface: `port-${i + 1}`, manual: edge.manual_route || null }));
    await writeFile(fixture, JSON.stringify({ nodes, edges, groups: [] }, null, 2));
}

const topology = JSON.parse(await readFile(fixture, 'utf8'));
const graph = normalize(topology);
const sizes = components([...graph.nodes.keys()], graph.adjacency).map(part => part.length).sort((a, b) => b - a);
const engines = { hierarchy: createHierarchy(new ELK()), mesh };
const request = { topology, mode: 'full', settings: options.includes('--orthogonal') ? { routing: 'orthogonal' } : {},
    seed: 42, source: 'map', diagnostic: true };
const result = await generateCandidates(request, true, engines);
const selected = result.candidates[result.preferred];
const prepared = { ...topology, nodes: topology.nodes.map(({ x, y, ...node }) => node) };
const discovery = await generateCandidates({ ...request, topology: prepared, source: 'discovery' }, true, engines);
const proposed = discovery.candidates[discovery.preferred];
const equivalent = topology.nodes.every(node => {
    const a = selected.positions[node.id], b = proposed.positions[node.id];
    return a && b && Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;
}) && JSON.stringify(selected.routes || {}) === JSON.stringify(proposed.routes || {});
const summarize = candidate => {
    const m = candidate.metrics.geometry?.after || candidate.metrics.after;
    return { variant: candidate.variant, applicable: candidate.applicable, gain: candidate.gain,
        overlaps: m.overlaps, labelOverlaps: m.labelOverlaps, through: m.edgeNode, throughLabels: m.edgeLabel,
        crossings: m.crossings, length: Math.round(m.length), physicalLinks: m.physicalLinks, physicalLength: m.physicalLength,
        p95Length: m.p95Length, area: Math.round(m.area), aspect: m.aspect,
        main: m.componentGeometry?.slice().sort((a, b) => b.devices - a.devices)[0] };
};
const summary = { devices: graph.nodes.size, physicalEdges: topology.edges.length, pairs: graph.pairs.length,
    components: sizes.filter(size => size > 1), isolated: sizes.filter(size => size === 1).length,
    elapsedMs: result.elapsedMs, equivalent, selected: selected.variant, candidates: result.candidates.map(summarize) };
console.log(JSON.stringify(summary, null, 2));
await writeFile(join(output, 'metrics.json'), JSON.stringify(summary, null, 2));
await writeFile(join(output, 'diagnostics.json'), JSON.stringify(result.report, null, 2));
await writeFile(join(output, 'comparison.json'), JSON.stringify({ topology, initial: true,
    results: { selected, ...Object.fromEntries(result.candidates.filter(c => c.variant !== 'original').map(c => [c.variant, c])), discovery: proposed } }));
