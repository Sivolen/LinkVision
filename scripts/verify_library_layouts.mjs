import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { zeroStateTopology } from '../tests/js/fixtures/zeroStateTopology.mjs';
import { libraryModes } from '../static/js/src/map/smartLayout/libraryOptions.js';
import { layoutDevice } from '../static/js/src/map/smartLayout/input.js';

if (!isMainThread) {
    try {
        const { generateCandidates } = await import('../static/js/src/map/smartLayout/candidates.js');
        const { default: ELK } = await import('elkjs/lib/elk.bundled.js');
        const elk = new ELK();
        const before = JSON.stringify(workerData.topology), start = performance.now();
        const output = await generateCandidates({ topology: workerData.topology, mode: workerData.mode, seed: 42 }, false,
            { stress: graph => elk.layout(graph) });
        const result = output.candidates[0];
        if (JSON.stringify(workerData.topology) !== before) throw Error('Topology mutated');
        parentPort.postMessage({ elapsedMs: performance.now() - start, result,
            devices: workerData.topology.nodes.filter(n => !n.shape).length, physicalLinks: workerData.topology.edges.length,
            unchangedTopology: true });
    } catch (error) { parentPort.postMessage({ error: error.stack }); }
} else {
    const out = process.argv[2] || 'artifacts/library-layout';
    await mkdir(out, { recursive: true });
    const load = async file => { const data = JSON.parse(await readFile(file)); return data.topology || data; };
    const cases = [
        ['132', await load('tests/js/fixtures/realTopology132.json')],
        ['146', await load('tests/js/fixtures/realTopology146.json')],
        ['393-groups', await load('artifacts/v5/pso-full.json')],
        ['393', await load('artifacts/v4/pso393-ungrouped.json')],
        ...[500, 600, 1000].map(n => [String(n), { ...zeroStateTopology(n), groups: [] }]),
    ];
    const dense = { ...zeroStateTopology(1000), groups: [] };
    for (let i = 0; i < 1000; i++) for (const span of [7,13]) dense.edges.push({ source: 'node-'+i, target: 'node-'+((i+span)%1000) });
    cases.push(['1000-dense', dense]);
    const filter = process.argv[3];
    const records = filter ? JSON.parse(await readFile(`${out}/metrics.json`)).filter(r => !new RegExp(filter).test(r.name)) : [];
    for (const [name, raw] of cases.filter(([name])=>!filter||new RegExp(filter).test(name))) {
        const topology = { ...raw, nodes: raw.nodes.map(n=>n.shape||n.label?n:layoutDevice({...n,
            name:n.name||'Device '+n.id, primaryIp:n.primaryIp||'192.0.2.1',icon:'/static/uploads/icons/network-lab.svg',
            width:n.iconW||n.w,height:n.iconH||n.h},true)),
            edges: raw.edges.map((e,i) => ({ ...e, id: String(e.id ?? i) })) };
        await writeFile(`${out}/${name}.topology.json`, JSON.stringify(topology));
        for (const mode of libraryModes) {
            const value = await new Promise(resolve => {
                const worker = new Worker(new URL(import.meta.url), { workerData: { topology, mode } });
                const timer = setTimeout(() => { worker.terminate(); resolve({ timeoutMs: 60000 }); },60000);
                const done = data => { clearTimeout(timer); worker.terminate(); resolve(data); };
                worker.once('message',done); worker.once('error',e => done({ error:e.stack }));
            });
            await writeFile(`${out}/${name}.${mode}.json`, JSON.stringify(value));
            records.push({ name, mode, ...value, result: undefined,
                applicable: value.result?.applicable, warnings: value.result?.warnings, metrics:value.result?.metrics.after });
            await writeFile(`${out}/metrics.json`, JSON.stringify(records,null,2));
            console.log(name,mode, Math.round(value.elapsedMs || 0), value.result?.applicable, value.error || value.timeoutMs || '');
        }
    }
}
