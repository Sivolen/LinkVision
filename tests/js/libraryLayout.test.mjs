import test from 'node:test';
import assert from 'node:assert/strict';
import ELK from 'elkjs/lib/elk.bundled.js';
import { generateCandidates } from '../../static/js/src/map/smartLayout/candidates.js';
import { libraryModes } from '../../static/js/src/map/smartLayout/libraryOptions.js';
const topology = () => ({ groups: [], nodes: Array.from({length:12},(_,i)=>({id:String(i), x:i*100,y:0,w:54,h:54,
    label:{x:0,y:60,w:100,h:30}})), edges:Array.from({length:12},(_,i)=>({id:'e'+i,source:String(i),target:String((i+1)%12)})) });
const elk = new ELK();
test('CiSE keeps explicit groups and splits the ungrouped network into temporary memberships', async () => {
    const graph = topology();
    graph.groups = [{ id: 'site', x: 0, y: 0, w: 600, h: 600 }];
    graph.nodes.slice(0, 3).forEach(n => n.parent = 'site');
    graph.nodes.push(...Array.from({ length: 54 }, (_, i) => ({ id: 'leaf' + i, w: 54, h: 54 })));
    for (let i = 0; i < 54; i++) graph.edges.push({ id: 'branch' + i, source: '4', target: 'leaf' + i });
    const snapshot = JSON.stringify(graph);
    const { candidates } = await generateCandidates({ topology: graph, mode: 'cise' }, false, {});
    const clusters = candidates[0].diagnostics.clusters;
    assert.ok(clusters.some(part => part.length === 3 && part.every(id => ['0', '1', '2'].includes(id))));
    assert.ok(clusters.some(part => part.includes('4')));
    assert.ok(clusters.every(part => part.length <= 48));
    assert.equal(new Set(clusters.flat()).size, clusters.flat().length);
    assert.equal(JSON.stringify(graph), snapshot);
});

test('optional library routing preserves the engine coordinates and hand-drawn links', async () => {
    const graph = topology();
    graph.edges[0].manual = { mode: 'segments', points: [{ weight: 0.5, distance: 25 }] };
    const run = settings => generateCandidates({ topology: graph, mode: 'fcose', seed: 42, settings }, false, {});
    const plain = (await run({})).candidates[0];
    const routed = (await run({ routing: 'orthogonal' })).candidates[0];
    assert.deepEqual(plain.positions, routed.positions);
    assert.equal(plain.routes, undefined);
    assert.equal(routed.routes[graph.edges[0].id], undefined);
    assert.ok(routed.warnings.some(warning => warning.code === 'manual-routes'));
    assert.equal(routed.diagnostics.routing.manual, 1);
    assert.ok(Object.keys(routed.routes).length);
    assert.equal(routed.metrics.geometry.after.physicalLinks, graph.edges.length);
    for (const edge of graph.edges) {
        const path = routed.routes[edge.id];
        if (!path) continue;
        assert.deepEqual(path[0], routed.positions[edge.source]);
        assert.deepEqual(path.at(-1), routed.positions[edge.target]);
    }
});
for (const mode of libraryModes) test(`${mode}: one engine, immutable physical graph, finite coordinates and explicit constraints`,async()=>{
    const graph=topology(); graph.edges.push({...graph.edges[0],id:'parallel'});
    const original=JSON.stringify(graph);
    const run = extra => generateCandidates({topology:graph,mode,seed:42,...extra},true,{stress:g=>elk.layout(g)});
    const output=await run({});
    assert.equal(output.candidates.length,1);
    const result=output.candidates[0];
    assert.equal(result.variant,mode); assert.ok(result.applicable);
    assert.equal(Object.keys(result.positions).length,12);
    assert.equal(result.metrics.after.physicalLinks,13);
    assert.ok(Object.values(result.positions).every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)));
    assert.equal(JSON.stringify(graph),original);
    const pinned=await run({constraints:{pinned:['0']}});
    if(mode==='fcose') { assert.ok(pinned.candidates[0].applicable); assert.equal(pinned.candidates[0].positions['0'],undefined); }
    else { assert.equal(pinned.candidates[0].applicable,false); assert.equal(pinned.candidates[0].warnings[0].code,'library-constraints'); }
    const bounded=await run({constraints:{bounds:{x1:0,y1:0,x2:300,y2:300}}});
    assert.equal(bounded.candidates[0].applicable,false);
    const scoped=await run({scope:{ids:['0','1']}});
    if(mode==='fcose') {
        assert.ok(scoped.candidates[0].applicable);
        assert.ok(Object.keys(scoped.candidates[0].positions).every(id=>id==='0'||id==='1'));
    } else assert.equal(scoped.candidates[0].applicable,false);
    const grouped=topology();
    grouped.groups=[{id:'outer',x:0,y:0,w:500,h:500},{id:'inner',parent:'outer',x:0,y:0,w:300,h:300}];
    grouped.nodes.forEach(n=>n.parent='inner');
    const snapshot=JSON.stringify(grouped);
    const compound=await generateCandidates({topology:grouped,mode},false,{stress:g=>elk.layout(g)});
    assert.equal(JSON.stringify(grouped),snapshot);
    assert.equal(compound.candidates[0].metrics.after.physicalLinks,12);
    assert.ok(compound.candidates[0].groupBounds.inner&&compound.candidates[0].groupBounds.outer);
    const partial=await generateCandidates({topology:grouped,mode,scope:{ids:['0']}},false,{});
    assert.equal(partial.candidates[0].applicable,false);
    assert.equal(partial.candidates[0].warnings[0].code,'library-constraints');
});

test('incremental never writes existing device coordinates',async()=>{
    const graph=topology(); graph.nodes.push({id:'new',w:54,h:54,unplaced:true});graph.edges.push({id:'new-edge',source:'0',target:'new'});
    const output=await generateCandidates({topology:graph,mode:'incremental'},false,{});
    const result=output.candidates[output.preferred];
    assert.ok(result.applicable);
    assert.deepEqual(Object.keys(result.positions),['new']);
});
