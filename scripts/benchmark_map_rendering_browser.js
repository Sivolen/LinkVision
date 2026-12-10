/* Browser fixture bundled by benchmark_map_rendering.mjs. Uses live rAF timing. */
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const container = document.getElementById('map');
const appFetch = window.fetch.bind(window);
const counters = {};
let phaseCounters = null;
let inputAt = null;
let latency = [];
let representative = null;

for (const name of ['stroke','drawImage','clearRect','setLineDash']) {
    const original = CanvasRenderingContext2D.prototype[name];
    CanvasRenderingContext2D.prototype[name] = function(...args) {
        if (phaseCounters) phaseCounters[name] = (phaseCounters[name] || 0) + 1;
        return original.apply(this,args);
    };
}

function topology(count) {
    const columns = Math.ceil(Math.sqrt(count * 1.5));
    const elements = [];
    let edgeCount = 0;
    function connect(source,target) {
        const id = ++edgeCount;
        elements.push({data:{ id:`link_${id}`,source:`n${source}`,target:`n${target}`,color:'#477aa9',
            width:id % 4 === 0 ? 3 : 2,style:id % 7 === 0 ? 'dashed' : id % 11 === 0 ? 'dotted' : 'solid',
            srcIface:`GE1/0/${id%48+1}`,tgtIface:`GE1/0/${target%48+1}`,enabled:true,
            manual_route: id%17===0 ? {mode:'segments',points:[{weight:.35,distance:20},{weight:.65,distance:-18}]}
                : id%23===0 ? {mode:'bezier',points:[{weight:.38,distance:22}]} : null }});
    }
    for (let i=0;i<count;i++) {
        elements.push({data:{id:`n${i}`,name:`Device-${i}`,ip:`192.0.2.${i%250+1}`,
            status:i%15===0?'down':'up'},position:{x:50+i%columns*87,y:50+Math.floor(i/columns)*83}});
        if (i%columns) connect(i-1,i);
        if (i>=columns) connect(i-columns,i);
        if (i>=columns+3 && i%4===0) connect(i-columns-3,i);
        if (i%columns && i%9===0) connect(i-1,i);
    }
    return { elements, edgeCount };
}

async function setup(count, monitoring) {
    const {elements,edgeCount} = representative || topology(count);
    const cy = cytoscape({container,elements,style:CY_STYLE,layout:{name:'preset'},
        zoom:.47,pan:{x:0,y:0},minZoom:.1,maxZoom:5});
    initModes(cy);
    initDeviceLabels(cy);
    const stopLabels = initLinkLabels(cy);
    let update;
    window.socket={on(name,callback){if(name==='snmp_metrics')update=callback;},off(){}};
    const ids = Array.from({length:edgeCount},(_,index)=>index+1).filter(id=>id%4===0);
    const readings = index => ids.map(id=>({interface_id:id,metrics:{state:'up',utilization:17,
        observed_at: Date.now()/1000,rx_bps: (15+index%7)*1e6+id*11000,tx_bps:(9+index%5)*1e6}}));
    window.fetch=(url,options)=>url==='/api/map/1/snmp' ? Promise.resolve({ok:true,json:async()=>({
        links: ids.map(id=>({id,endpoints:{source:{enabled:true,interface_id:id,name:'GE1'}}})),
        interfaces:readings(0),warning_percent:60,critical_percent:85,stale_seconds:180})}) : appFetch(url,options);
    localStorage.setItem('linkvision:link-utilization:anonymous:1',JSON.stringify({enabled:monitoring,labels:'traffic'}));
    const stopMonitoring = initLinkUtilization(cy,1);
    const renderer = cy.renderer();
    for (const [object,key] of [[renderer,'render'],[renderer,'redraw'],[renderer,'recalculateRenderedStyle'],[cy,'resize'],[cy,'batch']]) {
        const original = object[key];
        if (typeof original !== 'function') continue;
        object[key] = function(...args) {
            if (phaseCounters) phaseCounters[key] = (phaseCounters[key] || 0) + 1;
            return original.apply(this,args);
        };
    }
    cy.on('pan zoom viewport style snmp:display-changed',event=>{
        if (phaseCounters) phaseCounters[event.type] = (phaseCounters[event.type] || 0) + 1;
        if(event.type==='zoom' && inputAt!==null) { latency.push(performance.now()-inputAt); inputAt=null; }
    });
    await sleep(220);
    return {cy,edgeCount,monitored:monitoring ? ids.length : 0,update:index=>{if(monitoring)update({map_id:1,interfaces:readings(index)});},
        dispose(){stopMonitoring();stopLabels();cleanupAll();cy.destroy();}};
}

function summarize(times) {
    const sorted = times.slice().sort((a,b)=>a-b);
    const at = p => sorted[Math.max(0,Math.ceil(sorted.length*p)-1)] ?? null;
    const sum = times.reduce((a,b)=>a+b,0);
    const long = times.filter(ms=>ms>50);
    return {samples:times.length,p50:at(.5),p95:at(.95),p99:at(.99),max:at(1),
        fps:sum ? times.length*1000/sum : null,over50:long.length,over50Ms:long.reduce((a,b)=>a+b,0)};
}

async function phase(name, action) {
    const frames = [];
    let frameId, last;
    const tick = time => {
        if(last!==undefined) frames.push(time-last);
        last=time;
        frameId=requestAnimationFrame(tick);
    };
    latency=[];
    phaseCounters=counters[name]={};
    frameId=requestAnimationFrame(tick);
    await action();
    await nextFrame();
    cancelAnimationFrame(frameId);
    phaseCounters=null;
    return {name,frames,inputLatency:latency.slice(),summary:summarize(frames),counts:counters[name]};
}

async function run(scene, count, cache, repeat) {
    const {cy,edgeCount,monitored}=scene;
    cy.viewport(representative?.viewport || {zoom:.47,pan:{x:0,y:0}});
    await sleep(180);
    const active = await phase('active',async()=>{
        const rect=container.getBoundingClientRect();
        for(let i=0;i<16;i++){
            inputAt=performance.now();
            container.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,
                clientX:rect.left+300,clientY:rect.top+280,deltaY:i<12?-90:90}));
            if(i%4===0)scene.update(i+1);
            await sleep(25);
        }
        for(let i=0;i<8;i++){cy.panBy({x:8,y:4});await sleep(25);}
    });
    const idle = await phase('idle',()=>sleep(500));
    const metricsOnly = await phase('metricsOnly',async()=>{
        for(let i=0;i<5;i++){scene.update(i+2);await sleep(32);}
    });
    const elements=cy.elements();
    const extent=cy.extent();
    const visible=elements.filter(el=>{
        const b=el.boundingBox();
        return b.x2>=extent.x1 && b.x1<=extent.x2 && b.y2>=extent.y1 && b.y1<=extent.y2;
    });
    return {count,edgeCount,monitored,cache,repeat,active,idle,metricsOnly,
        visible:{nodes:visible.nodes().length,edges:visible.edges().length},
        backing:[...container.querySelectorAll('canvas')].map(c=>[c.width,c.height]),
        labels:{nodes:container.querySelectorAll('.lv-dev-label').length,links:container.querySelectorAll('.lv-link-label').length}};
}

async function sendImages(scene) {
    const {cy}=scene;
    const phaseName=location.pathname.slice(1);
    for(const theme of ['light','dark']){
        document.documentElement.dataset.theme=theme;
        cy.elements().updateStyle();
        const zoom=.86;
        const anchor=representative?.viewport;
        const x=cy.width()/2, y=cy.height()/2;
        const pan=anchor ? {x:x+(anchor.pan.x-x)*zoom/anchor.zoom,y:y+(anchor.pan.y-y)*zoom/anchor.zoom} : {x:0,y:0};
        cy.viewport({zoom,pan});
        await sleep(300);
        const map=await cy.png({output:'blob-promise',full:false});
        await appFetch(`/image/${phaseName}-${theme}-map.png`,{method:'POST',body:map});
        const bounds=cy.elements().boundingBox();
        const world={x:bounds.x1-150,y:bounds.y1-40,width:bounds.w+300,height:bounds.h+80};
        const extent=cy.extent();
        const area={x:extent.x1,y:extent.y1,width:640,height:420};
        for(const [name,model,scale,full] of [['area',area,.86,false],['high',world,fullMapScale(world.width,world.height,2),true]]){
            const canvas=document.createElement('canvas');
            Object.assign(canvas, exportSize(model.width,model.height,scale));
            await renderExportGraph(canvas.getContext('2d'),cy,model,scale,full);
            const blob=await new Promise(resolve=>canvas.toBlob(resolve));
            await appFetch(`/image/${phaseName}-${theme}-${name}.png`,{method:'POST',body:blob});
        }
    }
}

(async()=>{
    if(window.benchmarkRepresentative) representative=await (await appFetch('/topology.json')).json();
    const environment={userAgent:navigator.userAgent,dpr:devicePixelRatio,
        viewport:[container.clientWidth,container.clientHeight],screen:[screen.width,screen.height],
        cytoscape:cytoscape.version,headless:true,
        jsHeap:performance.memory?.usedJSHeapSize ?? null};
    const runs=[];
    for(const count of representative?[representative.elements.length-representative.edgeCount]:[100,400,1000]){
        for(let repeat=0;repeat<window.benchmarkRepeats;repeat++){
            for(const monitoring of representative?[true,false]:[true]){
                const scene=await setup(count,monitoring);
                runs.push(await run(scene,count,'cold',repeat),await run(scene,count,'warm',repeat));
                if(monitoring && (representative || count===100) && repeat===0) await sendImages(scene);
                scene.dispose();
            }
        }
    }
    await appFetch('/report',{method:'POST',body:JSON.stringify({environment,runs})});
})().catch(error=>appFetch('/report',{method:'POST',body:JSON.stringify({error:error.stack||String(error)})}));
