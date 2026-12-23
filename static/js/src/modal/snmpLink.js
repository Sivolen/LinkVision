import { stateLabel as describeState, rateLabel, renderStateTimeline, renderLiveMetrics } from './snmpPresentation.js';
import { publicErrorMessage } from '../i18n/i18n.js';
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
    const historyStatus = root.querySelector('[data-snmp-history-status]');
    const historyFilters = root.querySelector('[data-snmp-history-filters]');
    const accessNotice = root.querySelector('[data-snmp-access]');
    const accessText = root.querySelector('[data-snmp-access-text]');
    const autosaveNote = root.querySelector('[data-snmp-autosave]');
    const period = root.querySelector('[data-snmp-period]');
    const type = root.querySelector('[data-snmp-chart-type]');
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
    let readOnly = true;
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
    const endpointSections = () => [...endpoints.querySelectorAll('[data-side]')];
    const syncEndpoint = section => {
        const select = section.querySelector('select');
        const refresh = section.querySelector('[data-snmp-refresh]');
        const toggle = section.querySelector('input');
        const status = section.querySelector('[data-snmp-bound-port]');
        section.querySelector('[data-snmp-binding-controls]').hidden = readOnly;
        status.hidden = !readOnly;
        status.textContent = select.value ? select.selectedOptions[0]?.textContent : t('Интерфейс не выбран','No interface selected');
        select.disabled = readOnly || saving;
        refresh.disabled = readOnly || saving || refresh.dataset.busy === 'true';
        toggle.disabled = readOnly || saving || !select.value;
    };
    const syncAccess = () => {
        const message = window.dragLocked === true
            ? t('Карта заблокирована. Статистика доступна. Для настройки мониторинга закройте окно и разблокируйте карту значком замка на панели.', 'The map is locked. Statistics are available. To configure monitoring, close this dialog and unlock the map from the toolbar.')
            : window.canEditMap !== true
                ? t('У вас есть доступ к статистике. Для настройки мониторинга нужны права редактирования карты.', 'You can view statistics. Configuring monitoring requires map edit access.')
                : modal.dataset.viewOnly === 'true'
                    ? t('Режим просмотра. Для настройки мониторинга откройте редактирование связи.', 'View mode. Open the link editor to configure monitoring.') : '';
        readOnly = Boolean(message);
        accessNotice.hidden = !readOnly;
        autosaveNote.hidden = readOnly;
        accessText.textContent = message;
        endpointSections().forEach(syncEndpoint);
    };
    for (const option of period.options) option.textContent = option.value === '1' ? t('Последний час','Last hour') : option.value === '24' ? t('Последние 24 часа','Last 24 hours') : option.value === '168' ? t('Последние 7 дней','Last 7 days') : option.value === '720' ? t('Последние 30 дней','Last 30 days') : t('Произвольный период','Custom period');
    const renderHistory = async token => {
        const historyGeneration = ++historyRequest;
        lastHistoryRefresh=Date.now();
        charts.replaceChildren();
        const sections = endpointSections().filter(section => section.querySelector('select').value);
        historyFilters.hidden = !sections.length;
        historyStatus.textContent = sections.length ? '' : t('История появится после привязки интерфейса и первых опросов.', 'History appears after an interface is linked and polled.');
        for (const section of sections) {
            const select = section.querySelector('select');
            const end = period.value === 'custom' ? new Date(root.querySelector('[data-snmp-end]').value).getTime()/1000 : Date.now()/1000;
            const start = period.value === 'custom' ? new Date(root.querySelector('[data-snmp-start]').value).getTime()/1000 : end-Number(period.value)*3600;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
                historyStatus.textContent = t('Выберите начало и конец периода','Choose the start and end of the period');
                return;
            }
            try {
                const data = await fetchJson(`/api/interfaces/${select.value}/snmp/history?start=${start}&end=${end}&points=300&kind=${type.value==='states'?'states':'metrics'}`);
                if (token !== generation || historyGeneration !== historyRequest) return;
                const chart = document.createElement('div');
                const panel = document.createElement('section');
                panel.className = 'link-monitor-history-series';
                const title = document.createElement('strong');
                title.textContent = [section.querySelector('[data-snmp-device]').textContent, select.selectedOptions[0]?.textContent].filter(Boolean).join(' · ');
                panel.append(title,chart);
                charts.append(panel);
                if (!(type.value === 'states' ? data.segments : data.points).length) {
                    chart.textContent = t('За этот период данных нет.', 'No data for this period.');
                    chart.className = 'small text-muted';
                    continue;
                }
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
            } catch(error) {if(token===generation && historyGeneration===historyRequest) historyStatus.textContent=publicErrorMessage(error);}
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
                const badge = section.querySelector('[data-snmp-state]');
                badge.dataset.state = metrics.state;
                badge.textContent = selected ? stateLabel(metrics.state) : t('Не настроено','Not configured');
                section.querySelector('[data-snmp-rx]').textContent = rate(metrics.rx_bps);
                section.querySelector('[data-snmp-tx]').textContent = rate(metrics.tx_bps);
                section.querySelector('[data-snmp-rates]').hidden = metrics.rx_bps == null && metrics.tx_bps == null;
                section.querySelector('[data-snmp-details]').hidden = !selected;
                if (selected) renderLiveMetrics(section.querySelector('[data-live-metrics]'),metrics,t);
            }
            const signature=liveStates.join('|');
            const changed=lastLiveStates!==null && signature!==lastLiveStates;
            lastLiveStates=signature;
            if(root.classList?.contains('active') && period.value!=='custom'
                && (Date.now()-lastHistoryRefresh>=60000 || (type.value==='states' && changed)))renderHistory(token);
        } catch(error) {if(token===generation && liveToken===liveRequest) status.textContent=publicErrorMessage(error);}
        if(token===generation && liveToken===liveRequest) timer=setTimeout(()=>updateLive(token),5000);
    };
    modal.addEventListener('show.bs.modal',async () => {
        clearTimeout(timer);
        const token=++generation;
        lastLiveStates=null;
        lastHistoryRefresh=0;
        saving=false;
        savedEndpoints={};
        linkId=document.getElementById('link_id').value.replace(/^link_/,'');
        endpoints.replaceChildren(); charts.replaceChildren(); status.textContent=''; historyStatus.textContent='';
        historyFilters.hidden=true;
        syncAccess();
        root.hidden=!linkId;
        if (monitoringTab) {
            monitoringTab.hidden=!linkId;
            const selected=linkId && modal.dataset.viewOnly === 'true' ? monitoringTab : generalTab;
            if(selected) bootstrap.Tab.getOrCreateInstance(selected).show();
        }
        if (!linkId) return;
        period.disabled = false;
        type.disabled = false;
        // History filters are read-only queries, including a custom date range.
        for(const input of root.querySelectorAll('[data-snmp-custom-period] input')) input.disabled=false;
        try {
            const data=await fetchJson(`/api/links/${linkId}/snmp`);
            if(token!==generation)return;
            savedEndpoints=data.endpoints;
            const sides=[['source',document.getElementById('link_source').value],['target',document.getElementById('link_target').value]];
            for (const [side,deviceId] of sides) {
                const inventory=await fetchJson(`/api/devices/${deviceId}/snmp/interfaces`);
                if(token!==generation) return;
                const section=document.createElement('section');section.dataset.side=side;section.className='link-monitor-card';
                const heading=document.createElement('header');heading.className='link-monitor-endpoint-heading';
                const title=document.createElement('div');
                const sideName=document.createElement('small');sideName.textContent=side==='source'?t('Источник','Source'):t('Назначение','Target');
                const device=document.createElement('strong');device.dataset.snmpDevice='';
                device.textContent=data.endpoints[side]?.device_name ||
                    document.getElementById(side==='source'?'link_src_device_name':'link_tgt_device_name')?.textContent || deviceId;
                title.append(sideName,device);
                const badge=document.createElement('span');badge.className='link-monitor-state';badge.dataset.snmpState='';
                badge.textContent=t('Загрузка…','Loading…');heading.append(title,badge);
                const port=document.createElement('p');port.className='link-monitor-bound-port';port.dataset.snmpBoundPort='';

                const controls=document.createElement('div');controls.dataset.snmpBindingControls='';
                const label=document.createElement('label');label.className='form-label';label.textContent=t('Интерфейс','Interface');
                const select=document.createElement('select');select.className='form-select form-select-sm';select.add(new Option(t('Выберите интерфейс','Choose interface'),''));
                for (const row of inventory.interfaces.filter(row=>row.active || row.id===data.endpoints[side]?.interface_id)) select.add(new Option(`${row.name || row.description}${row.details.lag?.is_aggregate ? ' · LAG' : ''}`,String(row.id)));
                select.value=String(data.endpoints[side]?.interface_id || '');
                const actions=document.createElement('div');actions.className='link-monitor-actions';
                const refresh=document.createElement('button');refresh.type='button';refresh.className='btn btn-outline-secondary btn-sm';refresh.dataset.snmpRefresh='';
                refresh.textContent=t('Обновить интерфейсы','Refresh interfaces');

                const enabled=document.createElement('input');enabled.type='checkbox';enabled.className='form-check-input';enabled.checked=!!data.endpoints[side]?.enabled;
                const toggle=document.createElement('label');toggle.className='form-check form-switch';toggle.append(enabled,document.createTextNode(t('Контролировать','Monitor')));
                const rates=document.createElement('div');rates.className='link-monitor-rates';rates.dataset.snmpRates='';rates.hidden=true;
                for (const [direction, caption] of [['rx','RX'],['tx','TX']]) {
                    const item=document.createElement('div');
                    const label=document.createElement('small');label.textContent=caption;
                    const rate=document.createElement('strong');rate.setAttribute(`data-snmp-${direction}`,'');
                    item.append(label,rate);rates.append(item);
                }
                const output=document.createElement('dl');output.dataset.liveMetrics='';
                const members=document.createElement('details'); members.hidden=true; members.className='mt-2'; members.dataset.lagMembers='';
                members.innerHTML='<summary></summary><div></div>';
                const details=document.createElement('details');details.dataset.snmpDetails='';details.className='link-monitor-details';details.hidden=true;
                const detailsTitle=document.createElement('summary');detailsTitle.textContent=t('Подробности интерфейса','Interface details');
                details.append(detailsTitle,output,members);
                refresh.addEventListener('click',async()=>{
                    if(readOnly || saving)return;
                    const selected=select.value;
                    refresh.dataset.busy='true';
                    refresh.disabled=true;refresh.textContent=t('Загрузка…','Loading…');
                    try{
                        const fresh=await fetchJson(`/api/devices/${deviceId}/snmp/interfaces`,{method:'POST'});
                        if(token!==generation)return;
                        select.replaceChildren(new Option(t('Выберите интерфейс','Choose interface'),''));
                        for(const row of fresh.interfaces.filter(row=>row.active || String(row.id)===selected))select.add(new Option(row.name || row.description,String(row.id)));
                        select.value=selected;
                        status.textContent=fresh.interfaces.length?t('Интерфейсы обновлены. Выберите порт.','Interfaces refreshed. Select a port.'):t('Устройство не вернуло интерфейсы. Проверьте SNMP-доступ.','No interfaces returned. Check SNMP access.');
                    }catch(error){if(token===generation)status.textContent=publicErrorMessage(error);}
                    finally{if(token===generation){delete refresh.dataset.busy;refresh.textContent=t('Обновить интерфейсы','Refresh interfaces');syncEndpoint(section);}}
                });
                label.append(select);actions.append(refresh,toggle);controls.append(label,actions);
                section.append(heading,port,controls,rates,details);endpoints.append(section);
                syncEndpoint(section);
                enabled.addEventListener('change',saveMonitoring);
                select.addEventListener('change',()=>{ if(!select.value)enabled.checked=false; syncEndpoint(section); renderHistory(generation); saveMonitoring(); });
            }
            updateLive(token);
            if(root.classList?.contains('active')) renderHistory(token);
        } catch(error) {if(token===generation) status.textContent=publicErrorMessage(error);}
    });
    modal.addEventListener('hidden.bs.modal',()=>{generation++;clearTimeout(timer);});
    window.addEventListener?.('linkvision:drag-lock-changed',syncAccess);
    window.addEventListener?.('linkvision:edit-permission-changed',syncAccess);
    monitoringTab?.addEventListener('shown.bs.tab',()=>{if(linkId) renderHistory(generation);});
    period.addEventListener('change',()=>{
        root.querySelector('[data-snmp-custom-period]').hidden = period.value !== 'custom';
        if (period.value !== 'custom') renderHistory(generation);
    });
    root.querySelector('[data-snmp-apply-period]').addEventListener('click',()=>renderHistory(generation));
    type.addEventListener('change',()=>renderHistory(generation));
    async function saveMonitoring(){
        if(saving || readOnly || !linkId)return;
        const token=generation;
        const data={};
        for(const section of endpoints.querySelectorAll('[data-side]')) {
            const selected=section.querySelector('select').value;
            const enabled=section.querySelector('input').checked;
            if(!selected && enabled) {status.textContent=t('Выберите интерфейс','Choose interface');return;}
            data[section.dataset.side]={interface_id:selected?Number(selected):null,enabled};
        }
        saving=true;
        endpointSections().forEach(syncEndpoint);
        status.textContent=t('Сохранение мониторинга…','Saving monitoring…');
        try {
            const result=await fetchJson(`/api/links/${linkId}/snmp`,{method:'PUT',body:JSON.stringify(data)});
            if(token===generation)savedEndpoints=result.endpoints;
            if(token===generation) {status.textContent=t('Мониторинг сохранён','Monitoring saved');clearTimeout(timer);updateLive(token);}
        } catch(error) {
            if(token===generation){
                status.textContent=publicErrorMessage(error);
                for(const section of endpoints.querySelectorAll('[data-side]')){
                    const previous=savedEndpoints[section.dataset.side];
                    section.querySelector('select').value=String(previous?.interface_id || '');
                    section.querySelector('input').checked=!!previous?.enabled;
                }
                if(root.classList?.contains('active')) renderHistory(token);
            }
        }
        finally {if(token===generation){saving=false;endpointSections().forEach(syncEndpoint);}}
    }
}
