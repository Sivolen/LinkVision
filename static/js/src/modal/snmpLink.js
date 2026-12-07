import { stateLabel as describeState, rateLabel, renderStateTimeline, renderLiveMetrics } from './snmpPresentation.js';
import { metricHistoryItems } from './snmpHistory.js';
import { renderMetricChart, renderTrafficChart } from './quality.js';

export function initLinkSnmp() {
    const modal = document.getElementById('linkModal');
    const root = document.getElementById('linkSnmpSection');
    if (!root || root.dataset.initialized) return;
    root.dataset.initialized = 'true';
    const monitoringTab = document.getElementById('linkMonitoringTab');
    const generalTab = document.getElementById('linkGeneralTab');
    const endpoints = root.querySelector('[data-snmp-endpoints]');
    const status = root.querySelector('[data-snmp-status]');
    const charts = root.querySelector('[data-snmp-charts]');
    const period = root.querySelector('[data-snmp-period]');
    const type = root.querySelector('[data-snmp-chart-type]');
    const save = root.querySelector('[data-snmp-save]');
    const en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    let generation = 0;
    let linkId = null;
    let timer = null;
    let historyRequest = 0;
    let liveRequest = 0;
    let lastHistoryRefresh = 0;
    let lastLiveStates = null;
    let saving = false;
    let savedEndpoints = {};
    const fetchJson = async (url,options={}) => {
        const response = await fetch(url,{...options,headers:{'Content-Type':'application/json','X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || ''}});
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || t('Ошибка запроса','Request failed'));
        return body;
    };
    const rate = value => rateLabel(value,t);
    const stateLabel = state => describeState(state,t);
    const chartTitle = () => ({traffic:t('Входящий и исходящий трафик','Incoming and outgoing traffic'),utilization:t('Загрузка интерфейса','Interface utilization'),errors:t('Ошибки','Errors'),discards:t('Отброшенные пакеты','Discards')})[type.value];
    for (const option of period.options) option.textContent = option.value === '1' ? t('Последний час','Last hour') : option.value === '24' ? t('Последние 24 часа','Last 24 hours') : option.value === '168' ? t('Последние 7 дней','Last 7 days') : option.value === '720' ? t('Последние 30 дней','Last 30 days') : t('Произвольный период','Custom period');
    const renderHistory = async token => {
        const historyGeneration = ++historyRequest;
        lastHistoryRefresh=Date.now();
        charts.replaceChildren();
        status.textContent='';
        for (const section of endpoints.querySelectorAll('[data-side]')) {
            const select = section.querySelector('select');
            if (!select.value) continue;
            const end = period.value === 'custom' ? new Date(root.querySelector('[data-snmp-end]').value).getTime()/1000 : Date.now()/1000;
            const start = period.value === 'custom' ? new Date(root.querySelector('[data-snmp-start]').value).getTime()/1000 : end-Number(period.value)*3600;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
                status.textContent = t('Выберите начало и конец периода','Choose the start and end of the period');
                return;
            }
            try {
                const data = await fetchJson(`/api/interfaces/${select.value}/snmp/history?start=${start}&end=${end}&points=300&kind=${type.value==='states'?'states':'metrics'}`);
                if (token !== generation || historyGeneration !== historyRequest) return;
                const chart = document.createElement('div');
                const title = document.createElement('strong');
                title.textContent = select.selectedOptions[0]?.textContent || '';
                charts.append(title,chart);
                if(type.value==='states'){renderStateTimeline(chart,data,t);continue;}
                const fields = type.value === 'traffic' ? ['rx_bps','tx_bps'] : type.value === 'utilization' ? ['rx_percent','tx_percent'] : type.value === 'errors' ? ['in_errors','out_errors'] : ['in_discards','out_discards'];
                const items=metricHistoryItems(data.points,fields,type.value,(data.poll_interval || 60)*3000);
                const series=[];
                fields.forEach((field,index) => {
                    series.push({key:`v${index}`,label:`${index===0?'RX':'TX'} ${type.value==='errors'||type.value==='discards'?'Σ':t('среднее','avg')}`});
                    if (type.value==='traffic' || type.value==='utilization') series.push({key:`peak${index}`,label:`${index===0?'RX':'TX'} ${t('пик','max')}`});
                });
                let suffix = type.value==='utilization'?' %':'';
                if (type.value === 'traffic') {
                    const peak = Math.max(0,...items.flatMap(item => fields.flatMap((_,index) => [item[`v${index}`],item[`peak${index}`]])).filter(value => value != null));
                    const divisor = peak >= 1e9 ? 1e9 : peak >= 1e6 ? 1e6 : peak >= 1e3 ? 1e3 : 1;
                    suffix = divisor === 1e9 ? t(' Гбит/с',' Gbps') : divisor === 1e6 ? t(' Мбит/с',' Mbps') : divisor === 1e3 ? t(' Кбит/с',' Kbps') : t(' бит/с',' bps');
                    for (const item of items) for (const entry of series) if (item[entry.key] != null) item[entry.key] /= divisor;
                }
                if(type.value==='traffic'){
                    renderTrafficChart(chart,items,chartTitle(),suffix);
                    const table=document.createElement('table');table.className='snmp-traffic-summary';
                    const header=document.createElement('tr');
                    for(const name of ['',t('Среднее','Average'),t('Максимум','Maximum')]){const cell=document.createElement('th');cell.textContent=name;header.append(cell);}table.append(header);
                    fields.forEach((field,index)=>{
                        const valid=data.points.map(point=>point.metrics[field]).filter(metric=>metric?.count>0);
                        const count=valid.reduce((sum,metric)=>sum+metric.count,0);
                        const average=count?valid.reduce((sum,metric)=>sum+metric.avg*metric.count,0)/count:null;
                        const maximum=valid.length?Math.max(...valid.map(metric=>metric.max)):null;
                        const row=document.createElement('tr');
                        for(const text of [index===0?'RX':'TX',rate(average),rate(maximum)]){const cell=document.createElement('td');cell.textContent=text;row.append(cell);}table.append(row);
                    });chart.append(table);
                }else renderMetricChart(chart,items,series,chartTitle(),suffix,1);
            } catch(error) {if(token===generation) status.textContent=error.message;}
        }
    };
    const updateLive = async token => {
        const liveToken = ++liveRequest;
        try {
            const data = await fetchJson(`/api/links/${linkId}/snmp`);
            if (token!==generation || liveToken!==liveRequest) return;
            const liveStates=[];
            for (const section of endpoints.querySelectorAll('[data-side]')) {
                const side=data.endpoints[section.dataset.side];
                const selected=section.querySelector('select').value;
                let metrics=selected ? (side?.metrics || {state:'initializing'}) : {state:'monitoring_disabled'};
                if (selected && Number(selected)!==side?.interface_id) {
                    const value=await fetchJson(`/api/interfaces/${selected}/snmp/monitor`);
                    if (token!==generation || liveToken!==liveRequest || section.querySelector('select').value!==selected) continue;
                    metrics=value.metrics;
                }
                liveStates.push(`${section.dataset.side}:${selected}:${metrics.state}`);
                const members=section.querySelector('[data-lag-members]');
                const lag=metrics.lag;
                members.hidden=!lag;
                if (lag) {
                    const source=metrics.source==='members'?t('расчёт по участникам','derived from members'):t('счётчики агрегата','aggregate counters');
                    members.querySelector('summary').textContent=`LAG · ${lag.active_members ?? 'N/A'}/${lag.total_members} · ${rate(lag.effective_speed_bps)} · ${source}`;
                    const list=members.querySelector('div');list.replaceChildren();
                    for (const member of lag.members) {
                        const row=document.createElement('div');row.className='small mt-1';
                        const forwarding=member.forwarding===null?t('нет актуальных данных','no current data'):member.forwarding?t('передаёт','forwarding'):t('не передаёт','not forwarding');
                        row.textContent=`${member.name} · ${stateLabel(member.state)} · ${forwarding} · ${rate(member.speed_bps)}`;
                        list.append(row);
                    }
                }
                renderLiveMetrics(section.querySelector('[data-live-metrics]'),metrics,t);
            }
            const signature=liveStates.join('|');
            const changed=lastLiveStates!==null && signature!==lastLiveStates;
            lastLiveStates=signature;
            if(root.classList?.contains('active') && period.value!=='custom'
                && (Date.now()-lastHistoryRefresh>=60000 || (type.value==='states' && changed)))renderHistory(token);
        } catch(error) {if(token===generation && liveToken===liveRequest) status.textContent=error.message;}
        if(token===generation && liveToken===liveRequest) timer=setTimeout(()=>updateLive(token),5000);
    };
    modal.addEventListener('show.bs.modal',async () => {
        clearTimeout(timer);
        const token=++generation;
        lastLiveStates=null;
        lastHistoryRefresh=0;
        linkId=document.getElementById('link_id').value.replace(/^link_/,'');
        endpoints.replaceChildren(); charts.replaceChildren(); status.textContent='';
        root.hidden=!linkId;
        if (monitoringTab) {
            monitoringTab.hidden=!linkId;
            const selected=linkId && modal.dataset.viewOnly === 'true' ? monitoringTab : generalTab;
            if(selected) bootstrap.Tab.getOrCreateInstance(selected).show();
        }
        if (!linkId) return;
        const readOnly = window.canEditMap !== true || window.dragLocked === true || modal.dataset.viewOnly === 'true';
        save.hidden = readOnly;
        period.disabled = false;
        type.disabled = false;
        // History filters are read-only queries, including a custom date range.
        for(const input of root.querySelectorAll('[data-snmp-custom-period] input')) input.disabled=false;
        save.disabled=true;
        try {
            const data=await fetchJson(`/api/links/${linkId}/snmp`);
            if(token!==generation)return;
            savedEndpoints=data.endpoints;
            const sides=[['source',document.getElementById('link_source').value],['target',document.getElementById('link_target').value]];
            for (const [side,deviceId] of sides) {
                const inventory=await fetchJson(`/api/devices/${deviceId}/snmp/interfaces`);
                if(token!==generation) return;
                const section=document.createElement('div');section.dataset.side=side;
                const label=document.createElement('label');label.className='form-label d-block mt-2';label.textContent=(side==='source'?t('Исходный интерфейс','Source interface'):t('Удалённый интерфейс','Target interface'))+(data.endpoints[side]?.device_name?' · '+data.endpoints[side].device_name:'');
                const select=document.createElement('select');select.disabled=readOnly;select.className='form-select form-select-sm';select.add(new Option(t('Выберите интерфейс','Choose interface'),''));
                for (const row of inventory.interfaces.filter(row=>row.active || row.id===data.endpoints[side]?.interface_id)) select.add(new Option(`${row.name || row.description}${row.details.lag?.is_aggregate ? ' · LAG' : ''}`,String(row.id)));
                select.value=String(data.endpoints[side]?.interface_id || '');
                const hint=document.createElement('p');hint.className='small text-muted mt-1';
                const refresh=document.createElement('button');refresh.type='button';refresh.className='btn btn-outline-secondary btn-sm mt-1';refresh.disabled=readOnly;
                refresh.textContent=t('Обновить интерфейсы','Refresh interfaces');

                const enabled=document.createElement('input');enabled.type='checkbox';enabled.className='form-check-input me-2';enabled.checked=!!data.endpoints[side]?.enabled;enabled.disabled=readOnly;
                const toggle=document.createElement('label');toggle.className='form-check-label';toggle.append(enabled,document.createTextNode(t('Контролировать','Monitor')));
                const output=document.createElement('dl');output.dataset.liveMetrics='';
                const members=document.createElement('details'); members.hidden=true; members.className='mt-2'; members.dataset.lagMembers='';
                members.innerHTML='<summary></summary><div></div>';
                const guide=()=>{
                    enabled.disabled=readOnly || !select.value;
                    hint.textContent=select.value
                        ? t('Изменения мониторинга сохраняются автоматически. Скорость появится после двух успешных опросов.','Monitoring changes save automatically. Traffic rates appear after two successful polls.')
                        : t('Сначала получите список интерфейсов, выберите реальный порт и включите «Контролировать».','Refresh the interface list, select a real port, then enable Monitor.');
                };
                refresh.addEventListener('click',async()=>{
                    const selected=select.value;
                    refresh.disabled=true;refresh.textContent=t('Загрузка…','Loading…');
                    try{
                        const fresh=await fetchJson(`/api/devices/${deviceId}/snmp/interfaces`,{method:'POST'});
                        if(token!==generation)return;
                        select.replaceChildren(new Option(t('Выберите интерфейс','Choose interface'),''));
                        for(const row of fresh.interfaces.filter(row=>row.active || String(row.id)===selected))select.add(new Option(row.name || row.description,String(row.id)));
                        select.value=selected;
                        guide();
                        status.textContent=fresh.interfaces.length?t('Интерфейсы обновлены. Выберите порт.','Interfaces refreshed. Select a port.'):t('Устройство не вернуло интерфейсы. Проверьте SNMP-доступ.','No interfaces returned. Check SNMP access.');
                    }catch(error){if(token===generation)status.textContent=error.message;}
                    finally{if(token===generation){refresh.disabled=readOnly;refresh.textContent=t('Обновить интерфейсы','Refresh interfaces');}}
                });
                guide();
                label.append(select);section.append(label,refresh,hint,toggle,output,members);endpoints.append(section);
                enabled.addEventListener('change',()=>save.click());
                select.addEventListener('change',()=>{ if(!select.value)enabled.checked=false; guide(); clearTimeout(timer); updateLive(generation); renderHistory(generation); save.click(); });
            }
            save.disabled=readOnly;
            updateLive(token);
            if(root.classList?.contains('active')) renderHistory(token);
        } catch(error) {if(token===generation) status.textContent=error.message;}
    });
    modal.addEventListener('hidden.bs.modal',()=>{generation++;clearTimeout(timer);});
    monitoringTab?.addEventListener('shown.bs.tab',()=>{if(linkId) renderHistory(generation);});
    period.addEventListener('change',()=>{
        root.querySelector('[data-snmp-custom-period]').hidden = period.value !== 'custom';
        if (period.value !== 'custom') renderHistory(generation);
    });
    root.querySelector('[data-snmp-apply-period]').addEventListener('click',()=>renderHistory(generation));
    type.addEventListener('change',()=>renderHistory(generation));
    save.addEventListener('click',async()=>{
        if(saving)return;
        const token=generation;
        const data={};
        for(const section of endpoints.querySelectorAll('[data-side]')) {
            const selected=section.querySelector('select').value;
            const enabled=section.querySelector('input').checked;
            if(!selected && enabled) {status.textContent=t('Выберите интерфейс','Choose interface');return;}
            data[section.dataset.side]={interface_id:selected?Number(selected):null,enabled};
        }
        saving=true;save.disabled=true;
        const controls=[...endpoints.querySelectorAll('select,input,button')];
        const disabled=controls.map(input=>input.disabled);
        controls.forEach(input=>input.disabled=true);
        status.textContent=t('Сохранение мониторинга…','Saving monitoring…');
        try {
            const result=await fetchJson(`/api/links/${linkId}/snmp`,{method:'PUT',body:JSON.stringify(data)});
            if(token===generation)savedEndpoints=result.endpoints;
            if(token===generation) {status.textContent=t('Мониторинг сохранён','Monitoring saved');clearTimeout(timer);updateLive(token);}
        } catch(error) {
            if(token===generation){
                status.textContent=error.message;
                for(const section of endpoints.querySelectorAll('[data-side]')){
                    const previous=savedEndpoints[section.dataset.side];
                    section.querySelector('select').value=String(previous?.interface_id || '');
                    section.querySelector('input').checked=!!previous?.enabled;
                }
            }
        }
        finally {saving=false;if(token===generation){save.disabled=false;controls.forEach((input,index)=>input.disabled=disabled[index]);}}
    });
}
