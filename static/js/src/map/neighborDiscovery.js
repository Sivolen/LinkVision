import { publicErrorMessage } from '../i18n/i18n.js';
import { createTopologyFlow } from './discoveryTopology.js';
import { discoveryReason } from './discoveryReasons.js';
import { getCy } from './core.js';
import { addLinkToGraph } from './elements.js';
import { refreshLayers } from './layers.js';

export function initNeighborDiscovery(mapId) {
    const root = document.getElementById('inspectorDiscovery');
    if (!root) return () => {};
    const controller = new AbortController();
    const listenerOptions = {signal:controller.signal};
    const results = root.querySelector('[data-discovery-results]');
    const status = root.querySelector('[role="status"]');
    const start = root.querySelector('[data-discovery-start]');
    const cancel = root.querySelector('[data-discovery-cancel]');
    const create = root.querySelector('[data-discovery-create]');
    const modal = document.getElementById('discoveryConfirmModal');
    const topology=createTopologyFlow(mapId,modal,status,source=>{
        if(source!=null && Number(source)!==Number(deviceId))return;
        const node=getCy()?.getElementById(String(deviceId));
        if(node?.length)window.dispatchEvent(new CustomEvent('linkvision:inspect-device',{detail:{node,tab:'links'}}));
        else refresh(generation);
    });
    if(create)create.textContent=document.documentElement.lang.startsWith('en')?'Apply selected…':'Применить выбранное…';
    let deviceId = null;
    let generation = 0;
    let timer = null;
    let job = null;
    let fetchGeneration = 0;
    const en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    const api = async (path = '', options = {}) => {
        const response = await fetch(`/api/devices/${deviceId}/snmp/discovery${path}`, {
            ...options,
            headers: {'Content-Type':'application/json', 'X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || ''},
        });
        const body = await response.json();
        if (!response.ok) {
            status.classList.add('text-danger');
            throw new Error(body.error || t('Ошибка запроса','Request failed'));
        }
        return body;
    };
    const selections = () => [...results.querySelectorAll('input[data-discovery-result-choice]:checked')].map(input => {
        const select = input.closest('[data-result]').querySelector('[data-target-device]');
        const item=input.closest('[data-result]');
        const update=item.querySelector('[data-discovery-update]');
        const rebind=item.querySelector('[data-discovery-rebind]');
        return {index:Number(input.value), target_device_id:Number(select.value) || null,
            ...(update?.value?{update_link_id:Number(update.value),rebind_snmp:rebind?.checked===true}:{})};
    });
    const render = body => {
        job = body;
        const matchedCount=(body.neighbors || []).filter(row=>row.status==='confirmed' && !row.ignored).length;
        const reviewCount=(body.neighbors || []).filter(row=>row.status!=='confirmed' && !row.ignored).length;
        const running = ['queued','running'].includes(body.status);
        if (start) start.disabled = running || window.canEditMap !== true;
        if (cancel) cancel.hidden = !running;
        if (create) create.hidden = body.status !== 'complete' || !body.neighbors?.some(row => !row.ignored && !row.link_ids.length) || window.canEditMap !== true;
        const states = {queued:t('В очереди','Queued'),running:t('Поиск соседей…','Discovering neighbors…'),
            complete:t('Поиск завершён','Discovery complete'),cancelled:t('Поиск отменён','Discovery cancelled'),
            failed:t('Ошибка обнаружения','Discovery failed'),idle:''};
        status.classList.toggle('text-danger',Boolean(body.error));
        status.textContent = running ? states[body.status] : body.error || states[body.status] || '';
        if(running){
            status.classList.toggle('text-danger',false);
            results.replaceChildren();
            return;
        }
        if(body.status==='complete' && body.scheduled){
            status.textContent+=t(' · по расписанию',' · scheduled');
            if(body.updated_at)status.textContent+=` · ${new Date(body.updated_at).toLocaleString()}`;
            if(body.changes?.baseline)status.textContent+=t(` · новых наблюдений: ${body.changes.added}, не обнаружено: ${body.changes.missing}`,` · new observations: ${body.changes.added}, not observed: ${body.changes.missing}`);
        }
        if (body.unavailable_protocols?.length) status.textContent += ` · ${body.unavailable_protocols.join(', ')} ${t('недоступен','unavailable')}`;
        const confirmed=new Set((body.neighbors || []).filter(row=>row.status==='confirmed').flatMap(row=>row.link_ids).map(String));
        const differentPorts=new Set((body.neighbors || []).filter(row=>!row.link_ids.length).flatMap(row=>row.related_link_ids || []).map(String));
        const reversedPorts=new Set((body.neighbors || []).flatMap(row=>row.reversed_port_link_ids || []).map(String));
        for(const card of document.getElementById('inspectorNeighbors')?.querySelectorAll('[data-link-id]') || []){
            card.querySelector('[data-discovery-badge]')?.remove();
            card.classList.toggle('snmp-link-confirmed',confirmed.has(card.dataset.linkId));
            card.classList.toggle('snmp-link-discrepancy',!confirmed.has(card.dataset.linkId) && differentPorts.has(card.dataset.linkId));
            if(body.status==='complete' && (confirmed.has(card.dataset.linkId) || differentPorts.has(card.dataset.linkId))){
                const badge=document.createElement('span');badge.dataset.discoveryBadge='';badge.className='snmp-discovery-badge';
                badge.textContent=confirmed.has(card.dataset.linkId)?t('Связь подтверждена LLDP/CDP','Link confirmed by LLDP/CDP')
                    :reversedPorts.has(card.dataset.linkId)?t('Порты привязаны к устройствам наоборот','Ports assigned to opposite devices')
                    :differentPorts.has(card.dataset.linkId)?t('LLDP/CDP: отличаются порты','LLDP/CDP: different ports')
                    :t('Нет данных LLDP/CDP для сверки','No LLDP/CDP data for comparison');
                card.querySelector('.snmp-neighbor-open')?.append(badge);
            }
        }
        results.replaceChildren();
        if(body.status==='complete'){
            const summary=document.createElement('p');summary.className='discovery-summary small';
            const count=body.neighbors?.length || 0;
            if(!count && !body.error)status.textContent=t('Нет данных LLDP/CDP для сверки','No LLDP/CDP data for comparison');
            summary.textContent=count
                ? t(`Найдено: ${count} · Подтверждено на карте: ${matchedCount} · Требуют решения: ${reviewCount}`,`Found: ${count} · Confirmed on map: ${matchedCount} · Need review: ${reviewCount}`)
                : t('Связи выше заданы на схеме. Оборудование не вернуло соседей LLDP/CDP для сравнения. Доступность портов и трафик смотрите в карточке связи через кнопку редактирования.','The links above are configured on the map. The device returned no LLDP/CDP neighbors for comparison. Open the link editor to view port status and traffic.');
            results.append(summary);
        }

        const labels = {confirmed:t('Соединение подтверждено','Connection confirmed'),new_link:t('Новое соединение','New connection'),
            needs_matching:t('Требуется сопоставление','Matching required'),new_device:t('Новое устройство','New device')};
        const nodes = getCy()?.nodes().filter(node => !node.data('isGroup') && !node.data('isShape') && node.id() !== String(deviceId));
        const nodeIds = new Set(nodes?.map(node => node.id()) || []);
        const choices = document.createElement('datalist');
        choices.id = 'discovery-device-choices';
        nodes?.forEach(node => choices.append(new Option(node.data('name') || node.id(),node.id())));
        results.append(choices);
        const matched=document.createElement('details');matched.className='discovery-confirmed';
        const matchedSummary=document.createElement('summary');
        matchedSummary.textContent=t(`Подтверждены на карте (${matchedCount})`,`Confirmed on map (${matchedCount})`);
        matched.append(matchedSummary);
        const ignored = document.createElement('details');
        const ignoredSummary = document.createElement('summary');
        const ignoredCount = (body.neighbors || []).filter(row => row.ignored).length;
        ignoredSummary.textContent = t(`Игнорируемые: ${ignoredCount}`,`Ignored: ${ignoredCount}`);
        ignored.append(ignoredSummary);
        for (const [index,row] of (body.neighbors || []).entries()) {
            const item = document.createElement('div');
            item.dataset.result = '';
            item.className = 'discovery-result';
            const actions=document.createElement('div');actions.className='discovery-actions';
            const heading = document.createElement('strong');
            heading.textContent = row.system_name || row.chassis_id || row.management_ips.join(', ');
            const ports = document.createElement('span');
            const local = row.resolved_local_port || row.local_port;
            const remote = row.resolved_remote_port || row.remote_port;
            const aggregate = row.confidence === 'logical-aggregate';
            ports.textContent = `${local || '?'} ↔ ${remote || '?'} · ${row.protocols.join(' + ')}`;
            const info = document.createElement('span');
            const matchLabel=row.reversed_port_link_ids?.length?t('Нужно исправить привязку портов','Port assignments need correction'):labels[row.status];
            info.textContent = `${matchLabel} · ${row.management_ips.join(', ') || t('LLDP не передал адрес управления','LLDP did not advertise a management address')}`;
            item.append(heading,ports,info);
            if (row.reason && !row.link_ids.length) {
                const detail = document.createElement('span');
                detail.className = 'small text-muted';
                detail.textContent = discoveryReason(row.reason, t);
                item.append(detail);
            }
            if (row.related_link_ids.length && !row.link_ids.length) {
                const warning = document.createElement('span');
                warning.className = 'text-warning';
                warning.textContent = row.reversed_port_link_ids?.length?t('В существующей связи порты указаны наоборот. Можно исправить привязку по LLDP/CDP.','The existing link has reversed port assignments. Update its endpoints from LLDP/CDP.'):t('Между устройствами уже есть связь с другими портами','An existing link uses different ports');
                item.append(warning);
            }
            if (window.canEditMap === true && !row.link_ids.length && !row.ignored && body.status === 'complete') {
                const select = document.createElement('input');
                select.setAttribute('list', choices.id);
                select.dataset.targetDevice = '';
                select.placeholder = t('ID или имя устройства','Device ID or name');
                select.className = 'form-control form-control-sm';
                select.setAttribute('aria-label',t('Существующее устройство','Existing device'));
                const suggested=(row.candidates || []).length===1?row.candidates[0]:null;
                select.value = String(row.target_device_id || suggested?.id || '');
                if(suggested && !row.target_device_id){
                    const suggestion=document.createElement('span');suggestion.className='small text-muted';
                    suggestion.textContent=t('Устройство на карте: ','Device on the map: ')+suggested.name+((suggested.ips || []).length?' · '+suggested.ips.join(', '):'');
                    item.append(suggestion);
                }
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox'; checkbox.value = String(index); checkbox.dataset.discoveryResultChoice='';
                checkbox.className = 'form-check-input';
                checkbox.setAttribute('aria-label',t('Выбрать результат','Select discovery result'));
                const selectable=()=>!aggregate && (nodeIds.has(select.value)?Boolean(local && remote):!select.value && !row.target_device_id && (row.candidates || []).length<2);
                checkbox.disabled=!selectable();
                select.addEventListener('input', () => {
                    checkbox.checked = false;
                    checkbox.disabled=!selectable();
                });
                const bulkChoice=document.createElement('label');bulkChoice.className='discovery-bulk-choice';
                bulkChoice.title=t('Используется кнопкой «Применить выбранное» над результатами.','Used by Apply selected above the results.');
                const bulkCaption=document.createElement('span');bulkCaption.textContent=t('Выбрать для массового применения','Select for bulk apply');
                bulkChoice.append(checkbox,bulkCaption);
                item.append(select,bulkChoice);
                const updateLabel=document.createElement('label');updateLabel.className='form-label small mt-1';
                updateLabel.textContent=t('Действие со связью','Connection action');
                const update=document.createElement('select');update.dataset.discoveryUpdate='';update.className='form-select form-select-sm';
                update.setAttribute('aria-label',t('Действие со связью','Connection action'));
                const rebindLabel=document.createElement('label');rebindLabel.className='form-check-label small';rebindLabel.hidden=true;
                const rebind=document.createElement('input');rebind.type='checkbox';rebind.className='form-check-input me-2';rebind.dataset.discoveryRebind='';
                const caption=document.createElement('span');caption.textContent=t('Перенести существующие SNMP-привязки на новые порты','Transfer existing SNMP bindings to detected ports');rebindLabel.append(rebind,caption);
                const updateChoices=()=>{
                    update.replaceChildren();update.add(new Option(t('Создать дополнительную связь','Create an additional connection'),''));
                    let links=String(row.target_device_id)===select.value?(row.related_links || []).slice():[];
                    if(!links.length && nodeIds.has(select.value)){
                        const connected=getCy()?.getElementById(String(deviceId))?.connectedEdges?.();
                        connected?.forEach(edge=>{
                            const src=String(edge.data('source')),tgt=String(edge.data('target'));
                            if(!((src===String(deviceId)&&tgt===select.value)||(tgt===String(deviceId)&&src===select.value)))return;
                            const forward=src===String(deviceId);
                            links.push({id:Number(edge.id().replace(/^link_/,'')),local_port:edge.data(forward?'srcIface':'tgtIface'),remote_port:edge.data(forward?'tgtIface':'srcIface')});
                        });
                    }
                    for(const link of links)update.add(new Option(t(`Обновить #${link.id}: ${link.local_port || '?'} ↔ ${link.remote_port || '?'}`,`Update #${link.id}: ${link.local_port || '?'} ↔ ${link.remote_port || '?'}`),String(link.id)));
                    updateLabel.hidden=!links.length;rebind.checked=false;rebindLabel.hidden=true;
                };
                updateLabel.append(update);item.append(updateLabel,rebindLabel);
                select.addEventListener('input',updateChoices);update.addEventListener('change',()=>{checkbox.checked=false;rebind.checked=false;rebindLabel.hidden=!update.value;});updateChoices();
                const apply=document.createElement('button');apply.type='button';apply.className='btn btn-primary btn-sm align-self-start';
                const reversed=row.reversed_port_link_ids || [];
                if(reversed.length===1){update.value=String(reversed[0]);rebindLabel.hidden=false;}
                apply.textContent=update.value?t('Исправить привязку портов','Correct port assignments'):t('Создать связь','Create link');
                apply.disabled=aggregate && !update.value;
                const updateApply=()=>{
                    apply.textContent=update.value?t('Обновить связь','Update link'):t('Создать связь','Create link');
                    apply.disabled=aggregate && !update.value;
                };
                update.addEventListener('change',updateApply);
                select.addEventListener('input',updateApply);
                apply.addEventListener('click',async()=>{
                    const target=Number(select.value);
                    if(!nodeIds.has(String(target))){status.textContent=t('Выберите существующее устройство или нажмите «Создать устройство».','Choose an existing device or select Create device.');return;}
                    apply.disabled=true;
                    try{
                        await topology.start(Number(deviceId),body,[{index,target_device_id:target,
                            ...(update.value?{update_link_id:Number(update.value),rebind_snmp:rebind.checked===true}:{})}]);
                    }catch(error){status.textContent=publicErrorMessage(error);}
                    finally{updateApply();}
                });
                actions.append(apply);

            }
            if (window.canEditMap === true && body.status === 'complete' && (row.status!=='confirmed' || row.ignored)) {
                if (!row.ignored && !row.target_device_id && (row.candidates || []).length < 2) {
                    const addDevice=document.createElement('button');
                    addDevice.type='button';addDevice.className='btn btn-sm btn-outline-primary';
                    addDevice.textContent=(row.candidates || []).length?t('Создать другое устройство…','Create another device…'):t('Создать устройство…','Create device…');
                    const sourceId=deviceId, createGeneration=generation;
                    addDevice.addEventListener('click',()=>{
                        if(createGeneration!==generation || sourceId!==deviceId) return;
                        const source=getCy()?.getElementById(String(sourceId));
                        const position=source?.position();
                        window.openDeviceModal?.(null,{
                            initialData:{name:(row.system_name || row.chassis_id || row.management_ips[0] || '').slice(0,64),ips:row.management_ips,monitoring_enabled:false},
                            position:position?{x:position.x+100,y:position.y+100}:undefined,
                            discovery:{device_id:Number(sourceId),token:body.token,index}
                        });
                    });
                    actions.append(addDevice);
                }
                const toggle = document.createElement('button');
                toggle.type='button';toggle.className='btn btn-sm btn-outline-secondary align-self-start';
                toggle.textContent=row.ignored?t('Вернуть результат','Restore result'):t('Игнорировать','Ignore');
                const submittedDevice=deviceId, token=generation;
                toggle.addEventListener('click',async()=>{
                    toggle.disabled=true;
                    try {
                        if(submittedDevice!==deviceId || token!==generation) return;
                        await api('/ignored',{method:'PUT',body:JSON.stringify({token:body.token,index,ignored:!row.ignored})});
                        if(token===generation) refresh(token);
                    } catch(error) {if(token===generation) {status.textContent=publicErrorMessage(error);toggle.disabled=false;}}
                });
                actions.append(toggle);
            }
            if(actions.children.length)item.append(actions);
            (row.ignored?ignored:row.status==='confirmed'?matched:results).append(item);
        }
        if(matchedCount)results.append(matched);
        if (ignoredCount) results.append(ignored);

    };
    const refresh = async token => {
        const requestId = ++fetchGeneration;
        clearTimeout(timer);
        try {
            const body = await api();
            if (token !== generation || requestId !== fetchGeneration) return;
            render(body);
            if (['queued','running'].includes(body.status)) timer = setTimeout(() => refresh(token),1000);
        } catch(error) {
            if (token === generation && requestId === fetchGeneration) status.textContent = publicErrorMessage(error);
        }
    };
    document.addEventListener('linkvision:inspector-topology-changed',event=>{
        if(String(event.detail.id)===String(deviceId))refresh(generation);
    },listenerOptions);
    document.addEventListener('linkvision:inspector-links-rendered',()=>{if(job)render(job);},listenerOptions);
    document.addEventListener('linkvision:inspector-device', event => {
        clearTimeout(timer);
        topology.cancel();
        generation++;
        deviceId = event.detail.id;
        job = null;
        results.replaceChildren();
        status.textContent = '';
        refresh(generation);
    },listenerOptions);
    start?.addEventListener('click', async () => {
        const token = generation;
        start.disabled = true;
        try {
            await api('', {method:'POST'});
            if (token === generation) refresh(token);
        } catch(error) {
            if (token === generation) {status.textContent = publicErrorMessage(error); start.disabled = false;}
        }
    },listenerOptions);
    cancel?.addEventListener('click', async () => {
        const token = generation;
        try {
            await api('', {method:'DELETE',body:JSON.stringify({token:job?.token})});
            if (token === generation) refresh(token);
        } catch(error) {if (token === generation) status.textContent = publicErrorMessage(error);}
    },listenerOptions);
    create?.addEventListener('click', async () => {
        const selected=selections();
        if(!selected.length){status.textContent=t('Выберите результаты','Select discovery results');return;}
        try{await topology.start(Number(deviceId),job,selected);}
        catch(error){status.textContent=publicErrorMessage(error);}
    },listenerOptions);
    const socket=window.socket;
    const onChanged=data=>{
        if(Number(data.map_id)===Number(mapId) && Number(data.device_id)===Number(deviceId)) refresh(generation);
    };
    const onConnected=()=>{if(deviceId) refresh(generation);};
    socket?.on('snmp_discovery_updated',onChanged);
    socket?.on('connect',onConnected);
    window.addEventListener('linkvision:discovery-created',event=>{
        if(Number(event.detail.map_id)!==Number(mapId)) return;
        const cy=getCy();
        cy?.batch(()=>event.detail.links.forEach(addLinkToGraph));
        window.updateEdgeCurves?.();
        refreshLayers().catch(()=>{});
        if(Number(event.detail.source_device_id)===Number(deviceId)) {
            const node=cy?.getElementById(String(deviceId));
            window.dispatchEvent(new CustomEvent('linkvision:inspect-device',{detail:{node,tab:'links'}}));
        }
    },listenerOptions);
    return ()=>{
        generation++;
        clearTimeout(timer);
        controller.abort();
        topology.cleanup();
        socket?.off('snmp_discovery_updated',onChanged);
        socket?.off('connect',onConnected);
    };
}
