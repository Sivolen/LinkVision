import test from 'node:test';
import assert from 'node:assert/strict';
import ELK from 'elkjs/lib/elk.bundled.js';
import { generateCandidates } from '../../static/js/src/map/smartLayout/candidates.js';
import { libraryModes } from '../../static/js/src/map/smartLayout/libraryOptions.js';
const topology = () => ({ groups: [], nodes: Array.from({length:12},(_,i)=>({id:String(i), x:i*100,y:0,w:54,h:54,
    label:{x:0,y:60,w:100,h:30}})), edges:Array.from({length:12},(_,i)=>({id:'e'+i,source:String(i),target:String((i+1)%12)})) });
const elk = new ELK();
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
