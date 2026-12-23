import { getCy } from './core.js';
import { publicErrorMessage } from '../i18n/i18n.js';
import { addDeviceToGraph, addLinkToGraph, updateLinkInGraph } from './elements.js';
import { refreshLayers } from './layers.js';

export function discoveryIdentity(row){
    const mac=(row.chassis_id || '').toLowerCase().replace(/[:-]/g,'').replace(/^0x/,'');
    if(row.chassis_type===4 && /^[0-9a-f]{12}$/.test(mac) && mac!=='000000000000')return `mac:${mac}`;
    return row.management_ips?.length?`ip:${row.management_ips.slice().sort()[0]}`:`observation:${row.key}`;
}

export function createTopologyFlow(mapId,modal,status,changed){
    const controller=new AbortController(),options={signal:controller.signal};
    const en=document.documentElement.lang.startsWith('en'),t=(ru,english)=>en?english:ru;
    const deviceModal=document.getElementById('deviceModal');
    const summary=modal?.querySelector('[data-discovery-summary]');
    let active=null,phase='',revision=0,applying=Promise.resolve();
    const applied=new Set();
    const request=async(action,body,source)=>{
        const response=await fetch(`/api/devices/${source}/snmp/discovery/topology/${action}`,{method:'POST',signal:controller.signal,
            headers:{'Content-Type':'application/json','X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || ''},body:JSON.stringify(body)});
        const data=await response.json();if(!response.ok){const error=new Error(data.error || t('Ошибка запроса','Request failed'));error.status=response.status;throw error;}return data;
    };
    const apply=payload=>{
        if(Number(payload.map_id)!==Number(mapId))return Promise.resolve();
        applying=applying.catch(()=>{}).then(async()=>{
            if(controller.signal.aborted || applied.has(payload.request_id))return;
            const cy=getCy();if(!cy)return;
            cy.startBatch();
            try{
                for(const device of payload.devices){if(controller.signal.aborted || getCy()!==cy)return;await addDeviceToGraph({...device,x:device.pos_x,y:device.pos_y});}
                payload.links.forEach(addLinkToGraph);
                (payload.updated_links || []).forEach(updateLinkInGraph);
                window.updateAllGroups?.();window.updateEdgeCurves?.();
            }finally{cy.endBatch();}
            if(controller.signal.aborted)return;
            await refreshLayers().catch(()=>{});
            if(controller.signal.aborted)return;
            applied.add(payload.request_id);if(applied.size>100)applied.delete(applied.values().next().value);
            // Existing undo tracks node positions and line appearance, not port labels.
            // A port-only reconciliation must not add an empty undo step.
            if(payload.devices.length || payload.links.length)window.saveState?.(t('Изменения из Discovery','Changes from Discovery'));
        });
        return applying;
    };
    const socketEvent=data=>{apply(data).then(()=>{if(!controller.signal.aborted && !active && Number(data.map_id)===Number(mapId))changed(data.source_device_id);}).catch(()=>{status.textContent=t('Объекты созданы. Обновите карту, чтобы восстановить отображение.','Objects created. Refresh the map to restore their display.');});};
    window.socket?.on('snmp_topology_created',socketEvent);
    const cancel=()=>{revision++;active=null;phase='';};
    const showReview=()=>{
        if(!active)return;
        const value=active.preview.summary;
        const onlyUpdates=active.selections.every(row=>row.update_link_id);
        const hasUpdates=active.selections.some(row=>row.update_link_id);
        modal.querySelector('[data-discovery-confirm]').textContent=hasUpdates?t('Применить','Apply'):t('Создать','Create');
        summary.replaceChildren();
        const counts=document.createElement('p');
        counts.textContent=t(`Новых устройств: ${value.devices} · Новых связей: ${value.links} · Существующих совпадений: ${value.existing_devices} · Существующих связей: ${value.existing_links} · Неоднозначных: ${value.ambiguous} · Интерфейсов мониторинга: ${value.monitored_interfaces}`,`New devices: ${value.devices} · New connections: ${value.links} · Existing matches: ${value.existing_devices} · Existing connections: ${value.existing_links} · Ambiguous: ${value.ambiguous} · Monitored interfaces: ${value.monitored_interfaces}`);
        if(onlyUpdates)counts.textContent=t(`Обновляемых связей: ${value.updated_links} · Перенести SNMP-привязок: ${value.rebound_bindings} · Отключить привязок: ${value.detached_bindings}`,`Connections to update: ${value.updated_links} · SNMP bindings to transfer: ${value.rebound_bindings} · Bindings to detach: ${value.detached_bindings}`);
        if(value.updated_links && !onlyUpdates)counts.textContent+=t(` · Обновляемых связей: ${value.updated_links} · Отключаемых SNMP-привязок: ${value.detached_bindings} · Переносимых привязок: ${value.rebound_bindings}`,` · Connections to update: ${value.updated_links} · SNMP bindings to detach: ${value.detached_bindings} · Bindings to transfer: ${value.rebound_bindings}`);
        summary.append(counts);
        const note=document.createElement('p');note.className='small snmp-inventory-state';note.textContent=active.selections.some(row=>row.update_link_id)?t('Будут изменены только выбранные порты и перечисленные SNMP-привязки. Оформление и ручные изгибы сохранятся.','Only selected ports and the listed SNMP bindings will change. Appearance and manual bends are preserved.'):t('Все изменения выполняются одним пакетом. SNMP-мониторинг интерфейсов останется выключенным.','Changes are applied as one transaction. SNMP interface monitoring remains disabled.');summary.append(note);
        for(const row of active.selections){
            const draft=row.device;
            const line=document.createElement('div');line.className='small mb-2';
            line.textContent=draft?`${draft.name} · ${draft.ips.join(', ') || t('Без IP','No IP')} · ICMP ${draft.monitoring_enabled?t('вкл.','on'):t('выкл.','off')}`:`#${row.target_device_id} · ${t('Существующее устройство','Existing device')}`;
            const observed=active.neighbors[row.index];
            line.textContent+=` · ${observed.local_port || '?'} ↔ ${observed.remote_port || '?'}`;
            summary.append(line);
        }
        for(const update of active.preview.updates || []){
            const forward=Number(update.before.source_device_id)===Number(active.source);
            const oldPorts=forward?[update.before.source_interface,update.before.target_interface]:[update.before.target_interface,update.before.source_interface];
            const newPorts=forward?[update.after.source_interface,update.after.target_interface]:[update.after.target_interface,update.after.source_interface];
            const line=document.createElement('p');line.className='small mt-3';line.textContent=`#${update.id}: ${oldPorts.join(' ↔ ')} → ${newPorts.join(' ↔ ')}`;summary.append(line);
            for(const binding of update.bindings){
                const text=document.createElement('div');text.className='small mb-1';
                const local=(binding.side==='source')===forward;
                const action={keep:t('Сохранить','Keep'),detach:t('Отключить у этой связи','Detach from this connection'),rebind:t('Перенести','Transfer')}[binding.action];
                text.textContent=`${local?t('Локальный порт','Local port'):t('Удалённый порт','Remote port')}: ${action} · ${binding.old_name || binding.old_interface_id}${binding.action==='rebind'?' → '+binding.new_name:''} · ${binding.enabled?t('вкл.','on'):t('выкл.','off')}`;summary.append(text);
            }
        }
        modal.querySelector('.modal-title').textContent=active.selections.some(row=>row.update_link_id)?t('Обновление связей','Update connections'):t('Создание топологии','Create topology');
        modal.querySelector('.modal-dialog').classList.add('snmp-topology-review');
        phase='review';window.bootstrap.Modal.getOrCreateInstance(modal).show();
    };
    const review=async(valid=()=>true)=>{
        const value=active,stamp=revision;
        status.textContent=t('Проверка выбранных результатов…','Validating selected results…');
        const response=await request('preview',value.body,value.source);
        if(stamp!==revision || !valid())return;
        value.preview=response;
        if(response.replayed){await apply({...response,map_id:mapId});changed(value.source);cancel();return;}
        if(phase==='draft'){
            phase='transition';window.bootstrap.Modal.getOrCreateInstance(deviceModal).hide();
        }else showReview();
    };
    const edit=index=>{
        if(!active || controller.signal.aborted)return;
        const stamp=revision,step=active.steps[index];active.step=index;phase='draft';
        const row=step.rows[0].row,saved=step.saved;
        const initial=saved?.device || {name:(row.system_name || row.chassis_id || row.management_ips[0] || '').slice(0,64),
            ips:[...new Set(step.rows.flatMap(item=>item.row.management_ips))],monitoring_enabled:false};
        window.openDeviceModal(null,{initialData:initial,discovery:{device_id:active.source,token:active.body.token,index:step.rows[0].index,layer_ids:saved?.layer_ids || [],create_link:saved?.create_link ?? Boolean(row.local_port && row.remote_port && Math.max(row.local_port.length,row.remote_port.length)<=32)},
            draftCaption:t(`Устройство ${index+1} из ${active.steps.length} — изменения ещё не сохранены`,`Device ${index+1} of ${active.steps.length} — changes are not saved yet`),
            onDraftBack:index?()=>edit(index-1):null,
            onDraft:async(data,valid)=>{
                if(stamp!==revision || !active || active.step!==index)return;
                const draft={device:Object.fromEntries(['name','ips','type_id','group_id','quality_profile_id','font_size','monitoring_enabled'].map(key=>[key,data[key]])),
                    create_link:data.discovery.create_link,layer_ids:data.discovery.layer_ids};
                step.saved=draft;
                for(const item of step.rows)Object.assign(active.selections.find(value=>value.index===item.index),draft);
                if(index+1<active.steps.length)edit(index+1);else await review(valid);
            }});
    };
    deviceModal?.addEventListener('hidden.bs.modal',()=>{
        if(phase==='transition')showReview();else if(phase==='draft')cancel();
    },options);
    modal?.addEventListener('hidden.bs.modal',()=>{if(phase==='review')cancel();},options);
    modal?.querySelector('[data-discovery-confirm]')?.addEventListener('click',async event=>{
        if(!active || phase!=='review')return;
        const value=active,stamp=revision,button=event.currentTarget;button.disabled=true;
        try{
            const response=await request('confirm',{...value.body,review:value.preview.review},value.source);
            await apply({...response,map_id:mapId});
            if(stamp!==revision)return;
            window.bootstrap.Modal.getOrCreateInstance(modal).hide();cancel();changed(value.source);
            status.textContent=t('Выбранные изменения применены','Selected changes applied');
        }catch(error){
            if(stamp===revision){
                if(error.status===409){try{await review();}catch{} }
                status.textContent=publicErrorMessage(error);
                if(phase==='review'){
                    let message=summary.querySelector?.('[data-topology-error]');
                    if(!message){message=document.createElement('p');message.dataset.topologyError='';message.className='text-danger small';message.setAttribute('role','alert');summary.append(message);}
                    message.textContent=publicErrorMessage(error);
                }
            }
        }finally{button.disabled=false;}
    },options);
    return {
        start:async(source,job,selections)=>{
            cancel();
            if(!selections.length || selections.length>100)throw new Error(t('Выберите от 1 до 100 результатов','Select 1 to 100 results'));
            const groups=new Map();
            const selected=selections.map(item=>{
                const row=job.neighbors[item.index],target=item.target_device_id || row.target_device_id;
                if(target)return {index:item.index,target_device_id:Number(target),...(item.update_link_id?{update_link_id:item.update_link_id,rebind_snmp:item.rebind_snmp===true}:{})};
                const key=discoveryIdentity(row);if(!groups.has(key))groups.set(key,{rows:[]});
                groups.get(key).rows.push({index:item.index,row});return {index:item.index};
            });
            active={source,neighbors:job.neighbors,selections:selected,steps:[...groups.values()],step:0,
                body:{token:job.token,request_id:crypto.randomUUID(),selections:selected}};
            if(active.steps.length)edit(0);else await review();
        },cancel,
        cleanup:()=>{cancel();controller.abort();applied.clear();window.socket?.off('snmp_topology_created',socketEvent);},
    };
}
