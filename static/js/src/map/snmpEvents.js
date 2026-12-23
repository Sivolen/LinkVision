import { publicErrorMessage } from '../i18n/i18n.js';
import { stateLabel } from '../modal/snmpPresentation.js';

export function eventDescription(row,t){
    const state={not_present:t('Интерфейс отсутствует','Interface not present'),up:t('Интерфейс восстановлен','Interface recovered'),down:t('Интерфейс недоступен','Interface down'),administratively_down:t('Выключен администратором','Administratively down'),lower_layer_down:t('Нижний уровень недоступен','Lower layer down'),dormant:t('Интерфейс в ожидании','Interface dormant')};
    if(row.kind==='state')return state[row.state] || stateLabel(row.state,t);
    if(row.kind==='availability')return row.state==='available'?t('SNMP снова доступен','SNMP reachable again'):t('SNMP длительно недоступен','SNMP unreachable');
    if(row.kind==='lag')return row.state==='normal'?t('LAG восстановлен','LAG recovered'):t('LAG деградировал','LAG degraded');
    if(row.kind==='topology')return t(`Изменение наблюдений: новых ${row.details.added}, не подтверждено ${row.details.missing}`,`Observations changed: new ${row.details.added}, unconfirmed ${row.details.missing}`);
    const label=row.state==='normal'?t('Загрузка вернулась к норме','Utilization returned to normal'):row.state==='critical'?t('Критическая загрузка','Critical utilization'):t('Повышенная загрузка','High utilization');
    return label+(Number.isFinite(row.details?.utilization)?` · ${row.details.utilization.toFixed(1)}%`:'');
}

export function initSnmpEvents(cy,mapId){
    const root=document.getElementById('snmpEventsModal'),open=document.getElementById('snmpEventsOpen');
    if(!root || !open)return ()=>{};
    const controller=new AbortController(),options={signal:controller.signal};
    const field=key=>root.querySelector(`[data-events-${key}]`);
    const t=(ru,en)=>document.documentElement.lang.startsWith('en')?en:ru;
    const badge=open.querySelector('[data-snmp-events-badge]');
    const list=field('list'),status=field('status'),refresh=field('refresh'),older=field('older');
    open.querySelector('[data-snmp-events-menu]').textContent=t('События SNMP…','SNMP events…');
    document.getElementById('snmpEventsTitle').textContent=t('События SNMP','SNMP events');
    field('note').textContent=t('Журнал этой карты: изменения состояния и загрузки контролируемых портов, недоступность SNMP и изменения при периодической сверке топологии. Нажмите на запись, чтобы открыть устройство.','This map’s log records changes in monitored port status and load, SNMP reachability, and periodic topology findings. Select an entry to open its device.');
    refresh.textContent=t('Последние события','Latest events');older.textContent=t('Ранее','Older');
    const displayed=new Map();
    let visible=false,generation=0,request=0,next=null,cursor=0,timer=null,unread=0,lastSignal=0;
    const load=async(before=0)=>{
        const token=++request,view=generation;
        refresh.disabled=older.disabled=true;
        try{
            const response=await fetch(`/api/map/${mapId}/snmp/events?limit=50${before?`&before=${before}`:''}`,{signal:controller.signal});
            if(response.redirected || response.status===401)throw new Error(t('Сессия истекла. Войдите в систему заново.','Session expired. Sign in again.'));
            let data;try{data=await response.json();}catch{throw new Error(t('Не удалось получить события. Повторите запрос.','Unable to load events. Try again.'));}
            if(!response.ok)throw new Error(data.error || t('Ошибка загрузки','Failed to load events'));
            if(!visible || view!==generation || token!==request)return;
            cursor=before;next=data.next_before;list.replaceChildren();displayed.clear();
            status.textContent=data.events.length?'':t('Подтверждённых событий пока нет. Для событий портов включите SNMP-мониторинг связи и запись событий в настройках SNMP. Ручной поиск соседей открывает результаты в карточке устройства.','No confirmed events yet. For port events, enable link SNMP monitoring and event logging in SNMP settings. Manual discovery results appear in the device card.');
            for(const row of data.events){
                const button=document.createElement('button');button.type='button';button.dataset.eventId=String(row.id);displayed.set(String(row.id),row);button.className=`snmp-event-row snmp-event-${row.severity}`;
                const caption=document.createElement('strong');caption.textContent=`${row.device_name}${row.interface_name?' · '+row.interface_name:''}`;
                const description=document.createElement('span');description.textContent=eventDescription(row,t);
                const time=document.createElement('time');time.className='small';time.textContent=new Date(row.created_at*1000).toLocaleString();time.dateTime=new Date(row.created_at*1000).toISOString();
                button.append(caption,description,time);list.append(button);
            }
            older.hidden=!next;
            if(!before){unread=0;badge.hidden=true;lastSignal=Math.max(lastSignal,...data.events.map(row=>row.id),0);}
        }catch(error){if(visible && view===generation && token===request && error.name!=='AbortError')status.textContent=publicErrorMessage(error);}
        finally{if(view===generation && token===request)refresh.disabled=older.disabled=false;}
    };
    const signal=data=>{
        if(Number(data.map_id)!==Number(mapId) || (data.latest_id && data.latest_id<=lastSignal))return;
        if(data.latest_id)lastSignal=data.latest_id;
        unread=Math.min(100,unread+(data.count || 1));badge.textContent=unread===100?'99+':String(unread);badge.hidden=false;
        if(visible && !cursor && !timer)timer=setTimeout(()=>{timer=null;load();},300);
    };
    const reconnect=()=>{if(visible && !cursor)load();};
    list.addEventListener('click',event=>{
        const button=event.target.closest('[data-event-id]');
        const row=displayed.get(button?.dataset.eventId);if(!row)return;
        const node=cy.getElementById(String(row.device_id));if(!node?.length)return;
        window.bootstrap.Modal.getOrCreateInstance(root).hide();
        window.dispatchEvent(new CustomEvent('linkvision:inspect-device',{detail:{node,tab:'links'}}));
    },options);
    open.addEventListener('click',()=>{visible=true;generation++;cursor=0;window.bootstrap.Modal.getOrCreateInstance(root).show();load();},options);
    refresh.addEventListener('click',()=>load(),options);older.addEventListener('click',()=>{if(next)load(next);},options);
    root.addEventListener('hidden.bs.modal',()=>{visible=false;generation++;request++;clearTimeout(timer);timer=null;},options);
    window.socket?.on('snmp_events_updated',signal);window.socket?.on('connect',reconnect);
    return()=>{visible=false;generation++;request++;clearTimeout(timer);controller.abort();displayed.clear();list.replaceChildren();window.bootstrap.Modal.getInstance?.(root)?.hide();window.socket?.off('snmp_events_updated',signal);window.socket?.off('connect',reconnect);};
}
