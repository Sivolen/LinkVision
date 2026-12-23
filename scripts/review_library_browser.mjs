import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { libraryModes } from '../static/js/src/map/smartLayout/libraryOptions.js';
const { chromium } = await import(pathToFileURL(join(dirname(process.execPath),'../node_modules/playwright/index.mjs')));
const out='artifacts/library-layout/browser';
await mkdir(out,{recursive:true});
const template=(await readFile('templates/smart_layout_dialog.html','utf8'))
    .replace(/\{\{ url_for\([^\n]*\) \}\}/g,'/static/js/dist/layout-worker.min.js')
    .replace(/\{\{ _\('([^']*)'\) \}\}/g,'$1')
    .replace(/\{\{ '([^']*)' if current_locale == 'en' else '([^']*)' \}\}/g,'$2');
const script=(await build({stdin:{resolveDir:process.cwd(),contents:`
import { CY_STYLE } from './static/js/src/map/styles.js';
import { initDeviceLabels } from './static/js/src/map/deviceLabels.js';
import { initLinkLabels } from './static/js/src/map/linkLabels.js';
import { initLayout } from './static/js/src/map/layout.js';
import { initUndoRedo } from './static/js/src/map/undoRedo.js';
import { captureTopology } from './static/js/src/map/smartLayout/snapshot.js';
window.currentMapId=1;window.currentUserId=1;window.canEditMap=true;
let cy, dispose;
const nativeFetch=window.fetch.bind(window);
window.writes=[];
window.fetch=(url,options)=>String(url).startsWith('/api/') ? (window.writes.push({url,body:options?.body}),Promise.resolve(new Response('{}',{headers:{'Content-Type':'application/json'}}))) : nativeFetch(url,options);
window.renderScene=async(topology,result,theme='light',zoom=.4)=>{
    dispose?.();cy?.destroy();
    document.documentElement.dataset.theme=theme;
    const elements=[...(topology.groups||[]).map(n=>({data:{id:n.id,name:n.name||n.id,isGroup:true,parent:n.parent||undefined,color:n.color||'#3498db'},position:result.groupBounds?.[n.id]||n})),
        ...topology.nodes.map(n=>({data:{id:n.id,name:n.name||n.id,ip:n.primaryIp||'192.0.2.1',primary_ip:n.primaryIp||'192.0.2.1',isShape:!!n.shape,shape_type:n.portal?'map_link':undefined,
            parent:n.parent||undefined,width:n.iconW||n.w||54,height:n.iconH||n.h||54,color:n.color||'#3498db',status:'up',iconUrl:n.shape?undefined:'/static/uploads/icons/network-lab.svg'},position:result.positions?.[n.id]||{x:n.x||0,y:n.y||0}})),
        ...topology.edges.map((e,i)=>({data:{id:'link_'+i,source:e.source,target:e.target,enabled:true,color:'#6c757d',width:2,srcIface:'GE1/0/'+(i%48+1),tgtIface:'GE1/0/'+((i+1)%48+1),manual_route:e.manual}}))];
    cy=window.cy=cytoscape({container:document.getElementById('map'),elements,style:CY_STYLE,layout:{name:'preset'},minZoom:.01,maxZoom:5});
    dispose=initDeviceLabels(cy);initLinkLabels(cy);
    const history=initUndoRedo(cy);history.saveState('initial');initLayout(cy,history.prepareState);
    cy.center();cy.zoom({level:zoom,renderedPosition:{x:cy.width()/2,y:cy.height()/2}});
    const anchor=cy.nodes('[!isGroup][!isShape]').sort((a,b)=>b.degree()-a.degree()||a.id().localeCompare(b.id()))[0];
    if(anchor)cy.center(anchor);
    await new Promise(r=>setTimeout(r,450));
    return {nodes:cy.nodes('[!isGroup][!isShape]').length,edges:cy.edges().length,cards:document.querySelectorAll('.lv-dev-label').length,zoom:cy.zoom(),anchor:anchor?.id()};
};
window.solve=(topology,mode,extra={})=>new Promise((resolve,reject)=>{
    const worker=new Worker('/static/js/dist/layout-worker.min.js');
    const timer=setTimeout(()=>{worker.terminate();reject(Error('timeout'));},60000);
    worker.onmessage=({data})=>{if(data.progress!==undefined)return;clearTimeout(timer);worker.terminate();data.error?reject(Error(data.error)):resolve(data);};
    worker.onerror=e=>{clearTimeout(timer);worker.terminate();reject(Error(e.message));};
    worker.postMessage({topology,mode,seed:42,alternatives:false,...extra});
});
window.capture=()=>captureTopology(cy,new Set(),true,{},true);
window.ready=true;
`},bundle:true,write:false})).outputFiles[0].contents;
const server=createServer(async(req,res)=>{
    try {
        const path=decodeURIComponent(req.url.split('?')[0]);
        if(path==='/')return res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(`<!doctype html><html lang="ru" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="/static/css/bootstrap.min.css"><link rel="stylesheet" href="/static/css/style.css"><style>body{margin:0}#map{position:relative;width:1600px;height:950px}#caption{height:50px;padding:10px;font:18px sans-serif}</style><div id="caption">LinkVision — library layout review</div><div id="map"></div><button id="smartLayoutOpen">Расстановка</button>${template}<script src="/static/js/cytoscape.min.js"></script><script src="/review.js"></script></html>`);
        if(path==='/review.js')return res.writeHead(200,{'Content-Type':'text/javascript'}).end(script);
        if(path==='/static/uploads/icons/network-lab.svg')return res.writeHead(200,{'Content-Type':'image/svg+xml'}).end('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" rx="8" fill="#26465e"/><path stroke="#eef5fb" stroke-width="3" d="M10 15h28m-28 18h28M18 9l-8 6 8 6m12 6 8 6-8 6"/></svg>');
        if(path.includes('..')||!path.startsWith('/static/'))return res.writeHead(404).end();
        const type=path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':path.endsWith('.svg')?'image/svg+xml':'application/octet-stream';
        const body=await readFile('.'+path);
        res.writeHead(200,{'Content-Type':type}).end(body);
    }catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try{
    browser=await chromium.launch({executablePath:process.argv[2]||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
    const page=await browser.newPage({viewport:{width:1600,height:1000},deviceScaleFactor:1});
    const errors=[];page.on('pageerror',e=>errors.push(e.stack));
    await page.goto('http://127.0.0.1:'+server.address().port);await page.waitForFunction(()=>window.ready);
    const checks=[],screens=[];
    const small=JSON.parse(await readFile('tests/js/fixtures/realTopology146.json'));
    // Exercise each actual browser Worker, rather than relying on Node results.
    for(const mode of libraryModes){
        const output=await page.evaluate(async({small,mode})=>await window.solve(small,mode),{small,mode});
        if(output.candidates.length!==1||!output.candidates[0].applicable)throw Error(mode+' browser worker failed');
        checks.push(mode+' browser Worker');
    }
    for(const name of ['146','393','393-groups','500','600','1000','1000-dense']){
        const topology=JSON.parse(await readFile('artifacts/library-layout/'+name+'.topology.json'));
        for(const mode of libraryModes){
            const data=JSON.parse(await readFile('artifacts/library-layout/'+name+'.'+mode+'.json'));
            if(!data.result)continue;
            const result=data.result;
            const state=await page.evaluate(async({topology,result,name,mode})=>{
                const state=await renderScene(topology,result,'light',.4);
                document.getElementById('caption').textContent=name+' / '+mode+' / zoom 0.4 / '+(result.applicable?'Apply available':'Diagnostic only — constraint conflict');return state;
            },{topology,result,name,mode});
            await page.screenshot({path:out+'/'+name+'.'+mode+'.detail.png'});
            await page.evaluate(()=>{cy.zoom({level:.05,renderedPosition:{x:800,y:475}});cy.center();document.getElementById('caption').textContent=document.getElementById('caption').textContent.replace('0.4','0.05');});
            await page.waitForTimeout(250);await page.screenshot({path:out+'/'+name+'.'+mode+'.overview.png'});
            screens.push({name,mode,...state,applicable:result.applicable});
        }
    }
    // Preview/Apply uses the existing production transaction and undo history.
    await page.evaluate(async small=>renderScene(small,{positions:{},groupBounds:{}},'light',.4),small);
    await page.click('#smartLayoutOpen');await page.waitForSelector('dialog[open]');
    if(await page.inputValue('[data-layout="mode"]')!=='full')throw Error('default is not full');
    for(const mode of libraryModes){
        await page.selectOption('[data-layout="mode"]',mode);
        await page.click('[data-layout="calculate"]');
        await page.waitForFunction(()=>!document.querySelector('[data-layout="apply"]').hidden&&!document.querySelector('[data-layout="apply"]').disabled,{},{timeout:65000});
        if((await page.locator('[data-layout="variants"] option').count())!==1)throw Error('extra engine calculated');
        checks.push(mode+' Preview');
    }
    await page.selectOption('[data-layout="mode"]','fcose');await page.click('[data-layout="calculate"]');
    await page.waitForFunction(()=>!document.querySelector('[data-layout="apply"]').disabled,{},{timeout:65000});
    const before=await page.evaluate(()=>JSON.stringify(cy.nodes().map(n=>n.position())));
    await page.click('[data-layout="apply"]');await page.waitForFunction(()=>!document.querySelector('dialog').open);
    const after=await page.evaluate(()=>JSON.stringify(cy.nodes().map(n=>n.position())));
    if(before===after)throw Error('Apply did not move nodes');checks.push('Apply persisted positions');
    await page.evaluate(async()=>await window.undo());
    if(await page.evaluate(()=>JSON.stringify(cy.nodes().map(n=>n.position())))!==before)throw Error('Undo did not restore positions');
    await page.evaluate(async()=>await window.redo());
    if(await page.evaluate(()=>JSON.stringify(cy.nodes().map(n=>n.position())))!==after)throw Error('Redo did not restore positions');
    checks.push('Undo / Redo exact positions');
    const saved=await page.evaluate(()=>cy.json().elements);
    await page.evaluate(elements=>{cy.elements().remove();cy.add(elements);},saved);
    if(await page.evaluate(()=>JSON.stringify(cy.nodes().map(n=>n.position())))!==after)throw Error('Reopen changed coordinates');
    checks.push('serialized elements round trip');
    await page.evaluate(()=>{document.documentElement.dataset.theme='dark';cy.elements().updateStyle();});
    await page.screenshot({path:out+'/146.fcose.dark.png'});
    if(errors.length)throw Error(errors.join('\n'));
    await writeFile(out+'/report.json',JSON.stringify({checks,screens,errors,viewport:[1600,1000],dpr:1},null,2));
    console.log(checks,screens.length+' scenes');
}finally{await browser?.close();server.close();}
