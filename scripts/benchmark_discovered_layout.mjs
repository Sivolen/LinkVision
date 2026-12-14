import { readFile,writeFile } from 'node:fs/promises';
import { layoutPreparedTopology } from '../static/js/src/map/smartLayout/calculate.js';
import {createHierarchy,mesh} from '../static/js/src/map/smartLayout/engines.js';
import ELK from 'elkjs/lib/elk.bundled.js';
const out=process.argv[2];if(!out)throw Error('Provide discovery benchmark directory');
const engines={hierarchy:createHierarchy(new ELK()),mesh};
const reports=[];
for(const count of [100,400,1000]){
 const topology=JSON.parse(await readFile(`${out}/graph-${count}.json`,'utf8'));
 const start=performance.now();
 const result=await layoutPreparedTopology(topology,engines);
 const row={count,edges:topology.edges.length,seconds:Math.round((performance.now()-start)/10)/100,applicable:result.applicable,overlaps:result.metrics.after.overlaps,positions:Object.keys(result.positions).length};
 reports.push(row);console.log(row);
 await writeFile(`${out}/layout-${count}.json`,JSON.stringify(result));
 if(!row.applicable||row.overlaps||row.positions!==count)process.exitCode=1;
}
await writeFile(`${out}/layout-benchmark.json`,JSON.stringify(reports,null,2));
