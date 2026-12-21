import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ELK from 'elkjs/lib/elk.bundled.js';
import { createHierarchy, mesh } from '../static/js/src/map/smartLayout/engines.js';
import { generateCandidates } from '../static/js/src/map/smartLayout/candidates.js';

const [fixture, output] = process.argv.slice(2);
if (!fixture || !output) throw Error('ANONYMIZED_FIXTURE OUTPUT required');
const topology = JSON.parse(await readFile(fixture, 'utf8'));
const engines = { hierarchy: createHierarchy(new ELK()), mesh };
const connected = new Set(topology.edges.flatMap(edge => [edge.source, edge.target]));
const selected = topology.nodes.filter(node => connected.has(node.id)).slice(0, 8).map(node => node.id);
const pin = selected[0], added = topology.nodes.at(-1).id;
await mkdir(output, { recursive: true });
const reports = [];
for (const mode of ['preserve', 'hybrid', 'full', 'incremental']) {
    const original = structuredClone(topology);
    if (mode === 'incremental') original.nodes = original.nodes.map(node => ({ ...node, unplaced: node.id === added }));
    const serialized = JSON.stringify(original);
    const scope = mode === 'hybrid' ? { ids: selected } : undefined;
    const constraints = { pinned: [pin] };
    const response = await generateCandidates({ topology: original, mode, scope, constraints, settings: {}, seed: 42 }, true, engines);
    const byId = new Map(original.nodes.map(node => [node.id, node]));
    for (const candidate of response.candidates.filter(candidate => candidate.applicable)) {
        for (const [id, at] of Object.entries(candidate.positions)) {
            assert.ok(byId.has(id));
            assert.ok(Number.isFinite(at.x) && Number.isFinite(at.y));
            if (id === pin || scope && !selected.includes(id) || mode === 'incremental' && id !== added)
                assert.ok(Math.hypot(at.x - byId.get(id).x, at.y - byId.get(id).y) < 1e-6,
                    `${mode}: candidate moved a fixed/outside-scope device`);
        }
    }
    assert.equal(JSON.stringify(original), serialized, 'Layout mutated the caller topology');
    const candidate = response.candidates[response.preferred];
    reports.push({ mode, pin, scope, preferred: candidate.variant, applicable: candidate.applicable,
        moved: candidate.metrics.moved, elapsedMs: response.elapsedMs,
        nonOriginalApplicable: response.candidates.filter(c => c.applicable && c.variant !== 'original').length });
    await writeFile(join(output, mode + '.json'), JSON.stringify({ request: { mode, scope, constraints, topology: original }, response }));
}
await writeFile(join(output, 'summary.json'), JSON.stringify(reports, null, 2));
console.log(JSON.stringify(reports));
