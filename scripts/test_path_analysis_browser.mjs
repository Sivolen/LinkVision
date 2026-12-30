import {createServer} from 'node:http';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import assert from 'node:assert/strict';

const dir=process.argv[2] || 'artifacts/paths';
await mkdir(dir,{recursive:true});
const playwright=await import('playwright').catch(()=>import(pathToFileURL(join(dirname(process.execPath),'../node_modules/playwright/index.mjs'))));
const code=(await build({stdin:{resolveDir:process.cwd(),contents:`
import {CY_STYLE} from './static/js/src/map/styles.js';
import {initPaths} from './static/js/src/map/pathAnalysis/controller.js';
import {snapshot} from './static/js/src/map/pathAnalysis/snapshot.js';
import {initVisibility,setLayerVisibility} from './static/js/src/map/visibility.js';
import {initDeviceLabels} from './static/js/src/map/deviceLabels.js';
import {initLinkLabels} from './static/js/src/map/linkLabels.js';
import {initMapExport} from './static/js/src/map/mapExport.js';
window.currentMapId=1;window.currentUserId=1;window.canEditMap=false;
window.getLocale=()=>document.documentElement.lang;
const port=(bps,name)=>({observed_at:Math.floor(Date.now()/1000)-8,state:'up',tx_bps:bps*1e9,rx_bps:1e9,name,side:'source'});
let overrides=new Map();
const metrics=window.metrics={read:id=>({sides:overrides.has(id)?[port(overrides.get(id),id)]:[]})};
window.sample=(id,x)=>{overrides.set(id,x);metrics.changed(new Set([id]));};
window.showLayer=visible=>setLayerVisibility({deviceLayers:new Map([[2,[1]]]),linkLayers:new Map(),visibleLayerIds:visible?[1]:[]});
window.loadMap=(data,lab)=>{
    window.dispose?.();
    window.cy?.destroy();
    overrides=new Map(lab?[['link_0',20],['link_1',10],['link_2',70],['link_3',4],['link_4',1],['link_5',6],['link_6',5]]:[]);
    const cy=window.cy=cytoscape({container:document.querySelector('#map'),elements:data,style:CY_STYLE,layout:{name:'preset',fit:false},minZoom:.005,maxZoom:4});
    initVisibility(cy);
    const labels=initDeviceLabels(cy),ports=initLinkLabels(cy);
    const close=initPaths(cy,metrics),disposeExport=initMapExport(cy);
    window.dispose=()=>{close();labels?.();ports?.();disposeExport();};
    window.snap=(options)=>snapshot(cy,metrics.read,1,options);
    cy.fit(undefined,50);
};
window.ready=true;
`},bundle:true,write:false})).outputFiles[0].contents;
const template=await readFile('templates/map_view.html','utf8');
const worker=template.match(/id="pathOpen"[^>]+filename='([^']+)'/)[1];
const html=`<!doctype html><html lang="ru" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="/static/css/bootstrap.min.css"><link rel="stylesheet" href="/static/css/style.css">
<style>body{margin:0}#viewport{position:relative;width:100vw;height:calc(100vh - 48px);overflow:hidden;background:var(--bg-primary)}#map{position:absolute;inset:0}#tools{padding:6px 16px;height:48px;display:flex;align-items:center;gap:16px;background:var(--bg-secondary);color:var(--text-primary)}</style>
<div id="tools"><strong>LinkVision</strong><button id="pathOpen" data-worker="/static/${worker}" class="btn btn-sm btn-primary">Анализ сетевых путей</button><span id="title"></span></div>
<div class="map-container" id="viewport"><div id="map"></div>
<aside class="map-device-inspector" id="mapDeviceInspector" hidden><button id="inspectorClose" onclick="this.parentElement.hidden=true">×</button></aside>
</div><button hidden id="captureMapArea"></button><button hidden id="exportFullMap"></button>
<script src="/static/js/cytoscape.min.js"></script><script src="/app.js"></script></html>`;
const server=createServer(async(req,res)=>{
    const path=req.url.split('?')[0];
    if(path==='/') return res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(html);
    if(path==='/favicon.ico') return res.writeHead(204).end();
    if(path==='/app.js') return res.writeHead(200,{'Content-Type':'text/javascript;charset=utf-8'}).end(code);
    if(!path.startsWith('/static/') || path.includes('..'))return res.writeHead(404).end();
    try {
        const body=await readFile('.'+path);
        res.writeHead(200,{'Content-Type':path.endsWith('.css')?'text/css':'application/javascript'}).end(body);
    } catch {res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const labNodes=['Core-01','Spine-01','Distribution-04','Leaf-15','Spine-02','Transit-03','Backup-02'];
const lab=[...labNodes.map((name,i)=>({data:{name,id:String(i+1),ip:'192.0.2.'+(i+1),status:'up',monitoring_enabled:'true'},
    position:{x:[145,390,665,930,530,325,720][i],y:[390,390,390,390,175,620,620][i]}})),
    ...['12','23','34','15','54','16','64','17','74','12','37'].map(([source,target],i)=>({data:{
        id:'link_'+i,source,target,width:2,enabled:true,srcIface:'100GE1/0/'+(i+1),tgtIface:'100GE1/0/'+(i+10),
        layout_speed_bps:[100,40,100,10,10,10,10,10,10,10,10][i]*1e9,
        manual_route:i===6?{type:'segments',points:[{distance:52,weight:.4},{distance:52,weight:.65}]}:null
    }}))];

const load=async n=>{
    if (n===393) {
        const folder='artifacts/rendering';
        const file=(await readdir(folder)).find(s=>s.endsWith('393.json'));
        const {elements}=JSON.parse(await readFile(join(folder,file)));
        return elements;
    }
    if(n<200) {
        const {nodes,edges,groups}=JSON.parse(await readFile('tests/js/fixtures/realTopology'+n+'.json'));
        return [...(groups||[]).map(g=>({data:{id:g.id,isGroup:true,name:g.id,parent:g.parent||undefined}})),
            ...nodes.map(d=>({data:{id:d.id,name:d.name,isShape:!!d.shape,parent:d.parent||undefined},position:{x:d.x,y:d.y}})),
            ...edges.map((e,i)=>({data:{id:'link_'+i,source:e.source,target:e.target,enabled:true,srcIface:e.sourceInterface,tgtIface:e.targetInterface}}))];
    }
    const dense=n>1000, count=Math.min(n,1000), spines=dense ? 5 : 2;
    const nodes=Array.from({length:count},(_,i)=>({data:{id:'d'+i,name:'D'+i,status:'up'},
        position:{x:100+(i%40)*95,y:100+Math.floor(i/40)*94}}));
    const edges=[];
    for (let i=spines;i<count;i++) for(let j=0;j<spines;j++) {
        const data={source:'d'+i,target:'d'+j,layout_speed_bps:1e10,enabled:true};
        edges.push({data:{...data,id:'link_'+edges.length}});
        if (!(i%16) && !j) edges.push({data:{...data,id:'link_'+edges.length}});
    }
    return [...nodes,...edges];
};
async function verify(type) {
    const browser=await playwright[type].launch({headless:true,...(type==='chromium'?{executablePath:process.argv[3]||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'}:process.env.PATH_FIREFOX ? {executablePath:process.env.PATH_FIREFOX} : {})});
    try {
        const page=await browser.newPage({viewport:{width:1500,height:970},acceptDownloads:true});
        page.setDefaultTimeout(6500);
        const errors=[];
        page.on('dialog',async dialog=>{errors.push(dialog.message());await dialog.dismiss();});
        page.on('pageerror',e=>{console.log(e.stack);errors.push(e.message);});
        page.on('console',msg=>{if (msg.type()==='error')console.log(msg.text().slice(0,180));});
        await page.goto(origin);
        await page.waitForFunction(()=>window.ready);
        const click=id=>page.click('[data-do='+id+']');
        const form=async (mode='hops',k=3)=>{
            await page.selectOption('[name=mode]',mode);
            await page.selectOption('[name=k]',String(k));
            await page.click('.lv-path [type=submit]');
            await page.waitForFunction(()=>document.querySelector('article.pa-active') || document.querySelector('.lv-path [type=submit]').disabled===false);
            if (!await page.locator('.lv-path article').count()) throw Error(await page.innerText('.lv-path'));
        };
        const scene=async (elements,caption,synthetic=false)=>page.evaluate(({elements,caption,synthetic})=>{
            document.getElementById('title').textContent=caption;
            loadMap(elements,synthetic);
        },{elements,caption,synthetic});
        const picture=async name=>{
            await page.waitForTimeout(300);
            await page.screenshot({path:join(dir,type+'-'+name+'.png')});
        };
        await scene(lab,'Leaf–Spine · Лабораторные данные',true);
        await page.click('#pathOpen');
        const initial=await page.evaluate(()=>{
            const before=JSON.stringify(cy.elements().map(e=>[e.data(),e.position()]));
            cy.getElementById('1').emit('tap');
            cy.getElementById('4').emit('tap');
            return before;
        });
        await form('hops',1);
        const inspector=page.locator('#mapDeviceInspector');
        await inspector.evaluate(el=>el.hidden=false);
        assert.equal(await page.locator('.lv-path').isVisible(),false);
        await page.click('#inspectorClose');
        assert.equal(await page.locator('.lv-path article').count(),1);
        await inspector.evaluate(el=>el.hidden=false);
        await page.click('#pathOpen');
        assert.equal(await inspector.isVisible(),false);
        assert.equal(await page.locator('.lv-path article').isVisible(),true);
        await click('fit');
        await picture('shortest');
        await form('hops',5);
        await click('fit');
        await click('compare');
        await picture('alternatives');
        await click('compare');
        await page.evaluate(()=>document.documentElement.dataset.theme='dark');
        await form('node');
        await click('fit');
        await picture('independent');
        await form('hops',5);
        await page.evaluate(()=>showLayer(false));
        assert.equal(await page.evaluate(()=>cy.getElementById('2').visible()),false);
        await page.check('[name=reveal]');
        assert.equal(await page.evaluate(()=>cy.getElementById('2').visible()),true);
        await page.uncheck('[name=reveal]');
        assert.equal(await page.evaluate(()=>cy.getElementById('2').visible()),false);
        await page.evaluate(()=>showLayer(true));
        await page.check('[name=dim]');
        await page.uncheck('[name=dim]');
        await page.evaluate(()=>{
            const n=cy.getElementById('2');
            const group=cy.add({data:{id:'group_9',isGroup:true,collapsed:true}});
            n.move({parent:group.id()});
            cy.add({data:{id:'portal',isShape:true,shape_type:'map_link',target_map_id:55}});
            n.data('_hiddenByCollapse',true);
            n.connectedEdges().data('_hiddenByCollapse',true);
            cy.add({data:{id:'proxy',source:'1',target:'group_9',isCollapseProxy:true,originalEdgeIds:['link_0']}});
            showLayer(false);
        });
        await form('hops',5);
        assert.equal(await page.evaluate(()=>cy.getElementById('proxy').hasClass('pa-route')),false);
        assert(await page.isVisible('[data-hidden]'));
        await page.check('[name=reveal]');
        assert(await page.evaluate(()=>cy.getElementById('2').visible()));
        await page.uncheck('[name=reveal]');
        assert(!await page.evaluate(()=>cy.getElementById('2').visible()));
        await page.evaluate(()=>{
            const n=cy.getElementById('2');
            n.removeData('_hiddenByCollapse');
            n.connectedEdges().removeData('_hiddenByCollapse');
            n.move({parent:null});
            cy.getElementById('group_9').remove();
            cy.getElementById('portal').remove();
            showLayer(true);
        });
        await form('hops',5);
        await page.selectOption('[name=emphasis]','shared');
        await page.selectOption('[name=emphasis]','all');
        await form('speed');
        await page.click('.pa-title');
        await page.click('article summary');
        await page.locator('article details[open]').evaluate(el=>el.scrollIntoView({block:'nearest'}));
        await picture('limits');
        await page.locator('article details[open] button').first().click();
        assert.equal(await page.evaluate(()=>cy.elements('.pa-focus').length),1);
        await click('png');
        await page.waitForSelector('dialog [data-path-export]');
        await page.click('dialog [data-path-export]');
        await page.click('dialog [data-generate]');
        await page.waitForSelector('dialog img');
        await page.keyboard.press('Escape');
        assert(await page.evaluate(()=>cy.edges('.pa-route').length>0));
        for (const format of ['json','csv']) {
            const [download]=await Promise.all([page.waitForEvent('download'),click(format)]);
            const raw=await readFile(await download.path(),'utf8');
            assert(raw.includes('link_1'));
            if (format==='json') {
                const data=JSON.parse(raw);
                assert.equal(data.paths[0].free,30e9);
                assert.equal(data.options.start,'1');
                assert.equal(data.options.end,'4');
                assert.equal(data.paths[0].steps.length,3);
            }
        }
        await page.evaluate(()=>sample('link_1',38));
        await page.waitForFunction(()=>document.querySelector('[role=status]').textContent.includes('измен'));
        await click('swap');
        await page.waitForFunction(()=>document.querySelector('article.pa-active'));
        await page.evaluate(()=>{cy.panBy({x:30,y:20});cy.zoom(cy.zoom()*1.1);});
        await click('clear');
        assert.equal(initial,await page.evaluate(()=>JSON.stringify(cy.elements().map(e=>[e.data(),e.position()]))));
        await click('close');
        await page.evaluate(()=>cy.scratch('_pathMenu')(cy.getElementById('1'))[0].action());
        await page.fill('[name=end]','192.0.2.4');
        await form('edge');
        await page.evaluate(()=>{const id=cy.edges('.pa-route')[0].id();cy.getElementById(id).remove();});
        assert.equal(await page.evaluate(()=>cy.elements('.pa-route').length),0);
        assert.match(await page.innerText('[role=status]'),/Топология/);
        await click('close');
        await page.click('#pathOpen');
        await page.fill('[name=start]','Core-01');
        await page.fill('[name=end]','Leaf-15');
        await form('free');
        await form('load');
        await page.evaluate(()=>{cy.getElementById('2').data('status','down');});
        assert.match(await page.innerText('[role=status]'),/измен/);
        await page.evaluate(()=>{cy.getElementById('2').data('status','up');});
        await page.evaluate(()=>{document.querySelector('.lv-path form').requestSubmit();document.querySelector('[data-do=cancel]').click();});
        await page.waitForTimeout(80);
        assert.equal(await page.locator('article.pa-active').count(),0);
        await click('close');
        await page.evaluate(()=>{
            const button=document.getElementById('pathOpen');
            for(let i=0;i<30;i++){button.click();document.querySelector('[data-do=close]').click();}
        });
        assert.equal(await page.locator('.lv-path').count(),1);
        await page.evaluate(()=>{
            const count=cy._private.emitter.listeners.length;
            const button=document.getElementById('pathOpen');
            button.click();
            document.querySelector('[data-do=close]').click();
            if (cy._private.emitter.listeners.length!==count) throw Error('listener leak');
            document.documentElement.lang='en';
        });
        await scene(lab,'Leaf–Spine · Synthetic data',true);
        await page.click('#pathOpen');
        assert.match(await page.innerText('.lv-path'),/Network Path Analysis/);
        await click('close');
        await page.evaluate(()=>document.documentElement.lang='ru');
        assert.equal(await page.evaluate(()=>cy.elements('.pa-route').length),0);
        console.log(type,'interaction checks passed',browser.version());
        const stats=[];
        const debug=type==='chromium' ? await page.context().newCDPSession(page) : null;
        const heap=async ()=>{
            if (!debug) return;
            await debug.send('HeapProfiler.collectGarbage');
            return (await debug.send('Runtime.getHeapUsage')).usedSize;
        };
        for (const n of [132,146,393,500,600,1000,5000]) {
            const data=await load(n);
            await scene(data,n===393?'ПСО · Обезличенная карта 393 / 477':'LinkVision · '+n);
            const pair=await page.evaluate(()=>{
                const top=cy.nodes().filter(n=>!n.data('isShape')&&!n.data('isGroup')).sort((a,b)=>b.degree()-a.degree())[0];
                const visited=new Set([top.id()]), queue=[top];
                for (let i=0;i<queue.length;i++) for (const n of queue[i].neighborhood().nodes()) {
                    if (!visited.has(n.id()) && !n.data('isShape') && !n.data('isGroup')) {
                        visited.add(n.id());queue.push(n);
                    }
                }
                const a=queue.at(-1),b=queue[Math.floor(queue.length/2)];
                document.querySelector('#pathOpen').click();
                a.emit('tap'); b.emit('tap');
                return [a.id(),b.id()];
            });
            await form('hops',3);
            if (n===393) {
                await click('fit');
                await picture('393');
                await page.check('[name=dim]');
                await page.locator('article .pa-title').first().click();
                await click('fit');
                await picture('393-selected');
                await page.uncheck('[name=dim]');
                await click('all');
            }
            if (process.env.PATH_BENCH==='1') {
                const before=await heap();
                const measurements=await page.evaluate(async ([start,end])=>{
                    const rows=[];
                    const frame=()=>new Promise(requestAnimationFrame);
                    async function fps(zoom) {
                        const begin=performance.now();
                        const before=cy.zoom();
                        for(let i=0;i<10;i++) { if(zoom) cy.zoom(before*(1+(i%5)*.01)); await frame(); }
                        if (zoom) cy.zoom(before);
                        return 10000/(performance.now()-begin);
                    }
                    for(let run=0;run<5;run++){
                        const row={run};
                        for (const [mode,k] of [['hops',1],['hops',3],['hops',5],['hops',10],['edge',3],['node',3]]) {
                            const t=performance.now();
                            const data=snap({mode,k,start,end});
                            const prep=performance.now()-t;
                            const worker=new Worker(document.getElementById('pathOpen').dataset.worker);
                            const sent=performance.timeOrigin+performance.now();
                            const result=await new Promise((ok,fail)=>{
                                worker.onmessage=event=>ok(event.data);
                                worker.onerror=()=>fail(Error('worker'));
                                worker.postMessage(data);
                            });
                            worker.terminate();
                            if (result.error || result.incomplete || !result.paths.length) throw Error('benchmark incomplete');
                            row[mode+k]={prep,transfer:result.received-sent,ms:result.elapsed,count:result.paths.length};
                        }
                        const t=performance.now();
                        document.querySelector('.lv-path form').requestSubmit();
                        while (!document.querySelector('article')) {
                            if (performance.now()-t>9000) throw Error('render timeout');
                            await frame();
                        }
                        await frame();await frame();
                        row.total=performance.now()-t;
                        row.staticFps=await fps(false);
                        row.zoomFps=await fps(true);
                        const id=cy.edges('.pa-route')[0].id();
                        const tick=performance.now();
                        sample(id,2+run);
                        row.refresh=performance.now()-tick;

                        rows.push(row);
                    }
                    return rows;
                },pair);
                stats.push({size:n,before,after:await heap(),edges:data.filter(e=>e.data.source).length,pair,measurements});
                await writeFile(join(dir,type+'.json'),JSON.stringify(stats,null,2));
            }
            console.log(type,n,'OK');
        }
        await page.evaluate(()=>dispose());
        assert.equal(await page.locator('.lv-path').count(),0);
        assert.deepEqual(errors,[]);
    } finally {await browser.close();}
}
try {
    for(const name of (process.env.PATH_BROWSER || 'chromium,firefox').split(',')) await verify(name);
} finally {server.close();}
