import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import ELK from 'elkjs/lib/elk.bundled.js';
import { createHierarchy, mesh } from '../static/js/src/map/smartLayout/engines.js';
import { generateCandidates } from '../static/js/src/map/smartLayout/candidates.js';
import { normalize, components } from '../static/js/src/map/smartLayout/topology.js';
import { comparisonSegments, segmentGeometry } from '../static/js/src/map/smartLayout/segments.js';

const [output, baseline, ...fixtures] = process.argv.slice(2);
if (!output || !baseline || !fixtures.length) throw Error('Usage: node scripts/benchmark_layout_v5.mjs OUT V4_CANDIDATES_JS ANONYMIZED_FIXTURE...');
const previous = (await import(pathToFileURL(resolve(baseline)))).generateCandidates;
const engines = { hierarchy: createHierarchy(new ELK()), mesh };
await mkdir(output, { recursive: true });
const reports = [];
for (const file of fixtures) {
    const serialized = await readFile(file, 'utf8');
    const input = JSON.parse(serialized);
    const topology = input.topology || input;
    if (!Array.isArray(topology.nodes)) throw Error('Use an anonymized layout fixture, not a private map export');
    const graph = normalize(topology, { prepared: true });
    const parts = components([...graph.nodes.keys()], graph.adjacency);
    const regions = !graph.groups.size && [...graph.nodes.values()].every(item => !item.shape && item.visible !== false)
        ? comparisonSegments(graph, parts) : null;
    const request = { topology, mode: 'full', source: 'map', settings: {}, seed: 42, diagnostic: true };
    const versions = {};
    for (const [version, solve] of [['V4_BASELINE', previous], ['V5', generateCandidates]]) {
        const memoryBefore = process.memoryUsage();
        const result = await solve(request, true, engines);
        const memoryAfter = process.memoryUsage();
        await writeFile(join(output, basename(file) + '.' + version + '.comparison.json'), JSON.stringify({topology, initial:true, results:{selected:result.candidates[result.preferred], ...Object.fromEntries(result.candidates.map(c=>[c.variant,c]))}}));
        const candidates = result.candidates.map(candidate => {
            const metrics = candidate.metrics.geometry?.after || candidate.metrics.after;
            const positions = Object.fromEntries([...graph.nodes].map(([id, item]) => [id, candidate.positions[id] || item]));
            const segments = regions && segmentGeometry(graph, topology, regions, positions, candidate.routes, 28);
            return { variant: candidate.variant, applicable: candidate.applicable, metrics,
                quality: candidate.quality?.breakdown, comparedSegments: segments,
                packingSegments: candidate.quality?.packingSegments, internalGeometryDistortion: candidate.diagnostics.compactPacking?.internalGeometryDistortion,
                compactReference: candidate.diagnostics.compactPacking?.reference, elapsedMs: candidate.diagnostics.totalMs };
        });
        versions[version] = { preferred: result.candidates[result.preferred].variant, elapsedMs: result.elapsedMs,
            memoryBefore, memoryAfter, ranking: result.diagnostics.ranking,
            candidates, compactPacking: result.diagnostics.compactPacking };
    }
    reports.push({ fixture: basename(file), sha256: createHash('sha256').update(serialized).digest('hex'),
        seed: 42, mode: 'full', settings: {}, nodeVersion: process.version,
        devices: topology.nodes.filter(node => !node.shape).length,
        links: topology.edges.length, groups: topology.groups?.length || 0, versions });
    console.log(basename(file), versions.V4_BASELINE.preferred, '→', versions.V5.preferred);
}
await writeFile(join(output, 'quality-comparison.json'), JSON.stringify(reports, null, 2));
