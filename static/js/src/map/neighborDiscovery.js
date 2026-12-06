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
    let deviceId = null;
    let generation = 0;
    let timer = null;
    let job = null;
    let pending = null;
    let fetchGeneration = 0;
    const en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    const api = async (path = '', options = {}) => {
        const response = await fetch(`/api/devices/${deviceId}/snmp/discovery${path}`, {
            ...options,
            headers: {'Content-Type':'application/json', 'X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || ''},
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || t('Ошибка запроса','Request failed'));
        return body;
    };
    const selections = () => [...results.querySelectorAll('input:checked')].map(input => {
        const select = input.closest('[data-result]').querySelector('[data-target-device]');
        return {index:Number(input.value), target_device_id:Number(select.value)};
    });
    const render = body => {
        job = body;
        const running = ['queued','running'].includes(body.status);
        if (start) start.disabled = running || window.canEditMap !== true;
        if (cancel) cancel.hidden = !running;
        if (create) create.hidden = body.status !== 'complete' || !body.neighbors?.some(row => !row.ignored && !row.link_ids.length) || window.canEditMap !== true;
        const states = {queued:t('В очереди','Queued'),running:t('Поиск соседей…','Discovering neighbors…'),
            complete:t('Поиск завершён','Discovery complete'),cancelled:t('Поиск отменён','Discovery cancelled'),
            failed:t('Ошибка обнаружения','Discovery failed'),idle:''};
        status.textContent = body.error || states[body.status] || '';
        if (body.unavailable_protocols?.length) status.textContent += ` · ${body.unavailable_protocols.join(', ')} ${t('недоступен','unavailable')}`;
        results.replaceChildren();
        const labels = {confirmed:t('Соединение подтверждено','Connection confirmed'),new_link:t('Новое соединение','New connection'),
            needs_matching:t('Требуется сопоставление','Matching required'),new_device:t('Новое устройство','New device')};
        const nodes = getCy()?.nodes().filter(node => !node.data('isGroup') && !node.data('isShape') && node.id() !== String(deviceId));
        const nodeIds = new Set(nodes?.map(node => node.id()) || []);
        const choices = document.createElement('datalist');
        choices.id = 'discovery-device-choices';
        nodes?.forEach(node => choices.append(new Option(node.data('name') || node.id(),node.id())));
        results.append(choices);
        const ignored = document.createElement('details');
        const ignoredSummary = document.createElement('summary');
        const ignoredCount = (body.neighbors || []).filter(row => row.ignored).length;
        ignoredSummary.textContent = t(`Игнорируемые: ${ignoredCount}`,`Ignored: ${ignoredCount}`);
        ignored.append(ignoredSummary);
        for (const [index,row] of (body.neighbors || []).entries()) {
            const item = document.createElement('div');
            item.dataset.result = '';
            item.className = 'discovery-result';
            const heading = document.createElement('strong');
            heading.textContent = row.system_name || row.chassis_id || row.management_ips.join(', ');
            const ports = document.createElement('span');
            ports.textContent = `${row.local_port || '?'} ↔ ${row.remote_port || '?'} · ${row.protocols.join(' + ')}`;
            const info = document.createElement('span');
            info.textContent = `${labels[row.status]} · ${row.management_ips.join(', ') || t('Management IP отсутствует','No management IP')}`;
            item.append(heading,ports,info);
            if (row.related_link_ids.length && !row.link_ids.length) {
                const warning = document.createElement('span');
                warning.className = 'text-warning';
                warning.textContent = t('Между устройствами уже есть связь с другими портами','An existing link uses different ports');
                item.append(warning);
            }
            if (window.canEditMap === true && !row.link_ids.length && !row.ignored && body.status === 'complete') {
                const select = document.createElement('input');
                select.setAttribute('list', choices.id);
                select.dataset.targetDevice = '';
                select.placeholder = t('ID или имя устройства','Device ID or name');
                select.className = 'form-control form-control-sm';
                select.setAttribute('aria-label',t('Существующее устройство','Existing device'));
                select.value = String(row.target_device_id || '');
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox'; checkbox.value = String(index);
                checkbox.className = 'form-check-input';
                checkbox.setAttribute('aria-label',t('Создать эту связь','Create this link'));
                checkbox.disabled = !nodeIds.has(select.value) || !row.local_port || !row.remote_port;
                select.addEventListener('input', () => {
                    checkbox.checked = false;
                    checkbox.disabled = !nodeIds.has(select.value) || !row.local_port || !row.remote_port;
                });
                item.append(select,checkbox);
            }
            if (window.canEditMap === true && body.status === 'complete') {
                if (!row.ignored && !row.target_device_id && (row.candidates || []).length < 2) {
                    const addDevice=document.createElement('button');
                    addDevice.type='button';addDevice.className='btn btn-sm btn-outline-primary';
                    addDevice.textContent=t('Создать устройство…','Create device…');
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
                    item.append(addDevice);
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
                    } catch(error) {if(token===generation) {status.textContent=error.message;toggle.disabled=false;}}
                });
                item.append(toggle);
            }
            (row.ignored?ignored:results).append(item);
        }
        if (ignoredCount) results.append(ignored);
        if (body.status==='complete' && body.unconfirmed_links?.length) {
            const warning=document.createElement('details');
            const summary=document.createElement('summary');
            summary.textContent=t(`Не подтверждены: ${body.unconfirmed_links.length}`,`Unconfirmed: ${body.unconfirmed_links.length}`);
            const explanation=document.createElement('p');explanation.className='small text-muted';
            explanation.textContent=t('Отсутствие LLDP/CDP-записи не доказывает отсутствие связи. Топология не изменена.','A missing LLDP/CDP entry does not prove a link is absent. Topology is unchanged.');
            warning.append(summary,explanation);
            for(const link of body.unconfirmed_links) {
                const line=document.createElement('div');line.className='small';
                line.textContent=`#${link.id} · ${link.local_port || '?'} ↔ ${link.remote_port || '?'}`;
                warning.append(line);
            }
            results.append(warning);
        }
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
            if (token === generation && requestId === fetchGeneration) status.textContent = error.message;
        }
    };
    document.addEventListener('linkvision:inspector-device', event => {
        clearTimeout(timer);
        generation++;
        deviceId = event.detail.id;
        pending = null;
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
            if (token === generation) {status.textContent = error.message; start.disabled = false;}
        }
    },listenerOptions);
    cancel?.addEventListener('click', async () => {
        const token = generation;
        try {
            await api('', {method:'DELETE',body:JSON.stringify({token:job?.token})});
            if (token === generation) refresh(token);
        } catch(error) {if (token === generation) status.textContent = error.message;}
    },listenerOptions);
    create?.addEventListener('click', () => {
        const selected = selections();
        if (!selected.length) {status.textContent=t('Выберите соединения','Select connections'); return;}
        pending = {generation, deviceId, token:job.token, selections:selected};
        modal.querySelector('[data-discovery-summary]').textContent = t(`Будет создано связей: ${selected.length}`,`Links to create: ${selected.length}`);
        window.bootstrap.Modal.getOrCreateInstance(modal).show();
    },listenerOptions);
    modal.querySelector('[data-discovery-confirm]').addEventListener('click', async event => {
        if (!pending || pending.generation !== generation || pending.deviceId !== deviceId) return;
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const submitted = pending;
            const response = await api('/links',{method:'POST',body:JSON.stringify({token:submitted.token,selections:submitted.selections})});
            const cy = getCy();
            cy?.batch(() => response.links.forEach(addLinkToGraph));
            window.updateEdgeCurves?.();
            window.bootstrap.Modal.getOrCreateInstance(modal).hide();
            pending=null;
            if (submitted.generation === generation) {
                const node = cy?.getElementById(String(deviceId));
                window.dispatchEvent(new CustomEvent('linkvision:inspect-device',{detail:{node,tab:'links'}}));
            }
        } catch(error) {status.textContent=error.message;}
        finally {button.disabled=false;}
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
        socket?.off('snmp_discovery_updated',onChanged);
        socket?.off('connect',onConnected);
    };
}
