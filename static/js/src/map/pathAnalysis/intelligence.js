import {element as el,action,tr} from './panel.js';
import {physical as physicalLink,direction} from './snapshot.js';
import {rateLabel} from '../../modal/snmpPresentation.js';

const labels={
    no_route:['Маршрут отсутствует','No route'],route_limit:['Лимит маршрутов','Route limit'],
    no_match:['Совпадений нет','No match'],found:['Маршрут найден','Route found'],
    recursive_loop:['Цикл рекурсии','Recursive loop'],lookup:['Поиск маршрута','Route lookup'],
    insufficient:['Недостаточно данных','Insufficient data'],inactive:['Неактивный','Inactive'],
    unsupported:['Не поддерживается','Unsupported'],cancelled:['Отменено','Cancelled'],
    interrupted:['Прервано','Interrupted'],host_policy:['Политика сети','Network policy'],
    distance:['Дистанция','Distance'],full:['Полный сбор','Full collection'],fib:['Сбор FIB','Collect FIB'],
    blackhole:['Отбрасывание','Blackhole'],reject:['Отклонено','Reject'],ambiguous:['Неоднозначный сосед','Ambiguous neighbor'],
    partial:['Частичные данные','Partial data'],missing:['Нет снимка','No snapshot'],stale:['Устаревшие данные','Stale data'],
    timeout:['Тайм-аут','Timeout'],unknown_neighbor:['Сосед неизвестен','Unknown neighbor'],
    local:['Локальный адрес','Local address'],unresolved:['Не удалось разрешить Next Hop','Unresolved next hop'],
    clear:['Очистить','Clear'],secret:['Пароль или ключ','Password or key'],hop_limit:['Лимит переходов','Hop limit'],
    vrf:['VRF','VRF'],username:['Имя пользователя','Username'],parallel:['Параллельность','Concurrency'],
    capabilities:['Возможности','Capabilities'],light:['Обновить','Refresh'],probe:['Проверка подключения','Test connection'],
    rib:['Маршрутизация','Routing'],addresses:['IP-адреса','Addresses'],interfaces:['Интерфейсы','Interfaces'],
    vrfs:['VRF','VRF'],neighbors:['Соседи','Neighbors'],overview:['Обзор','Overview'],jobs:['Задания','Jobs'],
    settings:['Сбор данных','Collection'],search:['Поиск по карте','Map search'],
    connected:['Сеть назначения подключена','Connected destination network'],
    loop:['Петля','Loop'],branch_limit:['Лимит ветвей','Branch limit'],
    incomplete:['Неполные данные','Incomplete data'],
    done:['Готово','Done'],failed:['Ошибка','Failed'],running:['В работе','Running'],
    queued:['В очереди','Queued'],selected:['Выбран','Selected'],active:['Включён','Enabled'],
    empty:['Записей нет','No records'],device:['Устройство','Device'],destination:['Адрес назначения','Destination IP'],
    age:['Возраст, с','Age, s'],branches:['Ветвей','Branches'],hops:['Переходов','Hops'],protocol:['Протокол','Protocol'],
    prefix:['Префикс','Prefix'],interface:['Интерфейс','Interface'],kind:['Тип','Type'],metric:['Метрика','Metric'],
    family:['Семейство','Family'],ip:['Адрес','Address'],source:['Источник','Source'],
    time:['Снимок','Collected'],neighborsJob:['Обновить соседей','Refresh neighbors'],
    cancel:['Отменить','Cancel'],retry:['Повторить','Retry'],
    enabled:['Включить сбор','Enable collection'],platform:['Платформа','Platform'],
    port:['Порт','Port'],key:['Ключ SSH','SSH key'],
    limit:['Лимит записей','Record limit']
};
Object.assign(labels,{
    rib_only:['Выбор по RIB','RIB selection'],inferred_adjacency:['Соседи определены по адресам и портам','Neighbors inferred from IP and ports'],
    not_collected:['Нет снимка','No snapshot'],unconfirmed:['Не подтверждено','Unconfirmed'],
    unknown_vrf:['Неизвестная VRF','Unknown VRF'],
    unreachable:['Недостижимо','Unreachable'],
    depth_limit:['Предел рекурсии','Recursion limit'],
    time_limit:['Лимит времени','Time limit'],
    confidence:['Основание','Evidence'],
    targeted:['Точечный кеш','Targeted cache'],
    insufficient_data:['Недостаточно данных','Insufficient data'],stopped:['Остановлено','Stopped'],
    insufficient_routes:['Нет маршрутов','Insufficient routes'],vpn:['VPN','VPN'],
    snapshot:['Снимок','Snapshot'],peer:['Сосед','Peer'],
    refresh:['Обновить','Refresh'],controller:['Управление','Control'],
    progress:['Ход выполнения','Progress'],
    neighbor:['Сосед','Neighbor'],method:['Метод','Method'],
    scope:['Область','Scope'],
    ttl:['Срок действия','Lifetime'],global:['Глобально','Global'],
    recursive:['Рекурсивный','Recursive'],
    remote:['Удалённый','Remote'],via:['Следующий узел','Next hop'],
    interface_type:['Тип интерфейса','Interface type'],
    refreshJobs:['Список заданий','Jobs'],
    not_found:['Нет совпадений','No match'],local_address:['Локальный адрес','Local address'],
    paused:['Приостановлено','Paused'],active_branch:['Ветвь','Branch'],interface_ip:['Адрес интерфейса','Interface address'],
    family_id:['Семейство','Family'],
    dataset:['Таблица','Table'],query:['IP или префикс','IP or prefix'],
    state:['Состояние','State'],

    direct:['Подключённая сеть','Direct network'],
    down:['Недоступно','Down'],up:['Доступно','Up'],
    interface_name:['Название интерфейса','Interface name'],
    record_count:['Строк','Records'],
    VRF:['VRF','VRF'],lookupip:['Адрес','Address'],
    device_filter:['Выбор устройства','Device filter'],
});
const t=k=>Object.hasOwn(labels,k)?tr(...labels[k]):k;
const stamp=x=>x?new Date(1000*x).toLocaleString():'—';
const join=(...items)=>items.filter(x=>x!=null && x!=='').join(' · ');
const group=(...items)=>{
    const row=el('div',null,'pa-actions');
    row.append(...items);
    return row;
};
function control(parent,name,values,value='',label=t(name)){
    const wrap=el('label',label);
    const input=el(values?'select':'input',null,values?'form-select form-select-sm':'form-control form-control-sm');
    input.name=name;
    for(const [key,title] of values || []) input.add(new Option(title,key));
    if(value!=='') input.value=value;
    wrap.append(input);
    parent.append(wrap);
    return input;
}
function download(data,csv=false){
    const quote=v=>'"'+(/^[\s]*[=+@\-]/.test(v)?"'":"")+String(v??'').replaceAll('"','""')+'"';
    const body=csv?'\ufeff'+data.map(row=>row.map(quote).join(',')).join('\r\n'):JSON.stringify(data,null,2);
    const a=el('a');
    a.download=csv?'routes.csv':'forwarding.json';
    a.href=URL.createObjectURL(new Blob([body],{type:csv?'text/csv':'application/json'}));
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function table(parent,head,rows){
    const scroll=el('div',null,'ni-scroll'), grid=el('table');
    const line=grid.createTHead().insertRow();
    head.forEach(name=>{
        const cell=el('th');
        cell.scope='col';
        cell.append(name);
        line.append(cell);
    });
    const body=grid.createTBody();
    for(const row of rows){
        const r=body.insertRow();
        for(const value of row){
            const cell=r.insertCell();
            if(value instanceof Node) cell.append(value);
            else cell.textContent=typeof value==='object' && value?JSON.stringify(value):value??'—';
        }
    }
    if (!rows.length) parent.append(el('p',t('empty')));
    scroll.append(grid);
    parent.append(scroll);
}

export function intelligence(cy,panel,layer,metrics,clear){
    const form=panel.querySelector('form'), intro=panel.querySelector('p');
    const root=el('section',null,'ni');
    const dialog=el('dialog',null,'lv-path ni ni-wide');

    const tabs=group(), start=tr('Физический','Physical');
    intro.before(tabs);
    panel.append(root);
    root.hidden=true;
    let view='physical', request, explorer, result, entries=[];
    const url='/api/map/'+window.currentMapId+'/intelligence';
    const status=el('p'), out=el('div'), fields=el('form'), extras=el('details');
    fields.onsubmit=e=>{e.preventDefault(); analyze();};
    status.setAttribute('role','status');
    const source=control(fields,'device',[]);
    const vrf=control(fields,'vrf',null,'global');
    const dest=control(fields,'destination');
    dest.placeholder='192.0.2.1 / 2001:db8::1';
    dest.required=true;
    extras.append(el('summary',tr('Параметры анализа','Analysis options')));
    const mode=control(extras,'source',[['rib','RIB'],['fib','FIB']]);
    for(const [key,value,max] of [['age',3600,2592000],['hops',32,64],['branches',16,32]]){
        const input=control(extras,key,null,value);
        Object.assign(input,{type:'number',min:1,max});
    }
    const target=control(extras,'targeted',null,'',tr('Использовать точечный кеш','Use targeted cache'));
    target.type='checkbox';
    const submit=el('button',tr('Анализировать','Analyze'),'pa-primary');
    const cancel=action(t('cancel'),()=>{request?.abort();status.textContent=t('cancelled');});
    cancel.hidden=true;
    fields.append(extras,group(submit,cancel));
    root.append(fields,status,out);
    const collapse=action('−',()=>{
        const collapsed=panel.classList.toggle('ni-small');
        collapse.textContent=collapsed?'+':'−';
        collapse.setAttribute('aria-expanded',String(!collapsed));
    });
    collapse.setAttribute('aria-label',tr('Свернуть панель','Collapse panel'));
    panel.querySelector('header strong').after(collapse);
    const grip=el('div',null,'ni-grip');
    grip.onpointerdown=e=>grip.setPointerCapture(e.pointerId);
    grip.onpointermove=e=>{
        if(grip.hasPointerCapture(e.pointerId)){
            const w=panel.getBoundingClientRect().right-e.clientX;
            panel.style.setProperty('--ni-width',Math.min(700,Math.max(340,w))+'px');
        }
    };
    panel.append(grip);

    async function api(opts,post=false,signal){
        const response=await fetch(url+(post?'':'?'+new URLSearchParams(opts)),{
            method:post?'POST':'GET',signal,headers:post?{'Content-Type':'application/json',
            'X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content||''}:{},
            body:post?JSON.stringify(opts):undefined
        });
        if(response.status===409) throw Error(tr('Снимок обновился. Примените фильтры заново.','The snapshot changed. Reapply filters.'));
        if(!response.ok) throw Error(response.status===403?tr('Недостаточно прав','Permission denied'):
            tr('Проверьте параметры и доступность API','Check parameters and API availability'));
        return response.json();
    }
    let staleTimer;
    function reset(){
        clearTimeout(staleTimer);
        request?.abort();
        submit.disabled=false;
        cancel.hidden=true;
        result=null;
        for(const entry of entries) cy.getElementById(entry.id).union(entry.link).removeClass('pa-focus');
        entries=[];
        out.replaceChildren();
        status.textContent='';
        layer.clear();
    }
    function choose(id){
        reset();
        view=id;
        form.hidden=intro.hidden=id==='l3';
        root.hidden=!form.hidden;
        panel.classList.remove('ni-small');
        collapse.setAttribute('aria-expanded','true');
        collapse.textContent='−';
        cy.scratch('_pathPicking',id==='l3' || !form.elements.start.value);
        for(const btn of tabs.children) btn.setAttribute('aria-pressed',String(btn.dataset.mode===id));
    }
    function refresh(){
        const previous=source.value;
        source.replaceChildren();
        cy.nodes().forEach(node=>{
            const n=node.data();
            if(!n.isGroup && !n.isShape && !n.target_map_id && /^\d+$/.test(node.id()))
                source.add(new Option(join(n.name,n.ip,'#'+node.id()),node.id()));
        });
        source.value=[...source.options].some(o=>o.value===previous)?previous:source.options[0]?.value||'';
    }
    const physical=action(start,()=>choose('physical'));
    const l3=action('L3',()=>{
        clear();
        const selected=cy.nodes(':selected').filter(n=>/^\d+$/.test(n.id()));
        refresh();
        if(selected.length===1) source.value=selected[0].id();
        choose('l3');
    });
    physical.dataset.mode='physical';
    l3.dataset.mode='l3';
    tabs.append(physical,l3,action('Routing Explorer ↗',()=>{refresh();explore();}));
    physical.setAttribute('aria-pressed','true');
    fields.oninput=reset;
    function pick(node){
        if(view!=='l3') return false;
        if(result){
            const card=entries.find(item=>item.id===node.id());
            if(card){
                card.block.open=true;
                card.block.scrollIntoView({block:'nearest'});
                layer.center(node.id(),panel);
            }
        }else if([...source.options].some(o=>o.value===node.id())) source.value=node.id();
        return true;
    }
    function draw(index){
        const paths=[], selected=new Set();
        const groups=result.branches.filter((_,i)=>index<0 || i===index);
        const occurrences=new Map();
        for(const branch of result.branches){
            for(const link of new Set(branch.steps.map(step=>step.link).filter(Boolean))){
                occurrences.set(link,(occurrences.get(link)||0)+1);
            }
        }
        for(const branch of groups){
            const devices=[],steps=[];
            for(const s of branch.steps){
                devices.push({id:String(s.device)});
                if(s.link) steps.push({id:'link_'+s.link,forward:cy.getElementById('link_'+s.link).data('source')===String(s.device)});
            }
            selected.add(paths.length);
            paths.push({devices,steps,hops:devices.length-1});
        }
        for(const entry of entries) cy.getElementById(entry.id).union(entry.link).removeClass('pa-focus');
        layer.paint(paths,selected,{dim:dim.checked});
        out.querySelector('[data-list]').replaceChildren();
        entries=[];
        for(const branch of groups){
            const list=out.querySelector('[data-list]');
            list.append(el('strong',join(t(branch.status),branch.steps.length+' '+tr('узл.','nodes'))));
            branch.steps.forEach((step,i)=>{
                const block=el('details',null,'ni-hop');
                const node=cy.getElementById(String(step.device));
                const summary=el('summary');
                const r=step.chain[0];
                summary.append(el('strong',String(i+1).padStart(2,'0')+'　'+step.name),
                    el('small',join(step.vrf,r?.protocol,r?.prefix)),el('span',join(step.ip,step.interface)));
                block.append(summary,el('small',join(node.data('status'),step.link?'#'+step.link:'',step.peer)));
                if(step.link)block.append(el('small',tr('Сосед по адресам и физическим портам','Neighbor inferred from addresses and physical ports')));
                for(const item of step.chain){
                    const snap=result.snapshots[item.snapshot_id];
                    block.append(el('div',join(item.query+' → '+item.prefix,item.kind,item.hop.ip,item.hop.interface,
                        item.distance,item.metric,item.fib===true?'FIB':'RIB',snap?.source,stamp(snap?.at))));
                }
                if(step.link){
                    const uses=occurrences.get(step.link);
                    block.append(el('small',uses>1 ? join(tr('Общее соединение','Shared link'),uses+'/'+result.branches.length)
                        :tr('Отдельный участок','Distinct segment')));
                    const edge=cy.getElementById('link_'+step.link);
                    if(edge.length){
                        const s=direction(physicalLink(edge,metrics.read),String(step.device));
                        const rate=x=>x==null?'—':rateLabel(x,tr);
                        block.append(el('small',join(rate(s.speed),'TX '+rate(s.out.tx),'RX '+rate(s.into.rx),
                            s.load==null?'—':s.load.toFixed(1)+'%', '≈ '+rate(s.free))));
                    }
                }
                const focus=()=>layer.center(node.id(),panel);
                summary.onclick=focus;
                const link=step.link?cy.getElementById('link_'+step.link):cy.collection();
                summary.onmouseenter=()=>node.union(link).addClass('pa-focus');
                summary.onmouseleave=()=>node.union(link).removeClass('pa-focus');
                entries.push({id:node.id(),block,link});
                list.append(block);
            });
        }
    }
    const dim=control(out,'dim',null,'',tr('Приглушить фон','Dim background'));
    dim.type='checkbox';
    const dimLabel=dim.parentNode;
    async function runAnalysis(options,signal){
        // Retain the server ticket if the form closes during a POST.
        const {job}=await api({...options,op:'start'},true);
        const stop=()=>api({op:'stop',job},true).catch(()=>{});
        if(signal.aborted){stop();return;}
        signal.addEventListener('abort',stop,{once:true});
        try{
            for(let i=0;i<60 && !signal.aborted;i++){
                const state=await api({op:'result',job},true,signal);
                if(state.state==='done') return state.result;
                if(state.state!=='running') throw Error(t(state.state));
                await new Promise(resolve=>setTimeout(resolve,120));
            }
            stop();
            throw Error(t('timeout'));
        }finally{
            signal.removeEventListener('abort',stop);
        }
    }
    async function analyze(){
        if(!fields.reportValidity() || !source.value) return;
        reset();
        const task=request=new AbortController();
        submit.disabled=true;
        cancel.hidden=false;
        status.textContent=tr('Поиск…','Searching…');
        try{
            const args=Object.fromEntries(new FormData(fields));
            const data=await runAnalysis({...args,targeted:target.checked},task.signal);
            if(task.signal.aborted) return;
            result=data;
            const cutoff=Math.min(...Object.values(data.snapshots).map(s=>s.at+data.limits.age));
            if(Number.isFinite(cutoff)){
                staleTimer=setTimeout(()=>{
                    if(result===data) status.textContent=t('stale')+' · '+tr('Обновите снимки.','Refresh snapshots.');
                },Math.min(2147483647,Math.max(0,cutoff*1000-Date.now())));
            }
            status.textContent=join(data.source.toUpperCase(),data.destination,t('branches')+' '+data.branches.length,
                t(data.limit||''),stamp(data.at));
            if(data.warnings?.length) out.append(el('small',data.warnings.map(t).join(' · ')));
            if(!data.branches.length) status.textContent+= ' · '+t(data.limit||'insufficient');
            const select=control(out,'branch',[[-1,tr('Все ветви','All branches')],...data.branches.map((b,i)=>[i,join('#'+(i+1),t(b.status),b.steps.length)])],-1,t('branches'));
            select.onchange=dim.onchange=()=>draw(+select.value);
            const list=el('div');
            list.dataset.list='';
            out.append(group(action(tr('Показать путь','Fit path'),()=>layer.center(null,panel)),dimLabel),list,
                group(action('JSON',()=>download(data)),action('CSV',()=>download([['branch','status','device','vrf','destination','time','source','chain','limits'],
                    ...data.branches.flatMap((b,i)=>b.steps.map(s=>[i+1,b.status,s.name,s.vrf,data.destination,stamp(data.at),data.source,JSON.stringify(s.chain),JSON.stringify(data.limits)]))],true))));
            out.prepend(el('p',tr('Расчёт по снимкам. Хеширование ECMP, ACL, PBR, NAT и состояние L2 не учитываются.','Snapshot estimate. ECMP hashing, ACL, PBR, NAT and L2 state are outside this model.')));
            if(data.branches.length){
                draw(0);
                layer.center(null,panel);
            }
            if(data.branches.length) select.value='0';
        }catch(e){
            if(!task.signal.aborted) status.textContent=e.message;
        }finally{
            if(request===task){submit.disabled=false;cancel.hidden=true;}
        }
    }

    function exploreDevice(node){
        refresh();
        source.value=node.id();
        if(source.value) explore();
    }
    function explore(){
        if (!source.value) return;
        const picker=source.cloneNode(true);
        picker.value=source.value;
        picker.setAttribute('aria-label',t('device'));
        const title=el('strong','Routing Explorer');
        const head=el('header'), nav=group(), filters=group(), content=el('div',null,'ni-content');
        const note=el('div'),foot=group(), context=el('div');
        note.setAttribute('role','status');
        head.append(title,picker,action('×',()=>dialog.close()));
        dialog.replaceChildren(head,context,nav,filters,note,content,foot);
        panel.after(dialog);
        dialog.showModal();
        dialog.onclose=()=>{dialog.refreshJobs=null;explorer?.abort();dialog.replaceChildren();dialog.remove();};
        dialog.refreshJobs=()=>{if(tab==='jobs') load();};
        let tab='overview',offset=0,sort='prefix',desc=0,after=0,admin=false;
        const pages=new Map();
        const criteria={vrf:vrf.value||'global',scope:'device',dataset:'rib'};
        function input(key,options=null,initial=''){
            const storage=key==='ip' ? tab+key : key;
            const field=control(filters,key,options,criteria[storage]??initial);
            criteria[storage]=field.value;
            field.onchange=()=>{
                criteria[storage]=field.value;
                offset=after=0;
                if(key==='scope') load();
            };
            return field;
        }
        function switchTab(next){
            tab=next;
            offset=after=0;
            filters.replaceChildren();
            if(['rib','lookup'].includes(tab)){
                input('vrf');
                input('dataset',[['rib','RIB'],['fib','FIB']]);
            }
            if(tab==='rib'){
                for(const key of ['prefix','protocol','ip','interface','kind']) input(key);
                input('selected',[['',tr('Все','All')],['1',tr('Выбранные','Selected')],['0',tr('Неактивные','Inactive')]]);
                input('family',[['','IPv4/6'],['4','IPv4'],['6','IPv6']]);
            }
            if(tab==='search' || tab==='lookup') input(tab==='search'?'query':'ip',null,dest.value);
            if(tab==='jobs'){
                input('deviceFilter',[['',tr('Все устройства','All devices')],...[...picker.options].map(o=>[o.value,o.text])]);
            }
            if(tab==='jobs') input('state',[['',tr('Все','All')],...['queued','running','failed','partial','done','cancelled'].map(k=>[k,t(k)])]);
            if(tab==='settings') input('scope',[['device',t('device')],['type',tr('Тип устройства','Device type')],['global',tr('Глобально','Global')]]);
            if(filters.children.length) filters.append(action(tr('Применить','Apply'),()=>{offset=after=0; load();},'pa-primary'));
            nav.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.key===tab)));
            load();
        }
        for(const key of ['overview','interfaces','addresses','vrfs','rib','lookup','search','neighbors','jobs','settings']){
            const btn=action(t(key),()=>switchTab(key));
            btn.dataset.key=key;
            if(key==='settings') btn.hidden=true;
            nav.append(btn);
        }
        picker.onchange=()=>{
            source.value=picker.value;
            reset();
            admin=false;
            nav.lastChild.hidden=true;
            context.textContent='';
            switchTab('overview');
        };
        filters.onkeydown=e=>{
            if(e.key==='Enter'){
                e.preventDefault();
                offset=after=0;
                load();
            }
        };
        function perform(opts){
            explorer?.abort();
            const task=explorer=new AbortController();
            note.textContent=tr('Запрос…','Requesting…');
            api({device:picker.value,...opts},true,task.signal).then(data=>{
                if(task.signal.aborted) return;
                if(opts.op==='configure') switchTab('overview');
                else switchTab('jobs');
            }).catch(e=>{if(!task.signal.aborted)note.textContent=e.message;});
        }
        function collect(mode){
            const options={op:'collect',mode,vrf:criteria.vrf};
            if(mode==='lookup') criteria.lookupip=filters.querySelector('[name=ip]').value;
            if(mode==='lookup') options.target=criteria.lookupip??dest.value;
            return action(t(mode==='neighbors'?'neighborsJob':mode),()=>perform(options));
        }
        function jobs(rows){
            table(content,[t('device'),tr('Операция','Operation'),tr('Запуск','Start'),tr('Секунды','Seconds'),'%',tr('Состояние','State'),tr('Действия','Actions')],
                rows.map(row=>{
                    const device=row.device_id||picker.value;
                    const active=['queued','running'].includes(row.state);
                    const operation=active?'cancel':'retry';
                    const button=admin && (active || ['failed','partial','interrupted'].includes(row.state))?
                        action(t(operation),()=>perform({op:operation,device,job:row.id})):null;
                    return [cy.getElementById(String(device)).data('name')||device,join(t(row.options.mode),row.options.vrf,row.options.target),
                        stamp(row.created),Math.round((row.finished||Date.now()/1000)-row.created),row.progress,join(t(row.state),row.error),button];
                }));
        }
        function configuration(data){
            const edit=el('form',null,'ni-grid');
            const inputs={};
            for(const [key,value] of Object.entries(data.options)){
                if(key==='parallel' && criteria.scope!=='global') continue;
                const local=data.local[key];
                const values=key==='platform'?data.platforms.map(k=>[k,k]):typeof value==='boolean'?
                    [['true',tr('Да','Yes')],['false',tr('Нет','No')]]:null;
                const input=control(edit,key,values?[['',tr('Наследовать','Inherit')+' · '+value],...values]:null,
                    local===undefined?'':String(local),t(key)+(typeof value==='number'?' · '+value:''));
                input.placeholder=tr('Наследовать','Inherit')+' · '+value;
                if(typeof value==='number') {
                    input.type='number';
                    input.min=['interfaces','addresses','neighbors','vrfs','rib'].includes(key)?0:1;
                }
                input.title=join(t(key),data.origin[key]||tr('По умолчанию','Default'));
                input.autocomplete='off';
                inputs[key]=input;
            }
            const secret=control(edit,'secret',null,'',t('secret')+' · '+(data.origin.credential||'—'));
            secret.type='password';
            secret.autocomplete='new-password';
            const remove=control(edit,'remove',null,'',tr('Удалить локальный секрет','Remove local secret'));
            remove.type='checkbox';
            const save=el('button',tr('Сохранить','Save'),'pa-primary');
            edit.append(save);
            edit.onsubmit=e=>{
                e.preventDefault();
                const settings={secret:secret.value,clear_secret:remove.checked};
                for(const [key,input] of Object.entries(inputs)){
                    if(input.value==='') continue;
                    settings[key]=typeof data.options[key]==='boolean'?input.value==='true':input.type==='number'?input.valueAsNumber:input.value;
                }
                secret.value='';
                perform({op:'configure',settings,scope:criteria.scope});
            };
            content.append(el('p',tr('Порядок настроек — устройство, тип, глобальные. Интервалы задаются в минутах. Ноль отключает расписание. Тайм-аут в секундах.',
                'Device overrides type and global settings. Intervals in minutes, zero disables scheduling. Timeout in seconds.')),edit);
        }
        function routes(data){
            const rows=data.rows;
            const selected=new Map();
            const extra=el('details');
            extra.append(el('summary',tr('Столбцы','Columns')));
            const columns=['prefix','protocol','via','interface','distance','metric','kind','vrf','family','fib','source','time','selected'];
            const key='network.routes.columns.'+document.documentElement.lang;
            let prefs;
            try{prefs=JSON.parse(localStorage.getItem(key));}catch{}
            const saved=Array.isArray(prefs)?new Set(prefs):null;
            const checks=columns.map((k,i)=>{
                const input=control(extra,k,null,'',k==='via'?'Next Hop':t(k));
                input.type='checkbox';
                input.checked=saved?saved.has(k):i<7;
                input.onchange=()=>{
                    const cols=columns.filter((_,i)=>checks[i].checked);
                    try{localStorage.setItem(key,JSON.stringify(cols));}catch{}
                    render();
                };
                return input;
            });
            const host=el('div',null,'ni-content');
            const csv=action('CSV',()=>{
                const selectedRows=[...selected.values()];
                download([columns,...selectedRows.flatMap(r=>(r.hops.length?r.hops:[{}]).map(h=>values(r,h)))],true);
            });
            csv.disabled=true;
            const compact=action(tr('Плотность','Density'),()=>host.classList.toggle('ni-compact'));
            content.append(group(extra,compact,csv),host);
            function values(r,h){
                return [r.prefix,r.protocol,h.ip,h.interface,r.distance,r.metric,r.kind,data.snapshot.vrf,r.family,
                    r.fib??'?',data.snapshot.source,stamp(data.snapshot.collected),r.selected];
            }
            function render(){
                host.replaceChildren();
                const head=['✓'];
                const visible=[];
                checks.forEach((box,index)=>{
                    if(!box.checked) return;
                    const key=columns[index];
                    visible.push(index);
                    const label=key==='via'?'Next Hop':t(key);
                    head.push(['prefix','protocol','kind'].includes(key)?action(label+(sort===key?desc?' ↓':' ↑':''),
                        ()=>{desc=sort===key?1-desc:0;sort=key;offset=0;load();}):label);
                });
                table(host,head,rows.map(r=>{
                    const box=el('input');
                    box.type='checkbox';
                    box.checked=selected.has(r.id);
                    box.setAttribute('aria-label',r.prefix);
                    box.onchange=()=>{if(box.checked)selected.set(r.id,r);else selected.delete(r.id);csv.disabled=!selected.size;};
                    const vals=values(r,r.hops[0]||{});
                    const list=el('details');
                    list.append(el('summary',join(vals[2]||'—',r.hops.length>1?'+'+(r.hops.length-1):'')));
                    for(const hop of r.hops) list.append(el('div',join(hop.ip,hop.interface,hop.vrf,hop.state,hop.weight)));
                    vals[2]=list;
                    return [box,...visible.map(i=>vals[i])];
                }));
            }
            render();
        }
        async function load(){
            explorer?.abort();
            const task=explorer=new AbortController();
            const device=picker.value;
            const dataset=tab==='lookup'||tab==='rib'?criteria.dataset||'rib':tab;
            const params={op:tab,device,dataset,offset,sort,desc,after};
            if(tab==='rib'){
                if(!offset)pages.clear();
                const marker=pages.get(offset);
                if(marker) Object.assign(params,marker);
            }
            for(const input of filters.querySelectorAll('input,select')){
                if(input.value) params[input.name]=input.value;
            }
            content.replaceChildren();
            foot.replaceChildren(action(tr('Обновить экран','Refresh view'),load));
            note.textContent=tr('Загрузка…','Loading…');
            if((tab==='search'&&!params.query)||(tab==='lookup'&&!params.ip)){
                note.textContent=tr('Введите адрес для поиска','Enter an address to search');
                return;
            }
            try{
                const data=await api(params,false,task.signal);
                if(task.signal.aborted) return;
                const s=data.snapshot;
                note.textContent=join(t(data.state||''),s?.source,s?.vrf,s&&stamp(s.collected),s?.stale?t('stale'):'',s?.count);
                if(tab==='overview'){
                    admin=data.admin;
                    nav.lastChild.hidden=!admin;
                    context.textContent=join(data.device,data.platform,data.enabled?t('active'):tr('Сбор отключён','Collection disabled'));
                    if(admin){
                        foot.append(collect('probe'),collect('light'),collect('neighbors'));
                        const selected=cy.nodes(':selected').map(n=>n.id()).filter(id=>[...picker.options].some(o=>o.value===id));
                        if(selected.length>1 && selected.length<=100){
                            foot.append(action(tr('Обновить выделенные','Refresh selected')+' ('+selected.length+')',
                                ()=>perform({op:'batch',devices:selected,mode:'light'})));
                        }
                    }
                    table(content,[tr('Данные','Data'),'VRF',t('source'),t('time'),tr('Записи','Records'),tr('Состояние','State')],
                        data.datasets.map(item=>[t(item.dataset),item.vrf,item.source,stamp(item.collected),item.count,item.stale?t('stale'):t('done')]));
                    if(data.jobs.length) jobs(data.jobs.slice(0,3));
                }else if(tab==='jobs') jobs(data);
                else if(tab==='settings') configuration(data);
                else if(tab==='search'){
                    table(content,[t('device'),'VRF',t('prefix'),t('protocol'),'Next Hop',t('time')],
                        data.rows.flatMap(x=>x.routes.map(r=>[cy.getElementById(String(x.device)).data('name'),x.snapshot.vrf,r.prefix,r.protocol,
                            r.hops.map(h=>h.ip).join(', '),join(stamp(x.snapshot.collected),x.snapshot.stale?t('stale'):'')])));
                    if(data.after)foot.append(action('→',()=>{after=data.after;load();}));
                }else{
                    if(admin && tab==='lookup' && dataset==='rib') foot.append(collect('lookup'));
                    if(admin && tab==='rib') foot.append(collect(dataset==='fib'?'fib':'full'));
                    if(s && ['rib','lookup'].includes(tab)) routes(data);
                    else if(s){
                        const keys=[...new Set(data.rows.flatMap(row=>Object.keys(row)))];
                        table(content,keys.map(t),data.rows.map(row=>keys.map(k=>row[k])));
                    }
                    if(offset) foot.append(action('←',()=>{offset=Math.max(0,offset-50);load();}));
                    if(s && data.rows.length) foot.append(el('span',join(offset+1+'–'+(offset+data.rows.length),s.count)));
                    if(data.more) foot.append(action('→',()=>{
                        offset+=50;
                        if(data.cursor) pages.set(offset,{cursor:data.cursor,snapshot:s.id});
                        load();
                    }));
                }
            }catch(e){
                if(!task.signal.aborted) note.textContent=e.message;
            }
        }
        switchTab('overview');
    }
    function update(ids){
        if(!result || panel.hidden || !result.branches.length) return;
        if(!result.branches.some(b=>b.steps.some(s=>ids.has(String(s.device)) || ids.has('link_'+s.link)))) return;
        const opened=entries.map(e=>e.block.open);
        draw(Number(out.querySelector('[name=branch]').value));
        entries.forEach((e,i)=>{e.block.open=opened[i];});
    }
    function changed(){
        if(view!=='l3') return;
        refresh();
        if(result || submit.disabled){
            reset();
            status.textContent=tr('Топология изменилась. Повторите анализ.','Topology changed. Run again.');
        }
    }
    let refreshTimer;
    function onJob(job){
        if(panel.hidden) return;
        if(result && result.branches.some(b=>b.steps.some(s=>s.device===job.device)) && job.state==='done'){
            status.textContent=tr('Снимки обновились. Повторите анализ.','Snapshots changed. Analyze again.');
        }
        if(dialog.open){
            clearTimeout(refreshTimer);
            refreshTimer=setTimeout(()=>dialog.refreshJobs?.(),350);
        }
    }
    window.socket?.on('network_job',onJob);
    return {pick,exploreDevice,reset,changed,update,physical:()=>choose('physical'),close(){
        clearTimeout(refreshTimer);
        if(dialog.open)dialog.close();
        choose('physical');
    },destroy(){
        window.socket?.off('network_job',onJob);
        clearTimeout(staleTimer);
        request?.abort();
        explorer?.abort();
        dialog.remove();
    }};
}
