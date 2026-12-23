/* Browser fixture bundled by benchmark_map_rendering.mjs. Uses live rAF timing. */
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const container = document.getElementById('map');
// The same network-device SVG used by review_library_browser.mjs, since the
// uploaded production icons are not part of the repository.
const fixtureIcon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" rx="8" fill="#26465e"/><path stroke="#eef5fb" stroke-width="3" d="M10 15h28m-28 18h28M18 9l-8 6 8 6m12 6 8 6-8 6"/></svg>');
const longTasks = [];
if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    new PerformanceObserver(list => longTasks.push(...list.getEntries().map(e => ({start:e.startTime,duration:e.duration})))).observe({entryTypes:['longtask']});
}
const appFetch = window.fetch.bind(window);
const counters = {};
let phaseCounters = null;
let inputAt = null;
let latency = [];
let representative = null;

for (const name of ['stroke','drawImage','clearRect','setLineDash']) {
    const original = CanvasRenderingContext2D.prototype[name];
    CanvasRenderingContext2D.prototype[name] = function(...args) {
        if (!phaseCounters) return original.apply(this,args);
        const start = performance.now();
        const result = original.apply(this,args);
        phaseCounters[name] = (phaseCounters[name] || 0) + 1;
        phaseCounters[name+'Ms'] = (phaseCounters[name+'Ms'] || 0) + performance.now()-start;
        return result;
    };
}

function topology(count, dense) {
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
        if (dense && i>=columns+1) connect(i-columns-1,i);
        if (dense && i>=columns*2) connect(i-columns*2,i);
    }
    return { elements, edgeCount };
}

async function setup(count, monitoring, icons, dense, theme, mode) {
    document.documentElement.dataset.theme=theme;
    const {elements,edgeCount} = structuredClone(representative || topology(count,dense));
    for (const element of elements) if (!element.data.source) element.data.iconUrl = icons ? fixtureIcon : '';
    const cy = cytoscape({container,elements,style:CY_STYLE,layout:{name:'preset'},
        zoom:.47,pan:{x:0,y:0},minZoom:.1,maxZoom:5,fit:false});
    initModes(cy);
    initDeviceLabels(cy);
    localStorage.setItem('linkvision:link-labels:anonymous',mode==='devices'?'hide':'auto');
    const stopLabels = initLinkLabels(cy);
    initZoomEmphasis(cy);
    let update;
    window.socket={on(name,callback){if(name==='snmp_metrics')update=callback;},off(name,callback){if(name==='snmp_metrics'&&update===callback)update=null;}};
    const ids = Array.from({length:edgeCount},(_,index)=>index+1).filter(id=>id%4===0);
    const readings = index => ids.map(id=>({interface_id:id,metrics:{state:'up',utilization:17,
        observed_at: Date.now()/1000,rx_bps: (15+index%7)*1e6+id*11000,tx_bps:(9+index%5)*1e6}}));
    window.fetch=(url,options)=>url==='/api/map/1/snmp' ? Promise.resolve({ok:true,json:async()=>({
        links: ids.map(id=>({id,endpoints:{source:{enabled:true,interface_id:id,name:'GE1'}}})),
        interfaces:readings(0),warning_percent:60,critical_percent:85,stale_seconds:180})}) : appFetch(url,options);
    localStorage.setItem('linkvision:link-utilization:anonymous:1',JSON.stringify({enabled:monitoring,labels:'traffic'}));
    const stopMonitoring = initLinkUtilization(cy,1);
    const renderer = cy.renderer();
    for (const [object,key] of [[renderer,'render'],[renderer,'redraw'],[renderer,'drawNode'],[renderer,'drawEdge'],[renderer,'recalculateRenderedStyle'],[cy,'resize'],[cy,'batch']]) {
        const original = object[key];
        if (typeof original !== 'function') continue;
        object[key] = function(...args) {
            if (!phaseCounters) return original.apply(this,args);
            const start=performance.now();
            const result=original.apply(this,args);
            phaseCounters[key] = (phaseCounters[key] || 0) + 1;
            phaseCounters[key+'Ms'] = (phaseCounters[key+'Ms'] || 0) + performance.now()-start;
            return result;
        };
    }
    cy.on('pan zoom viewport style snmp:display-changed',event=>{
        if (phaseCounters) phaseCounters[event.type] = (phaseCounters[event.type] || 0) + 1;
        if(event.type==='zoom' && inputAt!==null) { latency.push(performance.now()-inputAt); inputAt=null; }
    });
    const observer=new MutationObserver(records=>{
        if (phaseCounters) phaseCounters.overlayMutations=(phaseCounters.overlayMutations||0)+records.length;
    });
    for (const overlay of container.querySelectorAll('.lv-device-labels,.lv-link-labels')) observer.observe(overlay,{attributes:true,childList:true,subtree:true,characterData:true});
    await sleep(220);
    return {cy,edgeCount,icons,theme,dense,mode,monitored:monitoring ? ids.length : 0,update:index=>{if(monitoring)update({map_id:1,interfaces:readings(index)});},
        dispose(){observer.disconnect();stopMonitoring();stopLabels();cleanupAll();cy.destroy();window.fetch=appFetch;window.socket=undefined;update=null;}};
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
    const started = performance.now();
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
    const ended = performance.now();
    return {name,started,ended,frames,inputLatency:latency.slice(),summary:summarize(frames),counts:counters[name],
        longTasks:PerformanceObserver.supportedEntryTypes?.includes('longtask') ? longTasks.filter(e=>e.start>=started && e.start<ended) : null};
}

async function run(scene, count, cache, repeat) {
    const {cy,edgeCount,monitored}=scene;
    cy.viewport(representative?.viewport || {zoom:.47,pan:{x:0,y:0}});
    await sleep(180);
    const record=window.recordViewport && scene.icons && scene.mode==='all' && scene.theme==='light'
        && cache==='warm' && repeat===0 && (representative || count===146);
    if(record)await window.recordViewport(true);
    const active = await phase('active',async()=>{
        const rect=container.getBoundingClientRect();
        for(let i=0;i<16;i++){
            inputAt=performance.now();
            container.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,
                clientX:rect.left+300,clientY:rect.top+280,deltaY:i<12?-90:90}));
            if(i%5===0)cy.panBy({x:5,y:3});
            if(i%4===0)scene.update(i+1);
            await sleep(i<12?25:12);
        }
        for(let i=0;i<8;i++){cy.panBy({x:8,y:4});await sleep(25);}
    });
    const idle = await phase('idle',()=>sleep(650));
    if(record)await window.recordViewport(false);
    const metricsOnly = await phase('metricsOnly',async()=>{
        for(let i=0;i<5;i++){scene.update(i+2);await sleep(32);}
    });
    const elements=cy.elements();
    const extent=cy.extent();
    const visible=elements.filter(el=>{
        const b=el.boundingBox();
        return b.x2>=extent.x1 && b.x1<=extent.x2 && b.y2>=extent.y1 && b.y1<=extent.y2;
    });
    return {count,edgeCount,monitored,icons:scene.icons,theme:scene.theme,dense:scene.dense,mode:scene.mode,cache,repeat,active,idle,metricsOnly,
        imageCache:Object.keys(cy.renderer().imageCache || {}).length,jsHeap:performance.memory?.usedJSHeapSize ?? null,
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
        const zoom=window.benchmarkImageZoom;
        const anchor=representative?.viewport;
        const x=cy.width()/2, y=cy.height()/2;
        const pan=anchor ? {x:x+(anchor.pan.x-x)*zoom/anchor.zoom,y:y+(anchor.pan.y-y)*zoom/anchor.zoom} : {x:0,y:0};
        cy.viewport({zoom,pan});
        await sleep(300);
        await window.captureViewport?.(theme);
        const map=await cy.png({output:'blob-promise',full:false});
        await appFetch(`/image/${phaseName}-${theme}-map.png`,{method:'POST',body:map});
        const bounds=cy.elements().boundingBox();
        const world={x:bounds.x1-150,y:bounds.y1-40,width:bounds.w+300,height:bounds.h+80};
        const extent=cy.extent();
        const area={x:extent.x1,y:extent.y1,width:640,height:420};
        for(const [name,model,scale,full] of [['area',area,zoom,false],['high',world,fullMapScale(world.width,world.height,2),true]]){
            const canvas=document.createElement('canvas');
            Object.assign(canvas, exportSize(model.width,model.height,scale));
            await renderExportGraph(canvas.getContext('2d'),cy,model,scale,full);
            const blob=await new Promise(resolve=>canvas.toBlob(resolve));
            await appFetch(`/image/${phaseName}-${theme}-${name}.png`,{method:'POST',body:blob});
        }
    }
}

async function checkLabelScaling() {
    const cy = cytoscape({container,style:CY_STYLE,layout:{name:'preset',fit:false},zoom:1,pan:{x:20,y:10},elements:[
        {data:{id:'a',name:'Router A',iconUrl:fixtureIcon,status:'up'},position:{x:150,y:160}},
        {data:{id:'b',name:'Router B',iconUrl:fixtureIcon,status:'up'},position:{x:480,y:160}},
        {data:{id:'link_probe',source:'a',target:'b',label:'Gi1/0/1 ↔ Gi1/0/2',width:2,color:'#477aa9',enabled:true}}
    ]});
    initDeviceLabels(cy);
    const stop=initLinkLabels(cy);
    const edge=cy.edges()[0];
    edge.select();
    const samples=[];
    const sample=async(name,wait=180)=>{
        await sleep(wait);
        const card=container.querySelector('.lv-link-label');
        const device=container.querySelector('.lv-dev-label');
        const r=card?.getBoundingClientRect();
        const b=container.getBoundingClientRect();
        const m=edge.renderedMidpoint();
        samples.push({name,zoom:cy.zoom(),width:r?.width,height:r?.height,deviceWidth:device?.getBoundingClientRect().width,
            visibleText:r?.width ? [...card.children].filter(el=>!el.hidden).map(el=>el.textContent).join(' | ') : null,
            anchorError:r?.width ? Math.hypot(r.left+r.width/2-b.left-m.x,r.top+r.height/2-b.top-m.y) : null});
    };
    try {
        await sample('initial');
        cy.viewport({zoom:1.6,pan:{x:30,y:20}});
        await sample('during zoom',20);
        await sample('settled zoom');
        cy.viewport({zoom:.9,pan:{x:120,y:80}});
        await sample('zoom out');
        cy.panBy({x:17,y:22});
        cy.getElementById('b').position({x:520,y:210});
        await sample('position during pan',30);
        await sample('settled position');
        edge.style({'curve-style':'segments','segment-weights':'0.35 0.7','segment-distances':'100 -70'});
        await sample('segmented');
        edge.style({'curve-style':'unbundled-bezier','control-point-weights':'0.4 0.7','control-point-distances':'90 -40'});
        await sample('bezier');
        container.style.width='1000px';cy.resize();
        await sample('resize');
        container.style.width='';cy.resize();
        cy.zoom(.2);await sample('LOD hidden');
        cy.viewport({zoom:1,pan:{x:20,y:10}});await sample('LOD restored');
        const orientation=document.getElementById('linkLabelOrientation');
        orientation.value='line';orientation.dispatchEvent(new Event('input'));
        await sample('rotated bezier');
        orientation.value='horizontal';orientation.dispatchEvent(new Event('input'));
        setSnmpEdgeView(edge,{state:'up',level:'normal',color:{light:'#15803d',dark:'#4ade80'},utilization:17,rx_bps:8.2e6,tx_bps:12.4e6});
        cy.emit('snmp:display-changed');await sample('SNMP traffic');
        cy.viewport({zoom:.65,pan:{x:20,y:10}});await sample('SNMP ports');
        cy.viewport({zoom:.4,pan:{x:20,y:10}});await sample('SNMP percent');
    } finally {stop();cleanupAll();cy.destroy();}
    return samples;
}

(async()=>{
    if(window.benchmarkRepresentative) representative=await (await appFetch('/topology.json')).json();
    const environment={userAgent:navigator.userAgent,dpr:devicePixelRatio,timeOrigin:performance.timeOrigin,
        viewport:[container.clientWidth,container.clientHeight],screen:[screen.width,screen.height],
        cytoscape:cytoscape.version,headless:true,
        jsHeap:performance.memory?.usedJSHeapSize ?? null};
    const labelScaling=await checkLabelScaling();
    const runs=[];
    for(const spec of representative?[representative.elements.length-representative.edgeCount]:window.benchmarkCounts){
        const count=parseInt(spec,10),dense=String(spec).endsWith('d');
        for(let repeat=0;repeat<window.benchmarkRepeats;repeat++){
            for(const mode of window.benchmarkModes) for(const theme of window.benchmarkThemes) for(const icons of [true,false]){
                const monitoring=mode==='all';
                const scene=await setup(count,monitoring,icons,dense,theme,mode);
                runs.push(await run(scene,count,'cold',repeat),await run(scene,count,'warm',repeat));
                if(icons && mode==='all' && theme==='light' && (representative || count===146) && repeat===0) await sendImages(scene);
                scene.dispose();
            }
        }
    }
    const stress=[];
    if(window.benchmarkStress){
        const sampleMemory=async index=>({index,overlays:container.querySelectorAll('canvas,.lv-device-labels,.lv-link-labels,.snmp-map-tooltip').length,
            jsHeap:performance.memory?.usedJSHeapSize??null,details:await window.captureMemory?.()??null});
        stress.push(await sampleMemory(0));
        for(let index=1;index<=window.benchmarkStress;index++){
            let scene=await setup(1000,true,true,index%2===0,index%2===0?'dark':'light','all');
            for(const zoom of [.35,.7,1.2,.5,.25,.9]){
                scene.cy.viewport({zoom,pan:{x:index*3,y:index*2}});await nextFrame();
            }
            await sleep(180);scene.dispose();scene=null;await nextFrame();
            stress.push(await sampleMemory(index));
        }
    }
    await appFetch('/report',{method:'POST',body:JSON.stringify({environment,labelScaling,runs,stress})});
})().catch(error=>appFetch('/report',{method:'POST',body:JSON.stringify({error:error.stack||String(error)})}));
