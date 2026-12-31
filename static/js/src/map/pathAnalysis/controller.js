import {intelligence} from './intelligence.js';
import {device,physical,direction,describe,snapshot,overlap} from './snapshot.js';
import {overlay} from './overlay.js';
import {buildPanel,element,action,tr,modes,card,comparison} from './panel.js';

const notFound=()=>tr('Уточните выбор по имени, IP или ID. Источник, промежуточные устройства и назначение должны различаться.',
    'Choose a unique name, IP or ID. Source, waypoints and destination must differ.');
const retry=()=>tr('Пересчитать','Recalculate');
const changed=()=>tr('Мониторинг изменился. Ранжирование и ограничения требуют повторной проверки.',
    'Monitoring changed. Recalculate to check ranking and constraints.');
const label=n=>[n.name,n.ip,'#'+n.id].filter(Boolean).join(' · ');

export function initPaths(cy,metrics) {
    const button=document.getElementById('pathOpen');
    if (!button) return ()=>{};
    const panel=buildPanel();
    (cy.container().closest('.map-container') || document.body).append(panel);
    const get=selector=>panel.querySelector(selector);
    const command=name=>get('[data-do="'+name+'"]');
    const form=get('form'), inputs=form.elements;
    const output=get('[data-output]'), status=get('[role=status]'), cards=get('[data-cards]');
    const compare=get('[data-compare]'), submit=get('[type=submit]');
    const layer=overlay(cy);
    const lists={via:[],excludeNodes:[],excludeEdges:[]};
    const nodes=new Map(), links=new Map(), pending=new Set(), edgeData=new Map();
    let worker,watchdog,version=0,graph,result,ready,selected=new Set(),timer;
    let active='start',dirty=false,updatedAt,stale=false;
    const picking=()=>!panel.hidden && output.hidden && !worker && Boolean(active);
    const deviceAt=id=>cy.getElementById(id);
    function choices() {
        nodes.clear();
        links.clear();
        for (const n of cy.nodes()) {
            const item=device(n);
            if (item) nodes.set(n.id(),item);
        }
        for (const edge of cy.edges()) {
            const d=edge.data();
            if (d.isCollapseProxy || !nodes.has(d.source) || !nodes.has(d.target)) continue;
            links.set(edge.id(),[nodes.get(d.source).name,d.srcIface,'↔',nodes.get(d.target).name,d.tgtIface,'#'+edge.id()].join(' '));
        }
        get('#pa-list').replaceChildren(...[...nodes.values()].map(n=>new Option(n.type || '',label(n))));
        get('#pa-links').replaceChildren(...[...links.values()].map(text=>new Option('',text)));
    }
    function resolve(value,edge=false) {
        const query=value.trim().toLowerCase();
        if (!query) return;
        const matching=edge ? [...links].filter(([id,name])=>[name,id].some(x=>x.toLowerCase()===query)).map(([id])=>id)
            : [...nodes.values()].filter(n=>[label(n),n.ip,n.name,n.id,...(n.ips || [])].some(v=>String(v ?? '').toLowerCase()===query)).map(n=>n.id);
        if (matching.length===1) return matching[0];
    }
    function chips(key) {
        get('[data-'+key+']').replaceChildren(...lists[key].map(id=>action((links.get(id) || nodes.get(id)?.name || id)+' ×',()=>{
            lists[key]=lists[key].filter(item=>item!==id);
            chips(key);
            clear();
        })));
    }
    function collect(key) {
        const field=inputs[key];
        if (!field.value.trim()) return true;
        const id=resolve(field.value,key==='excludeEdges');
        if (!id) {status.textContent=notFound();return false;}
        if (!lists[key].includes(id)) lists[key].push(id);
        field.value='';
        chips(key);
        return true;
    }
    function pick(node,field=active) {
        const n=nodes.get(node.id());
        if (!n || !field) return;
        clear();
        inputs[field].value=label(n);
        active=inputs.start.value ? inputs.end.value ? null : 'end' : 'start';
        cy.scratch('_pathPicking',picking());
    }
    function tap(event) {
        if (network.pick(event.target)) return;
        if (picking()) pick(event.target);
    }
    function open(node,field) {
        document.querySelector('#mapDeviceInspector:not([hidden]) #inspectorClose')?.click();
        if (panel.hidden) {
            panel.hidden=false;
            choices();
            ready=metrics.open?.();
            cy.on('tap','node',tap);
            cy.on('add remove move data',topology);
            metrics.changed=update;
            window.addEventListener('linkvision:map-filter-changed',filterChanged);
            if (!node) cy.nodes(':selected').filter(n=>nodes.has(n.id())).slice(0,2).forEach(n=>pick(n));
        }
        if (node) network.physical();
        if (node) pick(node,field);
        cy.scratch('_pathPicking',picking());
    }
    function cancel(message='') {
        ++version;
        clearTimeout(watchdog);
        worker?.terminate();
        worker=null;
        command('cancel').hidden=true;
        submit.disabled=false;
        status.textContent=message;
    }
    function clear() {
        cancel();
        result=graph=null;
        selected.clear();
        pending.clear();
        edgeData.clear();
        stale=dirty=false;
        output.hidden=true;
        cards.replaceChildren();
        compare.replaceChildren();
        compare.hidden=true;
        layer.clear();
        submit.textContent=tr('Найти пути','Find paths');
    }
    function filterChanged() {
        if (graph?.options.visible && (worker || result) && !get('[name=reveal]').checked) invalidate();
        else if (result) get('[data-hidden]').hidden=!result.paths.some((path,i)=>selected.has(i) &&
            path.steps.some(step=>!deviceAt(step.id).visible()));
    }
    function close() {
        if (panel.hidden) return;
        network.close();
        panel.hidden=true;
        cy.off('tap','node',tap);
        cy.off('add remove move data',topology);
        cy.removeScratch('_pathPicking');
        clearTimeout(timer);
        metrics.changed=null;
        window.removeEventListener('linkvision:map-filter-changed',filterChanged);
        metrics.close?.();
        clear();
        nodes.clear();
        links.clear();
        get('#pa-list').replaceChildren();
        get('#pa-links').replaceChildren();
        reset();
    }
    function reset() {
        form.reset();
        for (const key of Object.keys(lists)) { lists[key]=[]; chips(key); }
        active='start';
        get('[data-hint]').textContent=modes[inputs.mode.value][1];
    }
    function options() {
        if (!Object.keys(lists).every(collect)) return;
        const start=resolve(inputs.start.value), end=resolve(inputs.end.value);
        const ids=[start,...lists.via,end];
        if (!start || !end || ids.length!==new Set(ids).size) return;
        const o={start,end,mode:inputs.mode.value,k:Number(inputs.k.value),...lists,
            minimum:inputs.minimum.valueAsNumber*1e9 || null, maximum:inputs.maximum.value==='' ? null : inputs.maximum.valueAsNumber,
            maxHops:inputs.maxHops.valueAsNumber || null};
        for (const name of ['icmp','down','stale','strict','visible']) o[name]=inputs[name].checked;
        if (o.visible) get('[name=reveal]').checked=false;
        if (lists.via.some(id=>!nodes.has(id))) return;
        return structuredClone(o);
    }
    function draw() {
        if (!result || output.hidden) return;
        const checked=name=>get('[name='+name+']').checked;
        get('[data-hidden]').hidden=!layer.paint(result.paths,selected,{
            limits:checked('limits'),dim:checked('dim'),reveal:checked('reveal'),emphasis:get('[name=emphasis]').value
        });
    }
    function choose(index) {
        selected=new Set([index]);
        render();
    }
    function toggle(index) {
        if (!selected.delete(index)) selected.add(index);
        render();
    }
    function focus(id,index) {
        if (!selected.has(index)) choose(index);
        if (!layer.center(id,panel)) get('[data-hidden]').hidden=false;
    }
    function render(repaint=true,affected) {
        const paths=result.paths;
        const expanded=new Set([...cards.children].flatMap((el,i)=>el.querySelector('details').open ? [i] : []));
        const list=paths.map((path,i)=>{
            if (affected && !affected.has(i)) return cards.children[i];
            const row=card(path,i,paths,graph.options.mode,selected,choose,toggle,focus);
            row.querySelector('details').open=expanded.has(i);
            row.classList.toggle('pa-active',selected.has(i));
            return row;
        });
        if (affected) {
            for (const index of affected) cards.children[index].replaceWith(list[index]);
        } else cards.replaceChildren(...list);
        if (!compare.hidden) compare.replaceChildren(comparison(paths,[...selected].sort((a,b)=>a-b)));
        command('compare').disabled=selected.size<2;
        if (repaint) draw();
    }
    function run(event) {
        event?.preventDefault();
        clear();
        const o=options();
        if (!o) {status.textContent=notFound();return;}
        const token=version;
        cy.scratch('_pathPicking',false);
        submit.disabled=true;
        command('cancel').hidden=false;
        status.textContent=tr('Поиск…','Searching…');
        const fail=()=>version===token && cancel(tr('Ошибка вычисления. Повторите поиск.','Computation failed. Retry search.'));
        watchdog=setTimeout(()=>cancel(tr('Превышено время ожидания данных. Повторите поиск.','Data request timed out. Retry search.')),10000);
        Promise.resolve(ready).then(()=>{
            if (version!==token) return;
            clearTimeout(watchdog);
            const started=performance.now();
            graph=snapshot(cy,metrics.read,token,o);
            for (const edge of graph.edges) edgeData.set(edge.id,edge);
            if (o.visible) {
                graph.nodes=graph.nodes.filter(n=>deviceAt(n.id).visible());
                graph.edges=graph.edges.filter(e=>deviceAt(e.id).visible());
            }
            const prep=performance.now()-started;
            worker=new Worker(button.dataset.worker);
            const sent=performance.timeOrigin+performance.now();
            worker.onerror=fail;
            worker.onmessageerror=fail;
            worker.onmessage=({data})=>{
                if (data.version!==version) return;
                if (data.error) {cancel(data.error==='endpoints' ? notFound() : tr('Ошибка поиска','Search failed'));return;}
                cancel();
                result={...data,prep,transfer:data.received-sent};
                updatedAt=graph.at;
                submit.textContent=retry();
                const count=data.paths.length;
                status.textContent=data.incomplete ? tr('Лимит времени. Поиск неполный.','Time limit. Partial results.')
                    : !count ? tr('С заданными условиями пути не найдены.','No path satisfies these constraints.') : '';
                if (!count) return;
                output.hidden=false;
                get('[data-info]').textContent=tr('Найдено','Found')+' '+count+' · '+modes[o.mode][0]+' · '+new Date(graph.at).toLocaleTimeString()+
                    ' · '+tr('снимок','snapshot')+' '+Math.round(prep)+' ms · '+tr('поиск','search')+' '+Math.round(data.elapsed)+' ms';
                selected=new Set(data.paths.map((_,i)=>i));
                if (data.paths.some(p=>p.unknown || p.steps.some(e=>e.uncertain))) {
                    status.append(element('p',tr('Есть пробелы в мониторинге. Сравнение может быть неполным.','Monitoring gaps may limit comparison.')));
                }
                render();
                if (pending.size) {
                    update(pending);
                    pending.clear();
                }
                if (output.offsetTop>panel.clientHeight*.7) output.scrollIntoView({block:'start'});
            };
            watchdog=setTimeout(()=>cancel(tr('Превышен лимит времени. Поиск неполный.','Time limit. Search incomplete.')),6500);
            worker.postMessage(graph);
        }).catch(fail);
    }
    function update(ids) {
        network.update(ids);
        if (!graph || stale || !ids.size) return;
        dirty=true;
        if (!result) {
            for (const id of ids) pending.add(id);
            return;
        }
        const live=new Map();
        const affected=new Set();
        result.paths.forEach((p,index)=>{
            if (!p.steps.some(s=>ids.has(s.id) || ids.has(s.from) || ids.has(s.to))) return;
            const steps=p.steps.map(s=>{
                if (!ids.has(s.id)) return s;
                if (!live.has(s.id)) live.set(s.id,physical(deviceAt(s.id),metrics.read));
                return direction(live.get(s.id),s.from);
            });
            const devices=new Map(p.devices.map(n=>[n.id,ids.has(n.id) ? device(deviceAt(n.id)) : n]));
            const refreshed=describe(steps,devices);
            result.paths[index]={...refreshed,initialCost:p.initialCost ?? p.cost};
            affected.add(index);
        });
        status.textContent=(result.incomplete ? tr('Поиск неполный. ','Incomplete search. ') : '')+changed();
        if (affected.size) {
            updatedAt=Date.now();
            layer.refresh(result.paths,selected,get('[name=limits]').checked);
            render(false,affected);
        }
    }
    function topology({target:el,type}) {
        if (el.data('isCollapseProxy') || el.data('isGroup') || el.data('isShape')) return;
        if (type==='data') {
            if (!graph || stale) return;
            if (el.isEdge()) {
                const edge=edgeData.get(el.id());
                if (!edge) return;
                const {source,target,enabled,layout_speed_bps}=el.data();
                if (edge.source!==source || edge.target!==target) return invalidate();
                if (edge.enabled!==enabled || edge.nominal!==layout_speed_bps) {
                    edgeData.set(el.id(),physical(el,metrics.read));
                    update(new Set([el.id()]));
                }
                return;
            }
            if (el.isNode()) {
                const previous=nodes.get(el.id());
                if (!previous || (previous.enabled===el.data('monitoring_enabled') && previous.status===el.data('status'))) return;
                const n=device(el);
                if (!n) return invalidate();
                nodes.set(el.id(),n);
                if (previous.status!==n.status || previous.enabled!==n.enabled) update(new Set([n.id]));
            }
            return;
        }
        clearTimeout(timer);
        timer=setTimeout(()=>{choices();network.changed();},160);
        if (submit.disabled || result) invalidate();
    }
    function invalidate() {
        clear();
        stale=true;
        status.textContent=tr('Топология изменилась. Возможны новые пути. Повторите поиск.','Topology changed. Alternatives may exist. Run the search again.');
        submit.textContent=retry();
    }
    function download(csv) {
        const {at,options,version}=graph;
        const paths=result.paths.map((p,i)=>({...p,number:i+1,shared:overlap(p,result.paths.filter(q=>q!==p))}));
        const meta={version,at,updatedAt,options,modeLabel:modes[options.mode][0],mapId:window.currentMapId,analyzedAt:new Date(at).toISOString(),
            calculationMs:result.elapsed,preparationMs:result.prep,transferMs:result.transfer,incomplete:result.incomplete,dirty,notice:panel.querySelector('p').textContent};
        let content=JSON.stringify({...meta,paths},null,2);
        if (csv) {
            const rows=[['snapshot','path','summary','hop','from','from_id','link_id','to','to_id','capacity_bps','traffic_bps','free_bps','load_pct','stale','unknown','details']];
            paths.forEach(({steps,devices,...summary},i)=>steps.forEach((s,j)=>rows.push([JSON.stringify(meta),i+1,JSON.stringify(summary),j+1,devices[j].name,s.from,s.id,devices[j+1].name,s.to,s.speed,s.traffic,s.free,s.load,s.stale,s.unknown,JSON.stringify(s)])));
            const quote=v=>'"'+String(v ?? '').replace(/^[\s]*[=+@-]/,"'$&").replaceAll('"','""')+'"';
            content='\uFEFF'+rows.map(row=>row.map(quote).join(',')).join('\r\n');
        }
        const url=URL.createObjectURL(new Blob([content],{type:csv?'text/csv;charset=utf-8':'application/json'}));
        const a=element('a');
        a.href=url;
        a.download='paths-'+at+(csv?'.csv':'.json');
        a.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    function exportOverlay(container) {
        if (!result) return;
        if (!container) {
            layer.clear();
            return ()=>{if (result && !panel.hidden) draw();};
        }
        const label=element('label',tr('Включить подсветку путей','Include highlighted paths'));
        const check=element('input');
        check.type='checkbox';
        check.dataset.pathExport='';
        label.prepend(check);
        container.prepend(label);
    }
    const network=intelligence(cy,panel,layer,metrics,clear);
    cy.scratch('_routingExplorer',node=>{
        open(node,'start');
        network.exploreDevice(node);
    });
    const launch=()=>open();
    button.addEventListener('click',launch);
    cy.scratch('_pathMenu',node=>['start','end'].map((field,i)=>({
        icon:'fa-route',label:i ? tr('Назначение пути','Path destination') : tr('Источник пути','Path source'),action:()=>open(node,field)
    })));
    cy.scratch('_pathExport',exportOverlay);
    command('close').onclick=close;
    command('clear').onclick=()=>{clear();reset();cy.scratch('_pathPicking',true);};
    command('cancel').onclick=()=>cancel(tr('Поиск отменён','Search canceled'));
    command('swap').onclick=()=>{
        const {start,end}=inputs;
        [start.value,end.value]=[end.value,start.value];
        lists.via.reverse();
        chips('via');
        if (result || worker) form.requestSubmit();
    };
    command('fit').onclick=()=>{if(!layer.center(null,panel)) get('[data-hidden]').hidden=false;};
    command('all').onclick=()=>{selected=new Set(result.paths.map((_,i)=>i));render();};
    command('compare').onclick=()=>{compare.hidden=!compare.hidden;render(false);};
    command('csv').onclick=()=>download(true);
    command('json').onclick=()=>download(false);
    command('png').onclick=()=>document.getElementById('exportFullMap')?.click();
    form.onsubmit=run;
    form.oninput=event=>{
        if (graph || submit.disabled) clear();
        const key=event.target.name;
        if (Object.hasOwn(lists,key) && resolve(inputs[key].value,key==='excludeEdges')) collect(key);
        if (key==='mode') get('[data-hint]').textContent=modes[inputs.mode.value][1];
        if (key==='start' || key==='end') active=key==='start' ? 'end' : 'start';
    };
    form.onfocusin=e=>{
        if (['start','end'].includes(e.target.name)) {
            active=e.target.name;
            cy.scratch('_pathPicking',true);
        }
    };
    output.onchange=event=>{if (event.target.name) draw();};
    reset();
    return ()=>{
        close();
        network.destroy();
        cy.removeScratch('_routingExplorer');
        panel.remove();
        button.removeEventListener('click',launch);
        cy.removeScratch('_pathMenu');
        cy.removeScratch('_pathExport');
    };
}
