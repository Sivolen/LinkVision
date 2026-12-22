import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zeroStateTopology } from '../tests/js/fixtures/zeroStateTopology.mjs';
import { engineeringFixture } from '../tests/js/fixtures/networkEngineeringTopology.mjs';

if (!isMainThread) {
    try {
        const [{ generateCandidates }, engines, { default: ELK }] = await Promise.all([
            import(pathToFileURL(workerData.module)), import('../static/js/src/map/smartLayout/engines.js'),
            import('elkjs/lib/elk.bundled.js')]);
        const before = process.memoryUsage().heapUsed, start = performance.now();
        const result = await generateCandidates({ topology: workerData.topology, mode: 'full', settings: {}, seed: 42 }, true,
            { hierarchy: engines.createHierarchy(new ELK()), mesh: engines.mesh });
        const selected = result.candidates[result.preferred];
        parentPort.postMessage({ elapsedMs: performance.now() - start, heapBefore: before,
            heapAfter: process.memoryUsage().heapUsed, noApplicable: result.noApplicable,
            preferred: selected.variant, applicable: selected.applicable,
            metrics: selected.metrics.geometry?.after || selected.metrics.after,
            candidates: result.candidates.map(c => ({ variant: c.variant, applicable: c.applicable,
                elapsedMs: c.diagnostics.totalMs })) });
    } catch (error) { parentPort.postMessage({ error: error.stack }); }
} else {
    const [out, baseline, timeout = '60000', filter] = process.argv.slice(2);
    if (!out || !baseline) throw Error('OUT BASELINE_CANDIDATES_JS [CASE_TIMEOUT_MS] required');
    await mkdir(out, { recursive: true });
    const basic = count => ({ nodes: Array.from({ length: count }, (_, i) => ({ id: 'n' + i, w: 54, h: 54,
        label: { x: 0, y: 52, w: 110, h: 42 } })), edges: [], groups: [] });
    const cases = [['mixed-engineering', engineeringFixture().topology]];
    for (const count of [8, 16, 24, 48, 96]) {
        const t = basic(count + 1);
        for (let i = 1; i <= count; i++) t.edges.push({ source: 'n0', target: 'n' + i });
        cases.push(['star-' + count, t]);
    }
    for (const count of [50, 100, 400, 500, 600, 1000]) cases.push(['mixed-' + count, { ...zeroStateTopology(count), groups: [] }]);
    const dense = { ...zeroStateTopology(1000), groups: [] };
    for (let i = 0; i < 1000; i++) for (const span of [7, 13])
        dense.edges.push({ source: 'node-' + i, target: 'node-' + ((i + span) % 1000) });
    cases.push(['dense-1000', dense]);
    const records = [];
    for (const [name, raw] of cases.filter(([name]) => !filter || new RegExp(filter).test(name))) {
        const topology = { ...raw, edges: raw.edges.map((edge, i) => ({ ...edge, id: String(i) })) };
        const row = { name, nodes: topology.nodes.length, physicalLinks: topology.edges.length, seed: 42, versions: {} };
        for (const [version, module] of [['V4', resolve(baseline)], ['V5', resolve('static/js/src/map/smartLayout/candidates.js')]]) {
            console.log('START', name, version);
            row.versions[version] = await new Promise(resolve => {
                const worker = new Worker(new URL(import.meta.url), { workerData: { topology, module } });
                const timer = setTimeout(() => { worker.terminate(); resolve({ timeoutMs: Number(timeout) }); }, Number(timeout));
                const done = value => { clearTimeout(timer); worker.terminate(); resolve(value); };
                worker.once('message', done); worker.once('error', error => done({ error: error.stack }));
            });
            console.log('END', name, version, row.versions[version].elapsedMs ?? row.versions[version]);
        }
        records.push(row);
        await writeFile(join(out, 'metrics.json'), JSON.stringify(records, null, 2));
    }
}
