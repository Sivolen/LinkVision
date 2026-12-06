/** Shared compact editor. Saved credentials are never populated into fields. */
export function initSnmpSettings(root = document) {
    root.querySelectorAll('.snmp-settings').forEach(section => {
        let sequence = 0;
        let loadedDevice = null;
        const form = section.querySelector('form');
        const output = section.querySelector('output');
        const fields = section.querySelector('.snmp-fields');
        const english = document.documentElement.lang.startsWith('en');
        const text = (ru, en) => english ? en : ru;
        const endpoint = () => section.dataset.snmpScope === 'global' ? '/api/snmp/settings' : `/api/devices/${section.dataset.deviceId}/snmp`;
        const request = async (url, options = {}) => {
            const response = await fetch(url, {...options, headers: {'Content-Type':'application/json', 'X-CSRFToken':document.querySelector('meta[name="csrf-token"]')?.content || '', ...options.headers}});
            const body = await response.json();
            if (!response.ok) throw new Error(body.error || text('Ошибка запроса', 'Request failed'));
            return body;
        };
        const labels = {enabled:['Включить SNMP','Enable SNMP'],version:['Версия SNMP','SNMP version'],username:['Имя пользователя','Username'],security_level:['Уровень безопасности','Security level'],auth_protocol:['Аутентификация','Authentication'],priv_protocol:['Шифрование','Privacy'],context_name:['Контекст','Context name'],port:['UDP-порт','UDP port'],timeout:['Тайм-аут, с','Timeout, seconds'],retries:['Повторы','Retries'],allowed_networks:['Разрешённые сети (через запятую)','Allowed networks (comma separated)'],poll_interval:['Интервал опроса, с','Poll interval, seconds'],max_workers:['Параллельные опросы','Concurrent polls'],retention_days:['Хранение истории, дни','History retention, days'],warning_percent:['Повышенная загрузка, %','Warning utilization, %'],critical_percent:['Критическая загрузка, %','Critical utilization, %'],stale_seconds:['Данные устаревают через, с','Stale data after, seconds'],management_ip:['Management IP','Management IP'],community:['Community','Community'],auth_password:['Пароль аутентификации','Authentication passphrase'],priv_password:['Пароль шифрования','Privacy passphrase']};
        const labelFor = key => labels[key] ? text(...labels[key]) : key;
        const renderInterfaces = rows => {
            const namesById = new Map(rows.map(row => [row.id, row.name]));
            const device = section.dataset.deviceId;
            const list = section.querySelector('.snmp-interface-list');
            list.replaceChildren();
            for (const row of rows) {
                const line = document.createElement('div');
                line.className = 'd-block mt-2';
                const toggle = document.createElement('input');
                toggle.type = 'checkbox';
                toggle.className = 'form-check-input me-2';
                toggle.checked = row.monitoring_enabled;
                toggle.disabled = !row.active;
                const caption = document.createElement('span');
                caption.textContent = `${row.name || row.description}${row.details.lag?.is_aggregate ? ' · LAG' : ''} · ${row.metrics.state} · ${row.details.speed_bps ?? 'N/A'} bps`;
                if (row.details.lag) {
                    const membership = document.createElement('span');
                    membership.className='small d-block';
                    const names=(row.details.lag.member_ids || []).map(id=>namesById.get(id) || String(id));
                    membership.textContent=text('Участники: ','Members: ')+names.join(', ');
                    line.append(membership);
                }
                const label = document.createElement('label');
                label.append(toggle,caption);
                line.append(label);
                const speedLabel = document.createElement('label');
                speedLabel.className = 'form-label small d-block';
                speedLabel.textContent = text('Скорость вручную, бит/с','Speed override, bps');
                const speed = document.createElement('input');
                speed.type = 'number'; speed.min = '1'; speed.max = '10000000000000';
                speed.className = 'form-control form-control-sm';
                speed.value = row.speed_override ?? '';
                speed.placeholder = String(row.details.speed_bps || 'N/A');
                speedLabel.append(speed); line.append(speedLabel);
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
                    } catch(error) {
                        toggle.checked = !enabled;
                        if (device === section.dataset.deviceId) output.textContent = error.message;
                    } finally { toggle.disabled = !row.active; }
                });
                list.append(line);
            }
        };
        section.querySelector('.snmp-interfaces')?.addEventListener('click', async event => {
            const device=section.dataset.deviceId, button=event.currentTarget;
            button.disabled=true;
            output.textContent=text('Обнаружение интерфейсов…','Discovering interfaces…');
            try {
                const result=await request(`${endpoint()}/interfaces`,{method:'POST'});
                if(device!==section.dataset.deviceId) return;
                renderInterfaces(result.interfaces);
                output.textContent=text('Список обновлён','Inventory updated');
            } catch(error) {if(device===section.dataset.deviceId) output.textContent=error.message;}
            finally {button.disabled=false;}
        });
        const choices = {version:['2c','3'],security_level:['noAuthNoPriv','authNoPriv','authPriv'],auth_protocol:['SHA','SHA224','SHA256','SHA384','SHA512'],priv_protocol:['AES128','AES192','AES256']};
        const load = async () => {
            const device = section.dataset.deviceId;
            if (section.dataset.snmpScope !== 'global' && !device) return;
            const token = ++sequence;
            try {
                const body = await request(endpoint());
                if (token !== sequence || device !== section.dataset.deviceId) return;
                fields.replaceChildren();
                if (form.elements.mode) form.elements.mode.value = body.mode;
                for (const [key, fallback] of Object.entries(body.defaults)) {
                    if (section.dataset.snmpScope !== 'global' && ['allowed_networks','max_workers','retention_days','reconciliation_enabled','reconciliation_interval'].includes(key)) continue;
                    // Future scheduler controls become visible when their poller is implemented.
                    if (['reconciliation_enabled','reconciliation_interval','interface_refresh'].includes(key)) continue;
                    const label = document.createElement('label');
                    label.className = 'form-label d-block mt-2';
                    label.textContent = labelFor(key);
                    const input = document.createElement(choices[key] ? 'select' : 'input');
                    input.name = key;
                    input.className = choices[key] ? 'form-select' : 'form-control';
                    if (choices[key]) for (const value of choices[key]) input.add(new Option(value,value));
                    else input.type = typeof fallback === 'boolean' ? 'checkbox' : typeof fallback === 'number' ? 'number' : 'text';
                    const value = body.options[key] ?? fallback;
                    if (input.type === 'checkbox') { input.className = 'form-check-input ms-2'; input.checked = value; }
                    else input.value = Array.isArray(value) ? value.join(', ') : value;
                    if (section.dataset.snmpScope !== 'global') input.dataset.inherited = !(key in body.options);
                    input.addEventListener('change', () => { input.dataset.inherited = 'false'; });
                    label.append(input); fields.append(label);
                }
                for (const key of ['community','auth_password','priv_password']) {
                    const label = document.createElement('label'); label.className = 'form-label d-block mt-2'; label.textContent = labelFor(key);
                    const input = document.createElement('input'); input.type='password';input.autocomplete='new-password'; input.name=key; input.className='form-control';
                    input.placeholder=body.configured_secrets.includes(key) ? text('Сохранено', 'Saved') : '';
                    const clear = document.createElement('input'); clear.type='checkbox'; clear.name=`clear_${key}`; clear.className='form-check-input ms-2';
                    label.append(input, document.createTextNode(text('Удалить сохранённое', 'Delete saved value')), clear); fields.append(label);
                }
                loadedDevice = device;
                output.textContent = '';
                if (section.dataset.snmpScope !== 'global') {
                    const inventory = await request(`${endpoint()}/interfaces`);
                    if (token === sequence && device === section.dataset.deviceId) renderInterfaces(inventory.interfaces);
                }
            } catch(error) { output.textContent=error.message; }
        };
        section.addEventListener('toggle', () => { if(section.open) load(); });
        section.addEventListener('snmp-device-changed', () => { ++sequence; loadedDevice=null; fields.replaceChildren(); if(section.open) load(); });
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (section.dataset.snmpScope !== 'global' && loadedDevice !== section.dataset.deviceId) return;
            const options={}, secrets={};
            for(const input of fields.querySelectorAll('input,select')) {
                const key=input.name;
                if(key.startsWith('clear_')) {if(input.checked) secrets[key.slice(6)]=null; continue;}
                if(['community','auth_password','priv_password'].includes(key)) {if(input.value) secrets[key]=input.value;continue;}
                if(input.dataset.inherited==='true') continue;
                options[key]=key==='allowed_networks' ? input.value.split(',').map(s=>s.trim()).filter(Boolean) : input.type==='checkbox' ? input.checked : input.type==='number' ? Number(input.value) : input.value;
            }
            try { await request(endpoint(),{method:'PUT',body:JSON.stringify({mode:form.elements.mode?.value || 'individual',options,secrets})}); await load(); output.textContent=text('Сохранено','Saved'); }
            catch(error) {output.textContent=error.message;}
        });
        section.querySelector('.snmp-test')?.addEventListener('click',async event=>{
            const button=event.currentTarget, device=section.dataset.deviceId;
            button.disabled=true; output.textContent=text('Проверка…','Checking…');
            try {const result=await request(`${endpoint()}/test`,{method:'POST'}); if(device===section.dataset.deviceId) output.textContent=JSON.stringify(result,null,2);}
            catch(error) {if(device===section.dataset.deviceId) output.textContent=error.message;}
            finally {button.disabled=false;}
        });
    });
}
