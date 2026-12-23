import { createSnmpLayout, updateAccessVisibility } from './snmpFormLayout.js';
import { publicErrorMessage } from './i18n/i18n.js';
import { createManagementAddressField } from './snmpManagementAddress.js';
import { stateLabel, rateLabel, renderConnectionResult } from './modal/snmpPresentation.js';
import { createScheduleFields, createAlertFields, ALERT_KEYS, profileChanges, SCHEDULE_KEYS, GLOBAL_ONLY_KEYS } from './snmpScheduleForm.js';
/** Shared compact editor. Saved credentials are never populated into fields. */
export function initSnmpSettings(root = document) {
    root.querySelectorAll('.snmp-settings').forEach(section => {
        if(section.dataset.initialized)return;
        section.dataset.initialized='true';
        const isOpen=()=>section.tagName!=='DETAILS' || section.open;
        let sequence = 0;
        let loadedDevice = null;
        const form = section.querySelector('form');
        const output = section.querySelector('output');
        const submit=form.querySelector('[type="submit"]');
        const saveState=section.querySelector('[data-snmp-save-state]');
        submit.disabled=true;
        const fields = section.querySelector('.snmp-fields');
        const english = document.documentElement.lang.startsWith('en');
        const text = (ru, en) => english ? en : ru;
        const mode = form.elements.mode;
        const access = mode ? document.createElement('details') : null;
        const modeNote = mode ? document.createElement('p') : null;
        if(access){
            access.className='snmp-individual-access';
            const summary=document.createElement('summary');summary.textContent=text('Параметры индивидуального доступа','Individual access parameters');
            fields.before(modeNote,access);access.append(summary,fields);
            modeNote.className='snmp-mode-note';
        }
        const updateAccessMode = () => {
            if(!mode)return;
            access.hidden=mode.value!=='individual';
            modeNote.textContent=mode.value==='inherit'?text('Используются сохранённые глобальные настройки SNMP.','Saved global SNMP settings are used.'):mode.value==='disabled'?text('SNMP для этого устройства отключён.','SNMP is disabled for this device.'):text('Изменённые параметры заменяют глобальные. Неизменённые наследуются.','Changed parameters override global settings. Unchanged parameters are inherited.');
            updateAccessVisibility(fields,mode.value==='individual');
            const badge=section.querySelector('[data-snmp-profile-state]');
            if(badge)badge.textContent=mode.options[mode.selectedIndex]?.textContent || '';
        };
        mode?.addEventListener('change',()=>{updateAccessMode();access.open=mode.value==='individual';});
        const endpoint = () => section.dataset.snmpScope === 'global' ? '/api/snmp/settings' : `/api/devices/${section.dataset.deviceId}/snmp`;
        const request = async (url, options = {}) => {
            const response = await fetch(url, {...options, headers: {'Content-Type':'application/json', 'X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || '', ...options.headers}});
            const body = await response.json();
            if (!response.ok) {
                const errors={
                    snmp_key_missing:text('На сервере не настроен ключ шифрования SNMP. Обратитесь к администратору.','SNMP encryption is not configured on the server. Contact an administrator.'),
                    snmp_key_invalid:text('На сервере задан некорректный ключ шифрования SNMP.','The server SNMP encryption key is invalid.'),
                    snmp_key_mismatch:text('Сохранённые данные SNMP не расшифровываются. Нужен прежний ключ шифрования.','Saved SNMP credentials cannot be decrypted. Restore the original encryption key.'),
                    snmp_invalid_configuration:text('Проверьте параметры SNMP: некорректное значение в настройках.','Check SNMP settings: a configuration value is invalid.'),
                };
                throw new Error(errors[body.error_code] || body.error || text('Ошибка запроса', 'Request failed'));
            }
            return body;
        };
        const labels = {enabled:['Включить SNMP','Enable SNMP'],version:['Версия SNMP','SNMP version'],username:['Имя пользователя','Username'],security_level:['Уровень безопасности','Security level'],auth_protocol:['Аутентификация','Authentication'],priv_protocol:['Шифрование','Privacy'],context_name:['Контекст','Context name'],port:['UDP-порт','UDP port'],timeout:['Тайм-аут, с','Timeout, seconds'],retries:['Повторы','Retries'],allowed_networks:['Разрешённые сети (через запятую)','Allowed networks (comma separated)'],poll_interval:['Интервал опроса, с','Poll interval, seconds'],max_workers:['Параллельные опросы','Concurrent polls'],retention_days:['Хранение истории, дни','History retention, days'],warning_percent:['Повышенная загрузка, %','Warning utilization, %'],critical_percent:['Критическая загрузка, %','Critical utilization, %'],stale_seconds:['Данные устаревают через, с','Stale data after, seconds'],management_ip:['IP управления','Management IP'],community:['Community','Community'],auth_password:['Пароль аутентификации','Authentication passphrase'],priv_password:['Пароль шифрования','Privacy passphrase']};
        labels.interface_refresh=['Интервал обновления интерфейсов, с','Interface refresh interval, seconds'];
        labels.access_allowed = ['Разрешить SNMP-запросы во всех профилях', 'Allow SNMP requests for all profiles'];
        labels.periodic_polling = ['Разрешить периодический SNMP-опрос', 'Allow scheduled SNMP polling'];
        const labelFor = key => labels[key] ? text(...labels[key]) : key;
        let inventoryRows=[], interfaceLimit=25;
        let inventoryCanEdit=false;
        const canChangeInventory=()=>inventoryCanEdit && window.canEditMap!==false && window.dragLocked!==true;
        const refreshButton=section.querySelector('.snmp-interfaces');
        const searchLabel=section.querySelector('[data-snmp-interface-search-label]');
        const inventoryHelp=section.querySelector('#snmpInventoryHelp');
        const search=section.querySelector('[data-snmp-interface-search]');
        const more=section.querySelector('.snmp-interface-more');
        const paintInterfaces = () => {
            const device=section.dataset.deviceId;
            const list=section.querySelector('.snmp-interface-list');
            if(!list)return;
            const hasRows=inventoryRows.length>0;
            if(search)search.hidden=!hasRows;
            if(searchLabel)searchLabel.hidden=!hasRows;
            if(inventoryHelp)inventoryHelp.hidden=!hasRows;
            if(refreshButton){refreshButton.disabled=!canChangeInventory();refreshButton.title=canChangeInventory()?text('Получить актуальный список с устройства','Retrieve the current inventory from the device'):text('Для обновления нужны права редактирования и разблокированная карта','Refreshing requires edit access and an unlocked map');}
            const namesById=new Map(inventoryRows.map(row=>[row.id,row.name]));
            const term=(search?.value || '').trim().toLocaleLowerCase();
            const rows=inventoryRows.filter(row=>`${row.name} ${row.description} ${row.details.alias || ''} ${row.mac}`.toLocaleLowerCase().includes(term)).sort((a,b)=>Number(!!b.details.lag?.is_aggregate)-Number(!!a.details.lag?.is_aggregate));
            list.replaceChildren();
            const count=section.querySelector('[data-snmp-interface-count]');if(count){count.textContent=String(inventoryRows.length);count.hidden=!hasRows;}
            if(!rows.length){const empty=document.createElement('p');empty.className='snmp-section-note';empty.textContent=term?text('Интерфейсы не найдены','No matching interfaces'):text('Список интерфейсов пока пуст.','No interfaces have been retrieved yet.');list.append(empty);}
            if(more)more.hidden=rows.length<=interfaceLimit;
            for(const row of rows.slice(0,interfaceLimit)){
                const line=document.createElement('details');line.className='snmp-port-row';
                const summary=document.createElement('summary');
                const toggle=document.createElement('input');toggle.type='checkbox';toggle.className='form-check-input';toggle.checked=row.monitoring_enabled;toggle.disabled=!row.active || !canChangeInventory();
                toggle.setAttribute('aria-label',text('Отдельный мониторинг: ','Standalone monitoring: ')+(row.name || row.description));
                toggle.title=text('Отдельный опрос порта. Статистика связей карты использует собственные привязки.','Standalone polling. Map links use their own monitoring bindings.');
                const caption=document.createElement('span');caption.className='snmp-port-name';caption.textContent=(row.name || row.description)+(row.details.lag?.is_aggregate?' · LAG':'');caption.title=row.description || row.name;
                const state=document.createElement('span');state.className='snmp-port-state';state.textContent=stateLabel(row.metrics.state,text);
                const rate=document.createElement('small');rate.textContent=rateLabel(row.speed_override ?? row.details.speed_bps,text);
                const monitoring=document.createElement('label');monitoring.className='snmp-port-monitor';
                const monitoringCaption=document.createElement('span');monitoringCaption.textContent=text('Мониторинг интерфейса','Monitor interface');
                monitoring.append(toggle,monitoringCaption);
                monitoring.addEventListener('click',event=>event.stopPropagation());
                summary.append(caption,state,rate,monitoring);
                const body=document.createElement('div');body.className='snmp-port-options';
                if(row.description && row.description!==row.name){const note=document.createElement('p');note.textContent=row.description;body.append(note);}
                if(row.details.alias && row.details.alias!==row.description){const alias=document.createElement('p');alias.textContent=row.details.alias;body.append(alias);}
                if(row.details.lag?.is_aggregate){const membership=document.createElement('p');const members=(row.details.lag.member_ids || []).map(id=>namesById.get(id) || String(id));membership.textContent=members.length?text('Участники: ','Members: ')+members.join(', '):text('Состав портов не получен по SNMP','Port membership was not retrieved via SNMP');body.append(membership);}
                const speedLabel=document.createElement('label');speedLabel.className='form-label small';speedLabel.textContent=text('Скорость вручную, бит/с','Speed override, bps');
                const speed=document.createElement('input');speed.type='number';speed.min='1';speed.max='10000000000000';speed.className='form-control form-control-sm';speed.value=row.speed_override ?? '';speed.placeholder=String(row.details.speed_bps || 'N/A');speed.disabled=!canChangeInventory();
                speedLabel.append(speed);body.append(speedLabel);line.append(summary,body);
                speed.addEventListener('change', async () => {
                    if(!canChangeInventory())return;
                    const value = speed.value === '' ? null : Number(speed.value);
                    try {
                        await request(`/api/interfaces/${row.id}/snmp/monitor`, {method:'PUT',body:JSON.stringify({speed_override:value})});
                        row.speed_override = value;
                    } catch(error) {
                        speed.value = row.speed_override ?? '';
                        if(device === section.dataset.deviceId) output.textContent = publicErrorMessage(error);
                    }
                });
                toggle.addEventListener('change', async () => {
                    if(!canChangeInventory())return;
                    const enabled = toggle.checked;
                    toggle.disabled = true;
                    try {
                        await request(`/api/interfaces/${row.id}/snmp/monitor`, {method:'PUT',body:JSON.stringify({enabled})});
                        row.monitoring_enabled=enabled;
                    } catch(error) {
                        toggle.checked = !enabled;
                        if (device === section.dataset.deviceId) output.textContent = publicErrorMessage(error);
                    } finally { toggle.disabled = !row.active || !canChangeInventory(); }
                });
                list.append(line);
            }
        };
        const renderInterfaces=rows=>{inventoryRows=rows;paintInterfaces();};
        search?.addEventListener('input',()=>{interfaceLimit=25;paintInterfaces();});
        more?.addEventListener('click',()=>{interfaceLimit+=25;paintInterfaces();});
        section.querySelector('.snmp-interfaces')?.addEventListener('click', async event => {
            if(!canChangeInventory())return;
            const device=section.dataset.deviceId, button=event.currentTarget;
            button.disabled=true;
            output.textContent=text('Обнаружение интерфейсов…','Discovering interfaces…');
            try {
                const result=await request(`${endpoint()}/interfaces`,{method:'POST'});
                if(device!==section.dataset.deviceId) return;
                renderInterfaces(result.interfaces);
                const inventory=section.querySelector('.snmp-inventory');if(inventory)inventory.open=true;
                showInventoryState(result.refresh);
                output.textContent=text('Список обновлён','Inventory updated');
            } catch(error) {if(device===section.dataset.deviceId) output.textContent=publicErrorMessage(error);}
            finally {button.disabled=!canChangeInventory();}
        });
        const inventoryState=section.querySelector('.snmp-inventory-state');
        const showInventoryState = state => {
            if(!inventoryState || !state)return;
            const names={idle:text('Не запускалось','Not started'),queued:text('В очереди','Queued'),running:text('Обновляется…','Refreshing…'),complete:text('Обновлено','Updated'),failed:text('Ошибка обновления','Refresh failed'),cancelled:text('Отменено','Cancelled'),unsupported:text('IF-MIB не поддерживается','IF-MIB unsupported')};
            inventoryState.textContent=`${names[state.status] || state.status}${state.last_success?' · '+new Date(state.last_success*1000).toLocaleString():''}${state.error?' · '+state.error:''}`;
        };
        const refreshInventory = async (device,token) => {
            const inventory=await request(`/api/devices/${device}/snmp/interfaces`);
            if(token!==sequence || device!==section.dataset.deviceId)return;
            inventoryCanEdit=inventory.can_edit!==false;
            showInventoryState(inventory.refresh);
            const list=section.querySelector('.snmp-interface-list');
            if(!canChangeInventory() || !list.contains(document.activeElement))renderInterfaces(inventory.interfaces);
            return inventory;
        };
        if(section.dataset.snmpScope!=='global')window.socket?.on('snmp_inventory_updated',data=>{
            if(isOpen() && Number(data.device_id)===Number(section.dataset.deviceId))refreshInventory(section.dataset.deviceId,sequence).catch(()=>{});
        });
        const choices = {version:['2c','3'],security_level:['noAuthNoPriv','authNoPriv','authPriv'],auth_protocol:['SHA','SHA224','SHA256','SHA384','SHA512'],priv_protocol:['AES128','AES192','AES256']};
        const load = async () => {
            const device = section.dataset.deviceId;
            if (section.dataset.snmpScope !== 'global' && !device) return;
            const token = ++sequence;
            submit.disabled=true;
            if(section.dataset.snmpScope!=='global'){
                try{
                    const inventory=await refreshInventory(device,token);
                    if(!inventory || token!==sequence)return false;
                    form.hidden=!canChangeInventory();
                    if(form.hidden){const badge=section.querySelector('[data-snmp-profile-state]');if(badge)badge.textContent=text('Только просмотр','Read only');output.textContent='';return true;}
                }catch(error){
                    if(token===sequence && device===section.dataset.deviceId){
                        if(inventoryState)inventoryState.textContent=publicErrorMessage(error);
                        paintInterfaces();
                    }
                }
            }
            try {
                const body = await request(endpoint());
                if (token !== sequence || device !== section.dataset.deviceId) return;
                fields.replaceChildren();
                const global=section.dataset.snmpScope==='global';
                const layout=createSnmpLayout(fields,text,global);
                if (form.elements.mode) form.elements.mode.value = body.mode;
                for (const [key, fallback] of Object.entries(body.defaults)) {
                    if(global && (SCHEDULE_KEYS.has(key) || ALERT_KEYS.has(key) || key==='management_ip'))continue;
                    if(!global && (GLOBAL_ONLY_KEYS.has(key) || key === 'access_allowed'))continue;
                    if(key==='management_ip'){
                        const field=createManagementAddressField(body.options[key] || '',body.device_addresses,text);
                        field.input.dataset.inherited=!(key in body.options);
                        layout.append(key,field.element);
                        continue;
                    }
                    const label = document.createElement('label');
                    label.className = 'form-label d-block mt-2';
                    label.textContent = labelFor(key);
                    const input = document.createElement(choices[key] ? 'select' : 'input');
                    input.name = key;
                    input.className = choices[key] ? 'form-select' : 'form-control';
                    if (choices[key]) for (const value of choices[key]) input.add(new Option(value,value));
                    else input.type = typeof fallback === 'boolean' ? 'checkbox' : typeof fallback === 'number' ? 'number' : 'text';
                    const value = body.options[key] ?? body.inherited_options?.[key] ?? fallback;
                    if (input.type === 'checkbox') { input.className = 'form-check-input ms-2'; input.checked = value; }
                    else input.value = Array.isArray(value) ? value.join(', ') : value;
                    if (section.dataset.snmpScope !== 'global') input.dataset.inherited = !(key in body.options);
                    input.addEventListener('change', () => { input.dataset.inherited = 'false'; });
                    if(input.type==='checkbox')label.classList.add('snmp-field-switch');
                    if(global && input.type==='checkbox')label.classList.add('form-switch');
                    if(key==='allowed_networks'){
                        input.placeholder=text('Сети не заданы','No networks configured');
                        const help=document.createElement('small');help.className='d-block text-muted mt-1';
                        help.textContent=text('Укажите подсети управления в формате CIDR, например 10.0.0.0/8. При пустом списке запросы SNMP запрещены. Адрес устройства должен входить хотя бы в одну подсеть.','Enter management networks in CIDR notation, for example 10.0.0.0/8. An empty list blocks SNMP requests. Each device address must belong to an allowed network.');
                        const saved=document.createElement('small');saved.className='d-block mt-1';
                        const networks=body.options.allowed_networks || [];
                        saved.textContent=networks.length
                            ? text('Сохранённые сети: ','Saved networks: ')+networks.join(', ')
                            : text('Сохранённый список пуст. Введите свои сети и нажмите «Сохранить».','The saved list is empty. Enter your networks and select Save.');
                        saved.classList.toggle('text-danger',!networks.length);
                        label.append(input,help,saved);
                    } else label.append(input);
                    layout.append(key,label);
                }
                for (const key of ['community','auth_password','priv_password']) {
                    const label=document.createElement('div');label.className='form-label d-block mt-2';
                    const saved = body.configured_secrets.includes(key);
                    const caption = document.createElement('label');
                    caption.textContent = saved ? `${labelFor(key)} · ${text('Сохранено','Saved')}` : labelFor(key);
                    caption.className = 'snmp-secret-caption';
                    const input=document.createElement('input');input.type='password';input.autocomplete='new-password';input.name=key;input.className='form-control';input.id=`snmp-${section.dataset.snmpScope}-${key}`;caption.htmlFor=input.id;
                    // This is a fixed display mask. The empty value preserves the saved secret on submit.
                    input.placeholder = saved ? '••••••••' : mode ? text('Наследовать, если не задано','Inherit when empty') : '';
                    const clear=document.createElement('input');clear.type='checkbox';clear.name=`clear_${key}`;clear.className='form-check-input';clear.setAttribute('aria-label',text('Удалить сохранённое: ','Delete saved value: ')+labelFor(key));
                    const clearLabel=document.createElement('label');clearLabel.className='snmp-secret-clear';const clearText=document.createElement('span');clearText.textContent=text('Удалить сохранённое','Delete saved value');clearLabel.append(clear,clearText);
                    label.append(caption,input,clearLabel);layout.append(key,label);
                }
                layout.order();
                if (body.credential_profile) {
                    const profile = document.createElement('p');
                    profile.className = 'small text-muted mb-1';
                    profile.textContent = text('Профиль Discovery · ', 'Discovery profile · ') + body.credential_profile;
                    fields.prepend(profile);
                }
                updateAccessVisibility(fields,!mode || mode.value==='individual');
                if(global){
                    const targets=await request('/api/snmp/schedule-targets');
                    if(token!==sequence || device!==section.dataset.deviceId)return;
                    fields.append(createScheduleFields(body,targets,text,{expanded:true}),createAlertFields(body,text,{expanded:true}));
                }
                updateAccessMode();
                loadedDevice = device;
                submit.disabled=false;
                if(saveState)saveState.textContent='';
                output.textContent = '';
                return true;
            } catch(error) {if(token===sequence && device===section.dataset.deviceId)output.textContent=publicErrorMessage(error);return false;}
        };
        section.addEventListener('toggle', event => {
            if(event.target!==section || !isOpen())return;
            if(loadedDevice!==section.dataset.deviceId)load();
            else {
                const device=section.dataset.deviceId,token=sequence;
                refreshInventory(device,token).catch(error=>{if(token===sequence && device===section.dataset.deviceId && inventoryState)inventoryState.textContent=publicErrorMessage(error);});
            }
        });
        section.addEventListener('snmp-device-changed', () => { ++sequence; loadedDevice=null; fields.replaceChildren();inventoryRows=[];inventoryCanEdit=false;interfaceLimit=25;if(search)search.value='';paintInterfaces();if(inventoryState)inventoryState.textContent='';const inventory=section.querySelector('.snmp-inventory');if(inventory)inventory.open=false;if(isOpen()) load(); });
        if(section.dataset.snmpScope!=='global'){
            const reloadPermissions=()=>{if(section.dataset.deviceId && isOpen())load();};
            window.addEventListener?.('linkvision:drag-lock-changed',reloadPermissions);
            window.addEventListener?.('linkvision:edit-permission-changed',reloadPermissions);
        }
        fields.addEventListener('change',()=>updateAccessVisibility(fields,!mode || mode.value==='individual'));
        if(section.dataset.snmpScope==='global')load();
        form.addEventListener('input',event=>{if(saveState && event.target.name)saveState.textContent=text('Есть несохранённые изменения','Unsaved changes');});
        section.addEventListener('keydown',event=>{if(event.key==='Enter' && event.target.closest('.snmp-inventory') && event.target.tagName==='INPUT'){event.preventDefault();if(event.target.type!=='search')event.target.blur();}});
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if(submit.disabled)return;
            if (section.dataset.snmpScope !== 'global' && loadedDevice !== section.dataset.deviceId) return;
            const {options,secrets}=profileChanges(fields.querySelectorAll('input,select'));
            submit.disabled=true;
            const device=section.dataset.deviceId, token=sequence, url=endpoint();
            try {await request(url,{method:'PUT',body:JSON.stringify({mode:form.elements.mode?.value || 'individual',options,secrets})});if(token!==sequence || device!==section.dataset.deviceId)return;const refreshed=await load();if(refreshed && device===section.dataset.deviceId){const saved=text('Сохранено','Saved');output.textContent=saveState?'':saved;if(saveState)saveState.textContent=saved;}}
            catch(error) {if(token===sequence && device===section.dataset.deviceId)output.textContent=publicErrorMessage(error);}
            finally {if(device===section.dataset.deviceId)submit.disabled=false;}
        });
        section.querySelector('.snmp-test')?.addEventListener('click',async event=>{
            const button=event.currentTarget, device=section.dataset.deviceId;
            button.disabled=true; output.textContent=text('Проверка…','Checking…');
            try {const result=await request(`${endpoint()}/test`,{method:'POST'}); if(device===section.dataset.deviceId) renderConnectionResult(output,result,text);}
            catch(error) {if(device===section.dataset.deviceId) output.textContent=publicErrorMessage(error);}
            finally {button.disabled=false;}
        });
    });
}
