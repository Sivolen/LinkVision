import { selectedVisibleDevices } from './bulk.js';
import { publicErrorMessage } from '../i18n/i18n.js';

export function initSnmpBatch(cy,mapId) {
    const root=document.getElementById('snmpBatchModal');
    const open=document.getElementById('snmpBatchOpen');
    if(!root || !open) return ()=>{};
    const controller=new AbortController();
    const options={signal:controller.signal};
    const field=key=>root.querySelector(`[data-batch-${key}]`);
    const en=document.documentElement.lang.startsWith('en');
    const t=(ru,english)=>en?english:ru;
    const active=value=>['queued','running'].includes(value);
    const labels={queued:t('В очереди','Queued'),running:t('Поиск…','Discovering…'),complete:t('Завершено','Complete'),failed:t('Ошибка','Failed'),cancelled:t('Отменено','Cancelled'),deleted:t('Удалено','Deleted'),superseded:t('Заменено другим заданием','Superseded'),skipped:t('Пропущено','Skipped')};
    let generation=0,sequence=0,timer=null,visible=false,id=null,current=null,selected=[];
    let busy=false;
    const buttons=new Map();
    const scope=field('scope'),start=field('start'),cancel=field('cancel'),status=field('status');
    const networkTab = root.querySelector('[data-network-mode="network"]');
    const neighborsTab = root.querySelector('[data-network-mode="neighbors"]');
    document.getElementById('snmpBatchTitle').textContent=t('Обнаружение топологии','Topology discovery');
    open.querySelector('[data-snmp-batch-menu]').textContent=t('Обнаружение топологии…','Discover topology…');
    field('scope-label').textContent=t('Область поиска','Discovery scope');
    scope.options[0].textContent=t('Выбранные устройства','Selected devices');
    scope.options[1].textContent=t('Все устройства карты','All map devices');
    field('note').textContent=t('Поиск читает таблицы соседей LLDP/CDP. Чтобы сверить связи и применить изменения, нажмите на устройство с завершённым поиском. Одна линия может учитываться с обеих сторон. Закрытие окна не останавливает поиск.','Discovery reads LLDP/CDP neighbor tables. Select a completed device to review and apply link changes. A link may be counted from both ends. Closing this window does not stop discovery.');
    start.textContent=t('Начать поиск','Start discovery');cancel.textContent=t('Отменить поиск','Cancel discovery');
    const preview=()=>{
        const count=scope.value==='selected'?selected.length:cy.nodes().filter(node=>!node.data('isGroup')&&!node.data('isShape')).length;
        field('preview').textContent=window.canEditMap!==true
            ? t('Для запуска нужны права редактирования карты.','Map edit permission is required to start discovery.')
            : window.dragLocked===true
                ? t('Снимите замок на панели карты, чтобы начать поиск.','Unlock the map to start discovery.')
                : t(`Устройств в области поиска: ${count}. Будут опрошены устройства с доступной конфигурацией SNMP.`,`Devices in scope: ${count}. Only devices with usable SNMP settings will be queried.`);
        start.disabled=busy || active(current?.status) || window.canEditMap!==true || window.dragLocked===true || !count;
        scope.disabled=busy || active(current?.status);
    };
    const request=async(path='',init={})=>{
        const response=await fetch(`/api/map/${mapId}/snmp/discovery-batches${path}`,{...init,signal:controller.signal,headers:{'Content-Type':'application/json','X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || ''}});
        if(response.redirected || response.status===401)throw new Error(t('Сессия истекла. Войдите в систему заново.','Session expired. Sign in again.'));
        const body=await response.json();if(!response.ok)throw new Error(body.error || t('Ошибка запроса','Request failed'));return body;
    };
    const render=value=>{
        const previousId=current?.id;
        current=value;id=value?.id || null;
        status.textContent=value
            ? (value.status==='complete' && value.failed===value.total && value.total
                ? t('Поиск завершился с ошибками на всех опрошенных устройствах.','Discovery failed on every queried device.')
                : labels[value.status] || t('Неизвестный статус','Unknown status'))
            : t('Массовый поиск на этой карте ещё не запускался.','No batch discovery has been run on this map yet.');
        const progress=field('progress');progress.hidden=!value;
        if(value){progress.max=value.total || 1;progress.value=value.total-value.pending;}
        field('summary').textContent=value?t(`Обработано: ${value.processed}/${value.total} · Успешно: ${value.success} · Ошибок: ${value.failed} · Отменено: ${value.cancelled} · Пропущено: ${value.skipped.length} · Соседей: ${value.neighbors} · Новых связей: ${value.new_links} · Новых устройств: ${value.new_devices} · Расхождений: ${value.discrepancies} · Без подтверждения: ${value.unconfirmed || 0}`,`Processed: ${value.processed}/${value.total} · Successful: ${value.success} · Failed: ${value.failed} · Cancelled: ${value.cancelled} · Skipped: ${value.skipped.length} · Neighbors: ${value.neighbors} · New links: ${value.new_links} · New devices: ${value.new_devices} · Port differences: ${value.discrepancies} · Unconfirmed: ${value.unconfirmed || 0}`):'';
        cancel.hidden=!active(value?.status) || value?.can_cancel!==true;
        const list=field('items');
        if(!value || value.id!==previousId){list.replaceChildren();buttons.clear();}
        const rows=[...(value?.items || []),...(value?.skipped || []).map(row=>({...row,status:'skipped'}))];
        for(const row of rows){
            let button=buttons.get(row.device_id);
            if(!button){
                button=document.createElement('button');button.type='button';button.className='list-group-item list-group-item-action small';
                const deviceId=row.device_id;
                button.addEventListener('click',()=>{
                    const node=cy.getElementById(String(deviceId));if(!node.length)return;
                    window.bootstrap.Modal.getOrCreateInstance(root).hide();
                    window.dispatchEvent(new CustomEvent('linkvision:inspect-device',{detail:{node,tab:'links'}}));
                });buttons.set(row.device_id,button);list.append(button);
            }
            const caption=`${row.name || `#${row.device_id}`} · ${labels[row.status] || t('Неизвестный статус','Unknown status')}${row.status==='complete' && row.neighbors!=null?` · ${t('соседей','neighbors')}: ${row.neighbors}`:''}${row.error?` · ${publicErrorMessage(row.error)}`:''}`;
            if(button.textContent!==caption)button.textContent=caption;
            button.disabled=!row.available || row.status!=='complete';
        }
        preview();
    };
    const refresh=async token=>{
        const readId=++sequence;clearTimeout(timer);timer=null;
        try{
            const body=await request(id?`/${id}`:'');
            if(token!==generation || readId!==sequence || !visible)return;
            render('batch' in body?body.batch:body);
        }catch(error){if(token===generation && readId===sequence && visible)status.textContent=publicErrorMessage(error);}
        if(token===generation && readId===sequence && visible && active(current?.status))timer=setTimeout(()=>refresh(token),2000);
    };
    function openNeighbors() {
        generation++;visible=true;id=null;current=null;busy=false;
        selected=selectedVisibleDevices(cy).map(node=>Number(node.id()));
        scope.options[0].disabled=!selected.length;scope.value=selected.length?'selected':'all';
        render(null);
        refresh(generation);
    }
    function pauseNeighbors() {
        visible=false;generation++;clearTimeout(timer);timer=null;
    }
    open.addEventListener('click',()=>{
        if (networkTab) networkTab.click();
        else openNeighbors();
        window.bootstrap.Modal.getOrCreateInstance(root).show();
    },options);
    neighborsTab?.addEventListener('click', () => { if (!visible) openNeighbors(); }, options);
    networkTab?.addEventListener('click', pauseNeighbors, options);
    scope.addEventListener('change',preview,options);
    start.addEventListener('click',async()=>{
        const token=generation;busy=true;preview();
        try{
            const body=await request('',{method:'POST',body:JSON.stringify(scope.value==='selected'?{device_ids:selected}:{all:true})});
            if(token!==generation || !visible)return;
            sequence++;render(body);clearTimeout(timer);timer=setTimeout(()=>refresh(token),1000);
        }catch(error){if(token===generation)status.textContent=publicErrorMessage(error);}
        finally{if(token===generation){busy=false;preview();}}
    },options);
    cancel.addEventListener('click',async()=>{
        const token=generation;cancel.disabled=true;
        try{const body=await request(`/${id}`,{method:'DELETE'});if(token===generation && visible){sequence++;render(body);clearTimeout(timer);timer=null;}}
        catch(error){if(token===generation)status.textContent=publicErrorMessage(error);}
        finally{cancel.disabled=false;}
    },options);
    root.addEventListener('hidden.bs.modal',pauseNeighbors,options);
    const changed=data=>{if(visible && Number(data.map_id)===Number(mapId) && !timer)timer=setTimeout(()=>refresh(generation),250);};
    const reconnect=()=>changed({map_id:mapId});
    window.socket?.on('snmp_discovery_batch_updated',changed);window.socket?.on('connect',reconnect);
    return()=>{visible=false;generation++;clearTimeout(timer);buttons.clear();field('items').replaceChildren();window.bootstrap.Modal.getInstance?.(root)?.hide();controller.abort();window.socket?.off('snmp_discovery_batch_updated',changed);window.socket?.off('connect',reconnect);};
}
