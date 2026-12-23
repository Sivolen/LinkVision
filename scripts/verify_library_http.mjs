import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { libraryModes } from '../static/js/src/map/smartLayout/libraryOptions.js';
const jobs=[...['146','393'].flatMap(name=>libraryModes.map(mode=>({name,mode})))];
const output=[];
for(const job of jobs){
    const {name,mode}=job;
    const fixture=name==='146'?'tests/js/fixtures/realTopology146.json':'artifacts/v4/pso393-ungrouped.json';
    const folder=`artifacts/library-layout/http${name}-${mode}`;
    const result=await new Promise(resolve=>{
        const child=spawn(process.execPath,['scripts/test_network_discovery_browser.mjs',
            'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',folder,'C:/progects/LinkVision/.venv/Scripts/python.exe',
            '--fixture='+fixture,'--editor-only','--variant='+mode],{windowsHide:true,stdio:['ignore','pipe','pipe']});
        let log='';child.stdout.on('data',c=>log+=c);child.stderr.on('data',c=>log+=c);
        child.once('exit',code=>resolve({code,log}));child.once('error',e=>resolve({code:-1,log:e.stack}));
    });
    await writeFile(folder+'.log',result.log);
    output.push({...job,code:result.code});
    await writeFile('artifacts/library-layout/http-matrix.json',JSON.stringify(output,null,2));
    console.log(name,mode,result.code);
}
if(output.some(r=>r.code!==0))process.exitCode=1;
