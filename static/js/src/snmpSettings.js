import { createSnmpLayout, updateAccessVisibility } from './snmpFormLayout.js';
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
        const labels = {enabled:['Включить SNMP','Enable SNMP'],version:['Версия SNMP','SNMP version'],username:['Имя пользователя','Username'],security_level:['Уровень безопасности','Security level'],auth_protocol:['Аутентификация','Authentication'],priv_protocol:['Шифрование','Privacy'],context_name:['Контекст','Context name'],port:['UDP-порт','UDP port'],timeout:['Тайм-аут, с','Timeout, seconds'],retries:['Повторы','Retries'],allowed_networks:['Разрешённые сети (через запятую)','Allowed networks (comma separated)'],poll_interval:['Интервал опроса, с','Poll interval, seconds'],max_workers:['Параллельные опросы','Concurrent polls'],retention_days:['Хранение истории, дни','History retention, days'],warning_percent:['Повышенная загрузка, %','Warning utilization, %'],critical_percent:['Критическая загрузка, %','Critical utilization, %'],stale_seconds:['Данные устаревают через, с','Stale data after, seconds'],management_ip:['Management IP','Management IP'],community:['Community','Community'],auth_password:['Пароль аутентификации','Authentication passphrase'],priv_password:['Пароль шифрования','Privacy passphrase']};
        labels.interface_refresh=['Интервал обновления интерфейсов, с','Interface refresh interval, seconds'];
        const labelFor = key => labels[key] ? text(...labels[key]) : key;
        let inventoryRows=[], interfaceLimit=25;
        const search=section.querySelector('[data-snmp-interface-search]');
        const more=section.querySelector('.snmp-interface-more');
        const paintInterfaces = () => {
            const device=section.dataset.deviceId;
            const list=section.querySelector('.snmp-interface-list');
            if(!list)return;
            const namesById=new Map(inventoryRows.map(row=>[row.id,row.name]));
            const term=(search?.value || '').trim().toLocaleLowerCase();
            const rows=inventoryRows.filter(row=>`${row.name} ${row.description} ${row.details.alias || ''} ${row.mac}`.toLocaleLowerCase().includes(term)).sort((a,b)=>Number(!!b.details.lag?.is_aggregate)-Number(!!a.details.lag?.is_aggregate));
            list.replaceChildren();
            const count=section.querySelector('[data-snmp-interface-count]');if(count)count.textContent=String(inventoryRows.length);
            if(!rows.length){const empty=document.createElement('p');empty.className='snmp-section-note';empty.textContent=term?text('Интерфейсы не найдены','No matching interfaces'):text('Список ещё не получен. Нажмите «Обновить».','No inventory yet. Select Refresh.');list.append(empty);}
            if(more)more.hidden=rows.length<=interfaceLimit;
            for(const row of rows.slice(0,interfaceLimit)){
                const line=document.createElement('details');line.className='snmp-port-row';
                const summary=document.createElement('summary');
                const toggle=document.createElement('input');toggle.type='checkbox';toggle.className='form-check-input';toggle.checked=row.monitoring_enabled;toggle.disabled=!row.active;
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
                const speed=document.createElement('input');speed.type='number';speed.min='1';speed.max='10000000000000';speed.className='form-control form-control-sm';speed.value=row.speed_override ?? '';speed.placeholder=String(row.details.speed_bps || 'N/A');
                speedLabel.append(speed);body.append(speedLabel);line.append(summary,body);
                speed.addEventListener('change', async () => {
                    const value = speed.value === '' ? null : Number(speed.value);
                    try {
                        await request(`/api/interfaces/${row.id}/snmp/monitor`, {method:'PUT',body:JSON.stringify({speed_override:value})});
                        row.speed_override = value;
                    } catch(error) {
                        speed.value = row.speed_override ?? '';
                        if(device === section.dataset.deviceId) output.textContent = error.message;
                    }
                });
                toggle.addEventListener('change', async () => {
                    const enabled = toggle.checked;
                    toggle.disabled = true;
                    try {
                        await request(`/api/interfaces/${row.id}/snmp/monitor`, {method:'PUT',body:JSON.stringify({enabled})});
                        row.monitoring_enabled=enabled;
                    } catch(error) {
                        toggle.checked = !enabled;
                        if (device === section.dataset.deviceId) output.textContent = error.message;
                    } finally { toggle.disabled = !row.active; }
                });
                list.append(line);
            }
        };
        const renderInterfaces=rows=>{inventoryRows=rows;paintInterfaces();};
        search?.addEventListener('input',()=>{interfaceLimit=25;paintInterfaces();});
        more?.addEventListener('click',()=>{interfaceLimit+=25;paintInterfaces();});
        section.querySelector('.snmp-interfaces')?.addEventListener('click', async event => {
            const device=section.dataset.deviceId, button=event.currentTarget;
            button.disabled=true;
            output.textContent=text('Обнаружение интерфейсов…','Discovering interfaces…');
            try {
                const result=await request(`${endpoint()}/interfaces`,{method:'POST'});
                if(device!==section.dataset.deviceId) return;
                renderInterfaces(result.interfaces);
                const inventory=section.querySelector('.snmp-inventory');if(inventory)inventory.open=true;
                showInventoryState(result.refresh);
                showLagComparison(result.lag_comparison);
                output.textContent=text('Список обновлён','Inventory updated');
            } catch(error) {if(device===section.dataset.deviceId) output.textContent=error.message;}
            finally {button.disabled=false;}
        });
        const inventoryState=section.querySelector('.snmp-inventory-state');
        const showInventoryState = state => {
            if(!inventoryState || !state)return;
            const names={idle:text('Не запускалось','Not started'),queued:text('В очереди','Queued'),running:text('Обновляется…','Refreshing…'),complete:text('Обновлено','Updated'),failed:text('Ошибка обновления','Refresh failed'),cancelled:text('Отменено','Cancelled'),unsupported:text('IF-MIB не поддерживается','IF-MIB unsupported')};
            inventoryState.textContent=`${names[state.status] || state.status}${state.last_success?' · '+new Date(state.last_success*1000).toLocaleString():''}${state.error?' · '+state.error:''}`;
        };
        const showLagComparison = comparison => {
            let panel=section.querySelector('[data-lag-comparison]');
            if(!panel){panel=document.createElement('details');panel.dataset.lagComparison='';panel.className='snmp-lag-comparison small';section.querySelector('[data-snmp-lag-panel]')?.append(panel);}
            panel.replaceChildren();panel.hidden=!comparison || comparison.status!=='changed';
            if(panel.hidden)return;
            const heading=document.createElement('summary');
            heading.textContent=text('Изменился состав LAG','LAG membership changed');panel.append(heading);
            for(const change of comparison.changes){
                const row=document.createElement('div');
                row.textContent=change.name+(change.created?text(' · новый агрегат',' · new aggregate'):change.missing?text(' · агрегат не обнаружен',' · aggregate not found'):'')+(change.added.length?text(' · добавлены: ',' · added: ')+change.added.join(', '):'')+(change.removed.length?text(' · отсутствуют: ',' · missing: ')+change.removed.join(', '):'');panel.append(row);
            }
            if(comparison.observed_at){const time=document.createElement('div');time.textContent=new Date(comparison.observed_at*1000).toLocaleString();panel.append(time);}
            if(comparison.status==='changed'){
                const note=document.createElement('p');note.className='mb-1';note.textContent=text('Принятие меняет только эталон сверки. Связи карты и мониторинг не изменятся.','Accepting only changes the comparison baseline. Map links and monitoring are preserved.');
                const button=document.createElement('button');button.type='button';button.className='btn btn-outline-secondary btn-sm';button.textContent=text('Принять текущий состав','Accept current membership');
                const device=section.dataset.deviceId;
                button.addEventListener('click',async()=>{button.disabled=true;try{const result=await request(`/api/devices/${device}/snmp/lag/accept`,{method:'POST',body:JSON.stringify({fingerprint:comparison.fingerprint})});if(device===section.dataset.deviceId)showLagComparison(result.lag_comparison);}catch(error){if(device===section.dataset.deviceId)output.textContent=error.message;}finally{button.disabled=false;}});
                panel.append(note,button);
            }
        };
        const refreshInventory = async (device,token) => {
            const inventory=await request(`/api/devices/${device}/snmp/interfaces`);
            if(token!==sequence || device!==section.dataset.deviceId)return;
            showInventoryState(inventory.refresh);
            showLagComparison(inventory.lag_comparison);
            const list=section.querySelector('.snmp-interface-list');
            if(!list.contains(document.activeElement))renderInterfaces(inventory.interfaces);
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
            try {
                const body = await request(endpoint());
                if (token !== sequence || device !== section.dataset.deviceId) return;
                fields.replaceChildren();
                const global=section.dataset.snmpScope==='global';
                const layout=createSnmpLayout(fields,text,global);
                if (form.elements.mode) form.elements.mode.value = body.mode;
                for (const [key, fallback] of Object.entries(body.defaults)) {
                    if(global && (SCHEDULE_KEYS.has(key) || ALERT_KEYS.has(key) || key==='management_ip'))continue;
                    if(!global && GLOBAL_ONLY_KEYS.has(key))continue;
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
                    const caption=document.createElement('label');caption.textContent=labelFor(key);caption.className='snmp-secret-caption';
                    const input=document.createElement('input');input.type='password';input.autocomplete='new-password';input.name=key;input.className='form-control';input.id=`snmp-${section.dataset.snmpScope}-${key}`;caption.htmlFor=input.id;
                    input.placeholder=body.configured_secrets.includes(key)?text('Сохранено','Saved'):mode?text('Наследовать, если не задано','Inherit when empty'):'';
                    const clear=document.createElement('input');clear.type='checkbox';clear.name=`clear_${key}`;clear.className='form-check-input';clear.setAttribute('aria-label',text('Удалить сохранённое: ','Delete saved value: ')+labelFor(key));
                    const clearLabel=document.createElement('label');clearLabel.className='snmp-secret-clear';const clearText=document.createElement('span');clearText.textContent=text('Удалить сохранённое','Delete saved value');clearLabel.append(clear,clearText);
                    label.append(caption,input,clearLabel);layout.append(key,label);
                }
                layout.order();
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
                if (section.dataset.snmpScope !== 'global') {
                    await refreshInventory(device,token);
                }
                return true;
            } catch(error) {if(token===sequence && device===section.dataset.deviceId)output.textContent=error.message;return false;}
        };
        section.addEventListener('toggle', event => { if(event.target===section && isOpen())load(); });
        section.addEventListener('snmp-device-changed', () => { ++sequence; loadedDevice=null; fields.replaceChildren();inventoryRows=[];interfaceLimit=25;if(search)search.value='';section.querySelector('[data-snmp-lag-panel]')?.replaceChildren();section.querySelector('.snmp-interface-list')?.replaceChildren();const inventory=section.querySelector('.snmp-inventory');if(inventory)inventory.open=false;if(isOpen()) load(); });
        fields.addEventListener('change',()=>updateAccessVisibility(fields,!mode || mode.value==='individual'));
        if(section.dataset.snmpScope==='global')load();
        form.addEventListener('input',()=>{if(saveState)saveState.textContent=text('Есть несохранённые изменения','Unsaved changes');});
        form.addEventListener('keydown',event=>{if(event.key==='Enter' && event.target.closest('.snmp-inventory') && event.target.tagName==='INPUT'){event.preventDefault();if(event.target.type!=='search')event.target.blur();}});
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if(submit.disabled)return;
            if (section.dataset.snmpScope !== 'global' && loadedDevice !== section.dataset.deviceId) return;
            const {options,secrets}=profileChanges(fields.querySelectorAll('input,select'));
            submit.disabled=true;
            const device=section.dataset.deviceId, token=sequence, url=endpoint();
            try {await request(url,{method:'PUT',body:JSON.stringify({mode:form.elements.mode?.value || 'individual',options,secrets})});if(token!==sequence || device!==section.dataset.deviceId)return;const refreshed=await load();if(refreshed && device===section.dataset.deviceId){output.textContent=text('Сохранено','Saved');if(saveState)saveState.textContent=output.textContent;}}
            catch(error) {if(token===sequence && device===section.dataset.deviceId)output.textContent=error.message;}
            finally {if(device===section.dataset.deviceId)submit.disabled=false;}
        });
        section.querySelector('.snmp-test')?.addEventListener('click',async event=>{
            const button=event.currentTarget, device=section.dataset.deviceId;
            button.disabled=true; output.textContent=text('Проверка…','Checking…');
            try {const result=await request(`${endpoint()}/test`,{method:'POST'}); if(device===section.dataset.deviceId) renderConnectionResult(output,result,text);}
            catch(error) {if(device===section.dataset.deviceId) output.textContent=error.message;}
            finally {button.disabled=false;}
        });
    });
}
