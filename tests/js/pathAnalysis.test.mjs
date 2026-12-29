import assert from 'node:assert/strict';
import {analyze} from '../../static/js/src/map/pathAnalysis/engine.js';
import {physical, direction, device, overlap} from '../../static/js/src/map/pathAnalysis/snapshot.js';

const G=1e9;
function graph(pairs) {
    const ids=[...new Set(pairs.flatMap(pair=>[pair[0],pair[1]]))];
    return {nodes:ids.map(id=>({id})),edges:pairs.map(([source,target,speed=10,tx=2,rx=1],i)=>({
        id:String(i),source,target,speed:speed===null ? null : speed*G,
        a:{state:'up',tx:tx===null ? null : tx*G,rx:rx*G},b:{state:'up'}
    }))};
}
const solve=(g,options={})=>analyze({...g,options:{start:'a',end:'z',k:10,mode:'hops',...options}});
const ids=p=>p.steps.map(e=>e.id).join(',');
const routes=(g,o)=>solve(g,o).paths.map(ids);
const chain=graph(['ab','bc','cz'].map((p,i)=>[...p,[100,40,100][i],[20,10,70][i]]));
const [p]=solve(chain).paths;
assert.deepEqual([p.speed,p.free,p.load],[40*G,30*G,70]);
assert.deepEqual(p.bottlenecks,{speed:['1'],free:['1','2'],load:['2']});
assert.equal(solve(chain,{start:'z',end:'a'}).paths[0].free,39*G);
assert.deepEqual(routes(chain,{maxHops:2}),[]);
assert.deepEqual(routes(chain,{excludeNodes:['b']}),[]);
assert.deepEqual(routes(chain,{excludeEdges:['0']}),[]);
assert.deepEqual(routes(chain,{via:['c','b']}),[]);
assert.deepEqual(routes(chain,{via:['b','c']}),['0,1,2']);
assert.throws(()=>solve(chain,{end:'a'}));
assert.equal(solve(chain,{timeout:0}).incomplete,true);
assert.deepEqual(routes(graph(['ab','cz'])),[]);
const parallel=graph([['a','z',null],['a','z',40,39],['a','z',10,1]]);
assert.deepEqual(routes(parallel,{mode:'free'}),['2','1','0']);
assert.deepEqual(routes(parallel,{mode:'load',strict:true}),['2','1']);
assert.deepEqual(routes(parallel,{mode:'speed'}),['1','2','0']);
assert.equal(routes(parallel,{mode:'node'}).length,3);
assert.equal(routes(parallel,{mode:'edge'}).length,3);
assert.deepEqual(routes(parallel,{minimum:20*G,strict:true}),['1']);
assert.deepEqual(routes(parallel,{maximum:80,strict:true}),['2']);
assert.deepEqual(overlap(solve(parallel).paths[0],solve(parallel).paths.slice(1)),{nodes:[],edges:[]});
const cross=graph(['ab','bc','cz','bd','dz','ax','xc'].map(p=>[...p]));
for (const mode of ['node','edge']) {
    assert.deepEqual(routes(cross,{mode}).sort(),['0,3,4','5,6,2']);
    assert.equal(routes(cross,{mode,maxHops:3}).length,2);
}
assert.equal(routes(cross,{mode:'node',via:['b']}).length,1);
const ring=graph(['ab','bz','zc','ca','bc'].map(p=>[...p]));
assert.equal(routes(ring).length,4);
ring.edges.forEach((e,i)=>e.weight=[10,3,1,1,4][i]);
assert.equal(routes(ring,{mode:'cost'})[0],'3,2');
ring.nodes[1].problem=true;
assert.equal(routes(ring,{icmp:true}).length,1);
assert.equal(routes(ring).length,4);
const shared=graph(['ab','ab','bz','bz'].map(p=>[...p]));
assert.equal(routes(shared,{mode:'node'}).length,1);
assert.equal(routes(shared,{mode:'edge'}).length,2);
assert.equal(routes(shared,{mode:'edge',via:['b']}).length,2);
const line=graph(['ab','bc','bd','dz'].map(p=>[...p]));
assert.deepEqual(routes(line,{via:['c']}),[]);
assert.equal(device({data:()=>({isShape:true})}),null);
assert.equal(device({data:()=>({isGroup:true})}),null);
const link={id:()=> 'link_5', data:()=>({source:'a',target:'b',layout_speed_bps:100})};
for (const tx of [null,0,-1,NaN,Infinity,120]) {
    const edge=physical(link,()=>({sides:[{side:'source',tx_bps:tx,state:'up',observed_at:100}]}));
    const s=direction(edge,'a');
    assert.equal(s.free,tx===0 ? 100 : tx===120 ? 0 : null);
    assert.equal(s.into.state,'unknown');
}
for (const state of ['down','stale','disabled','unknown']) {
    const g=graph([['a','z']]);
    g.edges[0].a.state=state;
    g.edges[0].a.tx=null;
    assert.equal(routes(g,{down:true,stale:true}).length,['down','stale'].includes(state)?0:1);
    assert.equal(routes(g,{mode:'free',strict:true}).length,0);
    assert.equal(routes(g,{mode:'free'}).length,1);
}

// Independent exhaustive oracle for tiny cyclic multigraphs only.
let seed=713;
const rand=()=> (seed=seed*16807%2147483647)/2147483647;
for (let run=0;run<32;run++) {
    const pairs=['ab','ab','ac','bc','bd','cd','ce','dz','ez','bz'].filter(()=>rand()<.8);
    const g=graph(['ab','ez',...pairs].map(p=>[...p,10+Math.floor(rand()*10),Math.floor(rand()*10)]));
    const all=[];
    function visit(v,seen,path) {
        if (v==='z') { all.push(path); return; }
        for (const e of g.edges) if (e.source===v || e.target===v) {
            const next=direction(e,v);
            if (!seen.includes(next.to)) visit(next.to,[...seen,next.to],[...path,next]);
        }
    }
    visit('a',['a'],[]);
    for (const mode of ['hops','free','speed','load']) {
        const rank=steps=>mode==='hops' ? steps.length : mode==='load' ? Math.max(...steps.map(s=>s.load)) : -Math.min(...steps.map(s=>s[mode]));
        const expected=all.slice().sort((a,b)=>rank(a)-rank(b)||a.length-b.length).slice(0,10);
        const paths=solve(g,{mode}).paths;
        assert.deepEqual(paths.map(p=>[rank(p.steps),p.hops]),expected.map(s=>[rank(s),s.length]));
        assert.equal(new Set(paths.map(ids)).size,paths.length);
        assert.deepEqual(routes(g,{mode}),paths.map(ids));
        for (const p of paths) assert.equal(new Set(p.devices.map(n=>n.id)).size,p.hops+1);
    }
    for (const mode of ['edge','node']) {
        const paths=solve(g,{mode}).paths;
        const keys=p=>p.flatMap(e=>mode==='node' && e.to!=='z' ? [e.to,e.id] : [e.id]);
        const sets=[new Set()];
        for (const p of all) {
            const resources=keys(p);
            for (const used of sets.slice()) if (!resources.some(id=>used.has(id))) sets.push(new Set([...used,...resources,'path'+used.size]));
        }
        assert.equal(paths.length,Math.max(...sets.map(s=>[...s].filter(id=>id.startsWith('path')).length)));
        assert.equal(new Set(paths.flatMap(p=>keys(p.steps))).size,paths.reduce((n,p)=>n+keys(p.steps).length,0));
    }
}
console.log('Path analysis reference, constraints, residual flow and monitoring tests passed');


// Directed observations must not invent the opposite counter or double count it.
const measured=physical(link,()=>({sides:[
    {side:'source',state:'up',observed_at:100,speed_bps:100,tx_bps:80,rx_bps:8},
    {side:'target',state:'up',observed_at:99,speed_bps:40,tx_bps:5,rx_bps:81}
]}));
assert.equal(direction(measured,'a').traffic,81);
assert.equal(direction(measured,'b').traffic,8);
assert.equal(direction(measured,'a').speed,40);
assert.equal(direction(measured,'a').free,0);
assert.equal(direction(measured,'b').observed,99);
const noSamples=physical({...link,data:()=>({source:'a',target:'z'})});
assert.equal(direction(noSamples,'a').speed,null);
assert.equal(direction(noSamples,'a').traffic,null);
assert.equal(direction(noSamples,'a').failed,false);
const missingSpeed=graph([['a','z',null],['a','b',20],['b','z',20]]);
assert.deepEqual(routes(missingSpeed,{minimum:5*G}),['1,2','0']);
assert.deepEqual(routes(missingSpeed,{maximum:50,strict:true}),['1,2']);
const tiny=graph(['ab','bz','ac','cz','ac','cz'].map(s=>[...s]));
assert.deepEqual(routes(tiny,{excludeEdges:['1'],via:['c'],maxHops:2}).sort(),['2,3','2,5','4,3','4,5']);
const unknown=graph([['a','b',100],['b','z',null]]);
assert.equal(solve(unknown).paths[0].speed,null);
assert.deepEqual(solve(unknown).paths[0].bottlenecks.speed,['0']);
const serial=JSON.stringify(tiny);
for (const mode of ['hops','node','edge','speed','free','load']) {
    assert(solve(tiny,{mode}).paths.length>0);
    assert.equal(JSON.stringify(tiny),serial);
}
const leaf=graph(['ab','ab','ac','bd','cd','be','ce','dz','ez'].map(p=>[...p]));
assert.equal(routes(leaf,{mode:'node'}).length,2);
assert.equal(routes(leaf,{mode:'edge'}).length,2);
const interrupted=analyze({...leaf,options:{start:'a',end:'z',timeout:1}},()=>0);
assert(interrupted.paths.length>0);
assert.equal(interrupted.incomplete,false);
assert.equal(solve(leaf,{timeout:0,mode:'edge'}).incomplete,true);
