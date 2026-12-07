import { createSnmpPanel } from './snmpFormLayout.js';

export const SCHEDULE_KEYS=new Set(['interface_refresh_enabled','interface_refresh','reconciliation_enabled','reconciliation_interval','reconciliation_map_ids','reconciliation_device_ids']);
export const GLOBAL_ONLY_KEYS=new Set(['allowed_networks','max_workers','retention_days','interface_refresh_enabled','reconciliation_enabled','reconciliation_interval','reconciliation_map_ids','reconciliation_device_ids']);

export function createScheduleFields(body,targets,t,{expanded=false}={}){
    const root=document.createElement(expanded?'section':'details');root.className=expanded?'snmp-config-panel snmp-schedule-panel':'snmp-schedule-options mt-3';
    const summary=document.createElement(expanded?'h3':'summary');summary.textContent=t('Автоматическое обновление','Automatic refresh');root.append(summary);
    const note=document.createElement('p');note.className='small snmp-inventory-state';
    note.textContent=t('Соседи проверяются только на выбранных картах и устройствах. IF-MIB обновляется для устройств с уже полученным списком интерфейсов. Топология не изменяется автоматически.','Neighbors are checked only on chosen maps and devices. IF-MIB refresh applies to devices with an existing interface inventory. Topology changes always require confirmation.');root.append(note);
    const labels={interface_refresh_enabled:['Автообновление известных интерфейсов','Automatically refresh known interfaces'],interface_refresh:['Интервал обновления интерфейсов, с','Interface refresh interval, seconds'],reconciliation_enabled:['Периодический поиск соседей','Periodic neighbor discovery'],reconciliation_interval:['Интервал поиска соседей, с','Neighbor discovery interval, seconds'],reconciliation_map_ids:['Карты для периодического поиска','Maps for periodic discovery'],reconciliation_device_ids:['Отдельные устройства для поиска','Individual discovery devices']};
    const names=new Map(targets.maps.map(row=>[row.id,row.name]));
    for(const key of SCHEDULE_KEYS){
        const deviceTarget=key==='reconciliation_device_ids';
        const label=document.createElement(deviceTarget?'div':'label');label.className='form-label d-block mt-2';
        if(deviceTarget){
            label.className+=' snmp-config-field snmp-target-field';
            const caption=document.createElement('label');caption.htmlFor='snmp-schedule-device-ids';caption.textContent=t(...labels[key]);label.append(caption);
        }else label.textContent=t(...labels[key]);
        const value=body.options[key] ?? body.defaults[key];
        const rows=key==='reconciliation_map_ids'?targets.maps:key==='reconciliation_device_ids'?targets.devices:null;
        const input=document.createElement(rows?'select':'input');input.name=key;
        if(rows){
            input.className='form-select form-select-sm';input.multiple=true;input.size=4;
            for(const row of rows){const option=new Option(row.map_id?`${names.get(row.map_id) || row.map_id} / ${row.name}`:row.name,String(row.id));option.selected=value.includes(row.id);input.add(option);}
        }else if(typeof value==='boolean'){
            input.type='checkbox';input.className='form-check-input ms-2';input.checked=value;
        }else{
            input.type='number';input.className='form-control form-control-sm';input.min='300';input.max='604800';input.step='1';input.value=value;
        }
        if(deviceTarget){
            input.id='snmp-schedule-device-ids';
            const search=document.createElement('input');search.type='search';search.className='form-control form-control-sm snmp-device-search';
            search.placeholder=t('Имя устройства или карта','Device name or map');
            search.setAttribute('aria-label',t('Поиск отдельных устройств','Search individual devices'));
            const status=document.createElement('small');status.className='snmp-device-search-status';status.setAttribute('aria-live','polite');
            const refresh=()=>{
                const found=filterDeviceOptions(input,search.value);
                status.textContent=`${t('Найдено','Found')}: ${found} · ${t('Выбрано','Selected')}: ${input.selectedOptions.length}`;
            };
            search.addEventListener('input',refresh);
            search.addEventListener('keydown',event=>{if(event.key==='Enter')event.preventDefault();});
            input.addEventListener('change',refresh);
            const hint=document.createElement('small');hint.textContent=t('Для выбора нескольких устройств удерживайте Ctrl / ⌘. Поиск сохраняет выбор.','Hold Ctrl / ⌘ to select multiple devices. Searching preserves the selection.');
            label.append(search,input,status,hint);refresh();
        }else label.append(input);
        root.append(label);
    }
    if(targets.truncated){const hint=document.createElement('p');hint.textContent=t('Список устройств сокращён; выбирайте карты для больших областей.','Device list truncated; choose maps for larger scopes.');root.append(hint);}
    return expanded ? adminPanel(root,'fa-sync-alt') : root;
}

/** Hide unmatched options without removing saved selections from the select. */
export function filterDeviceOptions(select,query){
    const words=String(query || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    let found=0;
    for(const option of select.options){
        const text=option.text.toLocaleLowerCase();
        option.hidden=!words.every(word=>text.includes(word));
        if(!option.hidden)found++;
    }
    return found;
}

/** Preserve typed values in settings requests, including numeric scope identifiers. */
export function settingValue(input){
    if(input.multiple)return [...input.selectedOptions].map(option=>Number(option.value));
    if(input.name==='allowed_networks')return input.value.split(',').map(value=>value.trim()).filter(Boolean);
    if(input.type==='checkbox')return input.checked;
    if(input.type==='number')return Number(input.value);
    return input.value;
}

/** Empty secret fields preserve saved credentials; only an explicit check deletes. */
export function profileChanges(inputs){
    const options={},secrets={};
    for(const input of inputs){
        const key=input.name;
        if(input.disabled || !key)continue;
        if(key.startsWith('clear_')){if(input.checked)secrets[key.slice(6)]=null;continue;}
        if(['community','auth_password','priv_password'].includes(key)){if(input.value)secrets[key]=input.value;continue;}
        if(input.dataset?.inherited==='true')continue;
        options[key]=settingValue(input);
    }
    return {options,secrets};
}


export const ALERT_KEYS=new Set(['notifications_enabled','alert_samples','alert_min_seconds','alert_unreachable_seconds','alert_hysteresis']);
for(const key of ALERT_KEYS)GLOBAL_ONLY_KEYS.add(key);
export function createAlertFields(body,t,{expanded=false}={}){
    const root=document.createElement(expanded?'section':'details');root.className=expanded?'snmp-config-panel snmp-alert-panel':'snmp-schedule-options mt-3';
    const summary=document.createElement(expanded?'h3':'summary');summary.textContent=t('Уведомления SNMP','SNMP notifications');root.append(summary);
    const note=document.createElement('p');note.className='small snmp-inventory-state';note.textContent=t('События сохраняются после последовательных измерений и минимальной длительности. Отсутствие SNMP-ответа не означает DOWN интерфейса. Журнал доступен в меню карты «Ещё».','Events require consecutive observations and a minimum duration. An unanswered SNMP request does not mean an interface is DOWN. The journal is available in the map More menu.');root.append(note);
    const labels={notifications_enabled:['Записывать и показывать события','Record and show events'],alert_samples:['Последовательных измерений','Consecutive observations'],alert_min_seconds:['Минимальная длительность, с','Minimum duration, seconds'],alert_unreachable_seconds:['Недоступность SNMP: длительность, с','SNMP unreachable duration, seconds'],alert_hysteresis:['Гистерезис загрузки, процентных пунктов','Utilization hysteresis, percentage points']};
    const limits={alert_samples:[1,20],alert_min_seconds:[0,86400],alert_unreachable_seconds:[0,604800],alert_hysteresis:[0,30]};
    for(const key of ALERT_KEYS){
        const label=document.createElement('label');label.className='form-label d-block mt-2';label.textContent=t(...labels[key]);
        const input=document.createElement('input');input.name=key;
        const value=body.options[key] ?? body.defaults[key];
        if(typeof value==='boolean'){input.type='checkbox';input.className='form-check-input ms-2';input.checked=value;}
        else{input.type='number';input.className='form-control form-control-sm';input.min=String(limits[key][0]);input.max=String(limits[key][1]);input.step='1';input.value=value;}
        label.append(input);root.append(label);
    }
    return expanded ? adminPanel(root,'fa-bell') : root;
}

/** Apply the same section chrome as the other administration settings. */
function adminPanel(root,icon){
    const heading=root.querySelector('h3'),note=root.querySelector('p');
    const {panel,grid}=createSnmpPanel(heading.textContent,note.textContent,icon);
    panel.classList.add(...[...root.classList].filter(name=>name!=='snmp-config-panel'));
    heading.remove();note.remove();
    for(const field of [...root.children]){
        if(field.tagName==='LABEL'){
            field.classList.add('snmp-config-field');
            const input=field.querySelector('input,select');
            if(input?.type==='checkbox')field.classList.add('snmp-field-switch','form-switch');
            if(input?.multiple)field.classList.add('snmp-target-field');
        }
        grid.append(field);
    }
    return panel;
}
