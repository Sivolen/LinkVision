import { discoveryReason } from './discoveryReasons.js';
import { createPreview } from './smartLayout/preview.js';
import { relativeControl, controlPosition } from './linkGeometry.js';
import { captureTopology } from './smartLayout/snapshot.js';
import { layoutDevice, downloadLayoutReport, layoutSettings } from './smartLayout/input.js';
import { setMapCovered } from './mapPresentation.js';

export function initNetworkDiscovery(cy, mapId) {
    const modal = document.getElementById('snmpBatchModal');
    const root = modal?.querySelector('[data-network-panel]');
    if (!root) return () => {};
    const fields = new Map();
    const field = name => {
        if (!fields.has(name)) fields.set(name, root.querySelector(`[data-network-${name}]`));
        return fields.get(name);
    };
    const en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    const labels = { queued: t('В очереди', 'Queued'), running: t('Выполняется', 'Running'), cancelling: t('Отменяется', 'Cancelling'),
        cancelled: t('Отменено', 'Cancelled'), completed: t('Завершено', 'Completed'),
        completed_with_warnings: t('Завершено с предупреждениями', 'Completed with warnings'), failed: t('Ошибка', 'Failed'), imported: t('Импортировано', 'Imported'),
        existing: t('На карте', 'Existing'), new: t('Новое', 'New'), conflict: t('Конфликт', 'Conflict'),
        confirmed: t('Подтверждено', 'Confirmed'), observed: t('Обнаружено', 'Observed'), manual: t('Вручную', 'Manual') };
    const controller = new AbortController(), events = { signal: controller.signal };
    const active = job => ['queued', 'running', 'cancelling'].includes(job?.status);
    let joined, refreshing, starting = false, cancelling = false;
    let saving = false, tab = 'devices', jobEpoch = 0, searchTimer, detailId;
    let setupRequested = false;
    const dirtyPages = new Set(['devices', 'links']);
    const pages = { devices: 0, links: 0 }, pageSize = 25;
    const collator = new Intl.Collator(undefined, { numeric: true });
    const details = new Map();
    let deviceIndex = new Map();
    let metadataLoaded = false;
    let current, timer, types = [], worker, workerDeadline, preview, layout, importing = false, generation = 0;
    let currentMapAvailable = Boolean(mapId && !window.initialMapLocked);
    const status = text => {
        field('status').textContent = root.dataset.message = text;
        field('import-status').textContent = text;
    };
    const key = `linkvision:network-discovery:${window.currentUserId}:${mapId}`;
    const transferKey = target => `linkvision:discovery-transfer:${window.currentUserId}:${target}`;
    let transferred;
    try { transferred = sessionStorage.getItem(transferKey(mapId)); } catch { /* Optional storage. */ }
    const historyLabel = job => {
        const date = new Date(job.created_at);
        const time = Number.isFinite(date.getTime()) ? date.toLocaleString(en ? 'en-GB' : 'ru-RU') : job.created_at;
        return `${time} · ${labels[job.status] || job.status}`;
    };
    const serverMessage = value => {
        if (!value) return '';
        if (/^(Invalid |Expected |Choose up to|Only bounded|Only ascending|Scan scope exceeds|Provide up to)/.test(value)) {
            return t('Проверьте введённые параметры, диапазоны и допустимые ограничения поиска.',
                'Check the entered settings, address ranges and supported scan limits.');
        }
        return (!en && {
            'Choose a nonvirtual address of this device': 'Выберите обычный (не виртуальный) IP-адрес устройства.',
            'Choose an existing device type': 'Выберите существующий тип устройства или задайте тип по умолчанию.',
            'Choose a selected address for polling': 'Выберите адрес опроса среди адресов, отмеченных для импорта.',
            'Choose a known interface for each SNMP endpoint': 'Укажите известный интерфейс для каждого SNMP-конца связи.',
            'Calculate a preview before importing new devices': 'Сначала рассчитайте предпросмотр перед импортом новых устройств.',
            'Choose at least one device': 'Выберите хотя бы одно устройство.',
            'Results changed; reload the preview': 'Результаты изменились. Обновите предпросмотр.',
            'Map changed; calculate a fresh preview before importing': 'Карта изменилась. Рассчитайте новый предпросмотр перед импортом.',
            'Discovery has not finished': 'Обнаружение ещё не завершено.',
            'Target map unavailable': 'Целевая карта недоступна для импорта. Выберите другую карту или создайте новую.',
            'Discovery not found': 'Запуск поиска недоступен. Выберите запуск из истории или начните новый поиск.',
            'Temporary discovery credentials have expired': 'Временный профиль уже удалён. Запустите новый поиск с действующим профилем SNMP.',
            'SNMP profile no longer exists': 'Профиль SNMP удалён. Запустите новый поиск с действующим профилем.',
            'Stop the discovery before deleting it': 'Сначала остановите обнаружение.',
            'Discovery queue is full': 'Очередь поиска заполнена. Дождитесь завершения текущих заданий.',
            'Administrator permission required': 'Для поиска сети нужны права администратора.',
            'Invalid ranges or discovery limits': 'Проверьте диапазоны IPv4 и ограничения сканирования.',
            'Scope is empty': 'Добавьте хотя бы один IP-адрес или диапазон.',
            'Enter all required temporary SNMP credentials': 'Заполните обязательные поля временного профиля SNMP.',
            'Allowed SNMP networks are not configured': 'Укажите разрешённые сети в общих настройках SNMP.',
            'SNMP is disabled': 'Включите доступ SNMP в настройках профиля или выберите другой метод поиска.',
            'SNMP community is required': 'Укажите Community в профиле SNMP v2c.',
            'Results are not available': 'Результаты ещё недоступны. Дождитесь завершения поиска.',
            'Results are not editable yet': 'Дождитесь завершения поиска перед изменением результатов.',
            'Preview changed; reload before import': 'Результаты изменились. Перестройте предпросмотр перед импортом.',
            'Resolve inventory identity conflicts before import': 'Разрешите конфликты идентификации выбранных устройств перед импортом.',
            'Provide a new map name': 'Введите название новой карты.',
            'Import failed; no changes were saved': 'Импорт завершился ошибкой. Проверьте диагностику и повторите попытку.',
            'Device name must be 1 to 255 characters': 'Введите имя устройства длиной от 1 до 255 символов.',
            'Each observation must occur exactly once': 'Укажите каждый обнаруженный IP ровно один раз в списке устройств.',
            'Access denied': 'Недостаточно прав для выполнения действия.',
            'Choose a saved SNMP profile': 'Выберите глобальный или сохранённый профиль SNMP.',
        })[value] || (/^(TypeError|ReferenceError|can't access|Cannot read|.* is undefined|.* is not a function)/i.test(value)
            ? t('Не удалось подготовить результаты. Повторите построение и откройте диагностику.', 'Could not prepare the results. Rebuild the preview and open diagnostics.')
            : en || /[а-яё]/i.test(value) ? value : t('Не удалось выполнить действие. Проверьте параметры и повторите попытку.', 'The operation failed. Check the settings and try again.'));
    };
    const request = async (path = '', method = 'GET', body) => {
        const response = await fetch('/api/network-discovery/' + path, { method, signal: controller.signal,
            headers: { 'Content-Type': 'application/json', 'X-CSRFToken': document.querySelector('meta[name="csrf-token"]')?.content || '' },
            ...(body && { body: JSON.stringify(body) }) });
        const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
        if (!data) throw Error(t('Сервер не вернул данные Discovery. Проверьте подключение и вход в систему.',
            'The server did not return discovery data. Check your connection and sign-in.'));
        if (!response.ok) throw Error(serverMessage(data.error) || t('Ошибка запроса', 'Request failed'));
        return data;
    };
    const invalidate = () => {
        dirtyPages.add('links');
        if (current?.results) updateScreen();
        if (tab === 'import') updateSelectionSummary();
        if (!layout && !worker) return;
        layout = null; field('import').disabled = true;
        field('canvas').hidden = field('preview-fit').hidden = true;
        field('preview-empty').hidden = false;
        clearTimeout(workerDeadline); worker?.terminate(); worker = null; generation++;
        field('preview').disabled = !canReview() || saving;
    };
    const options = {
        icmp: [true, 'Искать по ping (ICMP)', 'Discover by ping (ICMP)'],
        snmp: [true, 'Опросить по SNMP', 'Query with SNMP'],
        snmp_without_icmp: [true, 'SNMP без ответа ICMP', 'Probe SNMP without ICMP'],
        additional_ips: [true, 'Дополнительные IP', 'Additional IP addresses'],
        merge: [true, 'Объединять подтверждённые адреса', 'Merge confirmed identities'],
        lldp: [true, 'LLDP', 'LLDP'], cdp: [true, 'CDP', 'CDP'],
        recursive: [false, 'Рекурсивный обход в пределах области', 'Recursive in-scope discovery'],
        include_icmp: [true, 'Устройства без SNMP', 'Include ICMP-only devices'],
        auto_type: [true, 'Предлагать тип оборудования', 'Suggest equipment type'],
        build_links: [true, 'Строить связи', 'Resolve links'],
        icmp_timeout: [1, 'ICMP timeout, с', 'ICMP timeout, s'],
        icmp_attempts: [1, 'ICMP-попытки', 'ICMP attempts'],
        snmp_timeout: [2, 'SNMP timeout, с', 'SNMP timeout, s'],
        snmp_retries: [0, 'SNMP-повторы', 'SNMP retries'],
        workers: [8, 'Параллельные задачи (до 16)', 'Concurrent tasks (up to 16)'],
        depth: [2, 'Глубина (до 5)', 'Depth (up to 5)'],
        max_devices: [1000, 'Лимит устройств (до 1000)', 'Device limit (up to 1000)'],
        duration: [600, 'Лимит времени, с (до 1800)', 'Duration, s (up to 1800)'],
        rate: [20, 'Запросов в секунду (до 100)', 'Requests per second (up to 100)'],
    };
    const bindings = new Map();
    const controls = new Map();
    for (const [name, [value, ru, english]] of Object.entries(options)) {
        const label = document.createElement('label');
        const primary = ['icmp', 'snmp', 'lldp', 'cdp'].includes(name);
        label.className = primary ? 'small' : 'col-md-6 small';
        const input = document.createElement('input');
        input.type = typeof value === 'boolean' ? 'checkbox' : 'number';
        input.className = input.type === 'checkbox' ? 'form-check-input me-2' : 'form-control form-control-sm';
        if (input.type === 'checkbox') input.checked = value;
        else { input.value = value; input.min = 0; input.step = name.endsWith('timeout') ? '.1' : '1'; }
        label.append(input, document.createTextNode(t(ru, english)));
        controls.set(name, input);
        field(primary ? 'probe-options' : 'options').append(label);
    }
    const settings = () => ({ scope: field('scope').value, exclusions: field('exclusions').value,
        preferred_scope: field('preferred').value,
        profiles: [...field('profiles').selectedOptions].map(option => option.value),
        profile_ranges: Object.fromEntries([...bindings].filter(([, input]) => input.value.trim()).map(([key, input]) => [key, input.value])),
        options: Object.fromEntries([...controls].filter(([key, input]) =>
            !['snmp_timeout', 'snmp_retries'].includes(key) || input.value !== input.defaultValue)
            .map(([key, input]) => [key, input.type === 'checkbox' ? input.checked : Number(input.value)])) });
    function renderSetupSummary() {
        const entries = field('scope').value.split(/[\n,]+/).filter(value => value.trim());
        const pairs = [
            [t('Диапазоны', 'Ranges'), entries.length],
            [t('Методы', 'Methods'), ['icmp', 'snmp', 'lldp', 'cdp'].filter(key => controls.get(key).checked && !controls.get(key).disabled).join(' · ').toUpperCase()],
            [t('SNMP-профили', 'SNMP profiles'), [...field('profiles').selectedOptions].map(option => option.label).join(', ') || '—'],
            [t('Параллельность', 'Concurrency'), controls.get('workers').value],
            [t('Тайм-аут SNMP, с / повторы', 'SNMP timeout, s / retries'), controls.get('snmp_timeout').value + ' / ' + controls.get('snmp_retries').value],
            [t('Лимит устройств', 'Device limit'), controls.get('max_devices').value],
            [t('Лимит времени, с', 'Time limit, s'), controls.get('duration').value]
        ];
        field('setup-summary').replaceChildren(...pairs.flatMap(([label, value]) => {
            const title = document.createElement('dt'), content = document.createElement('dd');
            title.textContent = label; content.textContent = String(value); return [title, content];
        }));
    }
    root.addEventListener('input', renderSetupSummary, events);
    root.addEventListener('change', renderSetupSummary, events);
    const guarded = fn => async (...args) => {
        try { await fn(...args); }
        catch (error) {
            if (!controller.signal.aborted) status(serverMessage(error.message));
        }
    };
    const typeSelect = row => {
        const select = document.createElement('select');
        select.className = 'form-select form-select-sm';
        select.add(new Option(t('Тип по умолчанию', 'Default type'), ''));
        for (const type of types) select.add(new Option(type.name, type.id));
        select.value = row.type_id || ''; select.disabled = Boolean(row.existing_id);
        select.addEventListener('change', () => { row.type_id = Number(select.value) || null; invalidate(); });
        return select;
    };
    const defaultTypeId = () => {
        const selected = Number(field('default-type')?.value);
        if (Number.isInteger(selected) && selected > 0) return selected;
        return (types.find(type => /(switch|коммут|комут)/i.test(type.name)) || types[0])?.id || null;
    };
    function visibleDevices() {
        const term = field('search').value.trim().toLowerCase(), sort = field('sort').value;
        return (current?.results?.devices || []).filter(row => !term ||
            [row.name, row.vendor, row.model, ...row.ips.map(ip => ip.address)].join(' ').toLowerCase().includes(term))
            .sort((a, b) => collator.compare(a[sort] || '', b[sort] || ''));
    }
    function pageRows(name, rows, repaint) {
        const container = root.querySelector(`[data-network-pages="${name}"]`);
        container.replaceChildren();
        const count = Math.ceil(rows.length / pageSize);
        pages[name] = Math.max(0, Math.min(pages[name], count - 1));
        if (count > 1) {
            for (const [direction, title] of [[-1, t('Назад', 'Previous')], [1, t('Далее', 'Next')]]) {
                const button = document.createElement('button');
                button.type = 'button'; button.className = 'btn btn-sm btn-outline-secondary';
                button.textContent = title;
                button.disabled = pages[name] + direction < 0 || pages[name] + direction >= count;
                button.addEventListener('click', () => { pages[name] += direction; repaint(); });
                container.append(button);
            }
            const location = document.createElement('span');
            location.textContent = `${pages[name] + 1} / ${count}`;
            container.insertBefore(location, container.lastChild);
        }
        const offset = pages[name] * pageSize;
        return rows.slice(offset, offset + pageSize);
    }
    const reusable = () => current?.results?.devices?.length &&
        (current.status === 'imported' || (current.map_id !== mapId && current.map_id != null));
    const canReview = () => !reusable() && ['completed', 'completed_with_warnings', 'cancelled'].includes(current?.status)
        && Boolean(current.results?.devices?.length);
    const usableAddresses = row => row.ips.filter(ip => !ip.virtual && !ip.ambiguous && ip.selected !== false);
    const needsAddress = row => !row.lldp_only && (field('new-map').checked || !row.existing_id);
    const deviceEligible = row => row.match !== 'conflict' && (!needsAddress(row) || usableAddresses(row).length > 0);
    const textElement = (tag, text, className = '') => Object.assign(document.createElement(tag), { textContent: text, className });
    function deviceDetails(id) {
        if (!details.has(id)) {
            details.set(id, request('jobs/' + current.id + '/devices/' + id).catch(error => {
                details.delete(id);
                throw error;
            }));
        }
        return details.get(id);
    }
    async function openDevice(row) {
        const panel = field('device-detail'), epoch = jobEpoch;
        if (detailId === row.id) { detailId = null; panel.hidden = true; return; }
        detailId = row.id;
        panel.hidden = false;
        panel.replaceChildren(textElement('p', t('Загрузка устройства…', 'Loading device…')));
        const detail = await deviceDetails(row.id);
        if (epoch !== jobEpoch || detailId !== row.id) return;
        const head = textElement('div', '', 'discovery-stage');
        const close = textElement('button', t('Закрыть', 'Close'), 'btn btn-outline-secondary btn-sm');
        close.type = 'button';
        close.onclick = () => { detailId = null; panel.hidden = true; };
        head.append(textElement('strong', row.name), close);
        const name = Object.assign(document.createElement('input'), { className: 'form-control form-control-sm',
            value: row.name, maxLength: 255, disabled: !canReview() || Boolean(row.existing_id) });
        name.setAttribute('aria-label', t('Имя устройства', 'Device name'));
        name.onchange = () => { row.name = name.value; invalidate(); renderDevices(); };
        const ip = textElement('select', '', 'form-select form-select-sm');
        ip.setAttribute('aria-label', t('Основной IP', 'Primary IP'));
        for (const value of row.ips.filter(ip => !ip.virtual && !ip.ambiguous)) ip.add(new Option(value.address, value.address));
        ip.value = row.primary_ip;
        ip.disabled = !canReview() || Boolean(row.existing_id);
        ip.onchange = () => {
            row.primary_ip = ip.value;
            const primary = row.ips.find(address => address.address === ip.value);
            if (primary) primary.selected = true;
            invalidate(); renderDevices();
            detailId = null; guarded(() => openDevice(row))();
        };
        const type = typeSelect(row);
        type.setAttribute('aria-label', t('Тип устройства', 'Device type'));
        type.disabled ||= !canReview();
        type.addEventListener('change', renderDevices);
        const addressesFor = (key, fallback, disabled = false) => {
            const select = textElement('select', '', 'form-select form-select-sm');
            select.add(new Option(fallback, ''));
            for (const entry of usableAddresses(row)) select.add(new Option(entry.address, entry.address));
            select.value = row[key] || '';
            select.disabled = !canReview() || disabled;
            select.onchange = () => { row[key] = select.value; invalidate(); };
            return select;
        };
        const icmp = addressesFor('monitoring_ip', t('Основной IP', 'Primary IP'));
        const snmp = addressesFor('snmp_ip', t('Автоматически', 'Automatic'), Boolean(row.existing_id));
        const form = textElement('div', '', 'discovery-device-edit');
        for (const [label, input] of [[t('Имя', 'Name'), name], [t('Основной IP', 'Primary IP'), ip], [t('Тип', 'Type'), type],
            [t('Адрес ICMP-мониторинга', 'ICMP polling address'), icmp], [t('Адрес SNMP-опроса', 'SNMP polling address'), snmp]]) {
            const wrapper = textElement('label', label, 'small'); wrapper.append(input); form.append(wrapper);
        }
        if (row.discovery_snmp_ip) form.append(textElement('span',
            t('SNMP при обнаружении', 'SNMP during Discovery') + ' · ' + row.discovery_snmp_ip, 'small text-muted'));
        const addressList = textElement('details', '', 'small');
        addressList.append(textElement('summary', t('Дополнительные адреса', 'Additional addresses')));
        const addresses = new Map(detail.ips.map(entry => [entry.address, entry]));
        for (const entry of row.ips) {
            const blocked = entry.virtual || entry.ambiguous;
            const label = textElement('label', '', 'd-block');
            const check = Object.assign(document.createElement('input'), { type: 'checkbox', className: 'form-check-input',
                checked: !blocked && entry.selected !== false, disabled: !canReview() || blocked || entry.address === row.primary_ip });
            check.onchange = () => {
                entry.selected = check.checked;
                for (const key of ['monitoring_ip', 'snmp_ip']) {
                    if (!entry.selected && row[key] === entry.address) row[key] = '';
                }
                invalidate();
                detailId = null;
                guarded(() => openDevice(row))();
            };
            const note = blocked ? t('неоднозначный или виртуальный адрес', 'ambiguous or virtual address') : addresses.get(entry.address)?.interface;
            label.append(check, document.createTextNode(' ' + [entry.address, note].filter(Boolean).join(' · ')));
            addressList.append(label);
        }
        const inventory = textElement('details', '', 'small');
        inventory.append(textElement('summary', t('Интерфейсы', 'Interfaces') + ' · ' + detail.interfaces.length));
        inventory.addEventListener('toggle', () => {
            if (!inventory.open || inventory.children.length > 1) return;
            inventory.append(textElement('pre', detail.interfaces.map(p => [p.if_index, p.name, p.description, p.alias, p.mac,
                p.oper_status, p.speed_bps].filter(value => value != null && value !== '').join(' · ')).join('\n')));
        });
        const identity = textElement('details', '', 'small');
        identity.append(textElement('summary', t('Аппаратные идентификаторы', 'Hardware identity')));
        identity.addEventListener('toggle', () => {
            if (identity.open && identity.children.length === 1) {
                identity.append(textElement('pre', JSON.stringify(detail.identity, null, 2)));
            }
        });
        panel.replaceChildren(head, form, addressList, inventory, identity);
    }
    function renderDevices() {
        dirtyPages.delete('devices');
        const body = field('devices');
        const fragment = document.createDocumentFragment();
        for (const row of pageRows('devices', visibleDevices().filter(row =>
            field('device-filter').value === 'all' || row.match === field('device-filter').value), renderDevices)) {
            const tr = document.createElement('tr');
            const cells = Array.from({ length: 6 }, () => { const td = document.createElement('td'); tr.append(td); return td; });
            const check = Object.assign(document.createElement('input'), { type: 'checkbox', className: 'form-check-input',
                checked: row.selected && deviceEligible(row), disabled: !canReview() || !deviceEligible(row) });
            check.setAttribute('aria-label', row.name);
            check.onchange = () => { row.selected = check.checked; invalidate(); }; cells[0].append(check);
            const button = textElement('button', row.name, 'discovery-device-name');
            button.type = 'button'; button.onclick = guarded(() => openDevice(row));
            cells[1].append(button, textElement('div', row.primary_ip || t('IP не получен', 'No reported IP'), 'small text-muted'));
            button.title = row.name;
            const primary = document.createElement('select');
            primary.className = 'form-select form-select-sm';
            primary.setAttribute('aria-label', t('Основной IP', 'Primary IP') + ' · ' + row.name);
            for (const entry of usableAddresses(row)) primary.add(new Option(entry.address, entry.address));
            primary.value = row.primary_ip;
            primary.disabled = !canReview() || Boolean(row.existing_id);
            primary.onchange = () => { row.primary_ip = primary.value; invalidate(); };
            cells[2].append(primary);
            cells[3].textContent = row.ips.length > 1 ? '+' + (row.ips.length - 1) : '—';
            const type = types.find(value => value.id === row.type_id);
            const icon = document.createElement('i');
            icon.className = 'fas fa-server discovery-row-icon';
            icon.setAttribute('aria-hidden', 'true');
            cells[1].prepend(icon);
            cells[4].append(textElement('div', [row.vendor, row.model].filter(Boolean).join(' ') || '—'),
                textElement('span', type?.name || t('Тип по умолчанию', 'Default type'), 'small text-muted'));
            const state = row.match === 'conflict' || deviceEligible(row) ? labels[row.match] : t('Нужен основной IP', 'Primary IP required');
            const badge = textElement('span', state, 'discovery-state');
            badge.dataset.match = row.match;
            cells[5].append(badge,
                textElement('div', [row.lldp_only && t('Только LLDP/CDP', 'LLDP/CDP only'), ({
                    working: t('SNMP работает', 'SNMP working'), disabled: t('SNMP отключён', 'SNMP disabled'),
                    unavailable: t('SNMP недоступен', 'SNMP unreachable'), auth_error: t('Ошибка авторизации SNMP', 'SNMP authentication failed'),
                    not_checked: t('SNMP не проверялся', 'SNMP not checked')
                })[row.snmp_state] || (row.snmp && 'SNMP'), row.icmp && 'ICMP',
                    row.snmp && row.interface_count + ' IF', row.snmp && row.neighbor_count + ' LLDP/CDP']
                    .filter(Boolean).join(' · '), 'small text-muted'));
            if (!row.primary_ip) cells[5].append(textElement('div',
                t('Мониторинг недоступен: сосед не сообщил IP.', 'Monitoring unavailable: the neighbor did not advertise an IP.'), 'small text-warning'));
            fragment.append(tr);
        }
        body.replaceChildren(fragment);
    }
    const hasResults = () => Boolean(current?.results?.revision);
    function updateScreen() {
        const running = active(current), loading = Boolean(current && !current.status);
        const screen = running || loading ? 'progress' : !setupRequested && hasResults() ? 'review' : 'setup';
        const review = screen === 'review', importTab = review && tab === 'import';
        field('review-tabs').hidden = importTab;
        field('back-review').hidden = !importTab;
        const progress = current?.progress || {};
        field('completion').replaceChildren(
            textElement('i', '', 'fas fa-check-circle'),
            textElement('strong', labels[current?.status] || ''),
            textElement('span', [`${progress.checked || 0} / ${progress.total || 0} IP`,
                `${progress.snmp || 0} SNMP`,
                `${progress.interfaces || 0} ${t('интерфейсов', 'interfaces')}`,
                `${progress.errors || 0} ${t('замечаний', 'warnings')}`,
                progress.elapsed != null ? `${Math.round(progress.elapsed)} ${t('с', 's')}` : ''].filter(Boolean).join(' · '))
        );
        const rows = current?.results?.devices || [];
        field('result-summary').replaceChildren(...[
            [t('Устройства', 'Devices'), rows.length, 'server'],
            [t('Связи', 'Links'), current?.results?.links?.length || 0, 'link'],
            [t('Выбрано устройств', 'Selected devices'), rows.filter(row => row.selected && deviceEligible(row)).length, 'check-circle'],
            [t('Конфликты', 'Conflicts'), current?.results?.conflict_count ?? rows.filter(row => row.match === 'conflict').length, 'exclamation-triangle'],
            [t('Диагностика', 'Diagnostics'), (current?.results?.unresolved_count || 0) + (progress.errors || 0)
                + (current?.results?.links || []).filter(link => !confirmedLink(link)).length, 'info-circle']
        ].map(([label, count, icon]) => {
            const item = document.createElement('div');
            item.dataset.stat = icon;
            item.append(textElement('i', '', 'fas fa-' + icon), textElement('strong', String(count)), textElement('span', label));
            return item;
        }));
        if (modal.dataset.networkScreen !== screen) {
            modal.dataset.networkScreen = screen;
            field('body').scrollTop = 0;
        }
        root.querySelectorAll('[data-discovery-step]').forEach(step => {
            const activeStep = importTab ? 'import' : screen;
            const sequence = ['setup', 'progress', 'review', 'import'];
            step.dataset.state = sequence.indexOf(step.dataset.discoveryStep) < sequence.indexOf(activeStep) ? 'complete' : 'pending';
            if (step.dataset.discoveryStep === activeStep) step.setAttribute('aria-current', 'step');
            else step.removeAttribute('aria-current');
        });
        field('settings').hidden = screen !== 'setup';
        field('results').hidden = !review;
        field('run').hidden = screen !== 'progress';
        field('reuse-panel').hidden = !review || !reusable();
        field('start').hidden = screen !== 'setup';
        field('return-results').hidden = screen !== 'setup' || !hasResults();
        field('scan-settings').hidden = !review;
        field('cancel').hidden = !running;
        field('continue').hidden = !review || importTab || !canReview();
        field('preview').hidden = !importTab || !canReview();
        field('import').hidden = !importTab || !canReview();
        field('import-temporary').hidden = !current?.settings?.profiles?.some(profile => profile.startsWith('temporary:'));
        const devices = current?.results?.devices?.length || 0;
        const links = current?.results?.links?.length || 0;
        field('footer-note').textContent = review ? t('Устройства', 'Devices') + ' ' + devices +
            ' · ' + t('Связи', 'Links') + ' ' + links : running
            ? t('Поиск продолжится после закрытия окна.', 'The scan continues after closing this window.') : '';
    }
    function renderProgress() {
        const progress = current?.progress || {};
        root.dataset.jobStatus = current?.status || '';
        const busy = starting || saving || cancelling || importing;
        field('refresh').disabled = !current || busy || refreshing === jobEpoch;
        field('history').disabled = busy;
        field('repeat').disabled = !current?.status || active(current) || busy;
        field('delete').disabled = !current?.status || active(current) || busy;
        field('clear-history').disabled = busy || field('history').options.length <= 1;
        field('start').disabled = starting || saving || importing || active(current);
        field('cancel').disabled = cancelling || current?.status === 'cancelling';
        updateScreen();
        if (!current) return;
        const entry = field('history').selectedOptions[0];
        if (entry?.value === current.id && current.created_at) {
            const label = historyLabel(current);
            if (entry.textContent !== label) entry.textContent = label;
        }
        const inventory = progress.stage === 'interfaces-neighbors';
        const identifying = progress.stage === 'identification';
        const stage = inventory ? t('Интерфейсы и соседи', 'Interfaces and neighbors')
            : identifying ? t('Проверка IP и определение устройств', 'Probing IPs and identifying devices')
            : progress.stage === 'identity-links' ? t('Построение топологии', 'Building topology') : '';
        field('stage').textContent = [labels[current.status] || current.status, stage].filter(Boolean).join(' · ');
        const total = inventory ? progress.inventory_total : progress.total;
        const done = inventory ? progress.inventory_checked : progress.checked;
        const bar = field('progress');
        bar.hidden = !active(current);
        bar.max = total || 1;
        if (active(current) && (!current.progress?.stage || !total || progress.stage === 'identity-links')) bar.removeAttribute('value');
        else bar.value = done || 0;
        field('counters').textContent = [
            inventory ? `${done || 0}/${total || 0} ${t('устройств опрошено', 'devices processed')}`
                : `${progress.checked || 0}/${progress.total || 0} IP`,
            `${progress.snmp || 0} SNMP`,
            typeof progress.icmp_only === 'number' ? `${progress.icmp_only} ${t('только ICMP', 'ICMP only')}` : '',
            progress.lldp_only ? `${progress.lldp_only} ${t('только LLDP', 'LLDP only')}` : '',
            progress.snmp_unavailable ? t('Область вне настроенных профилей SNMP', 'Scope has no applicable SNMP profiles') : '',
            `${progress.interfaces || 0} ${t('интерфейсов', 'interfaces')}`,
            `${progress.links ?? progress.neighbors ?? 0} ${progress.links != null ? t('связей', 'links') : t('соседей', 'neighbors')}`,
            `${progress.errors || 0} ${t('замечаний опроса', 'probe warnings')}`,
            typeof progress.elapsed === 'number' ? `${Math.floor(progress.elapsed)} ${t('с', 's')}` : '',
        ].filter(Boolean).join(' · ');
    }
    const confirmedLink = link => (link.edited ? link.confirm :
        ['bidirectional', 'unidirectional', 'manual'].includes(link.confidence))
        && Boolean(link.source_interface && link.target_interface && link.source !== link.target &&
            Math.max(link.source_interface.length, link.target_interface.length) <= 32);
    const onTarget = link => !field('new-map').checked && Boolean(link.existing_id);
    const selectedSegment = () => cy ? cy.nodes(':selected').filter(node =>
        node.visible() && !node.data('isShape')).map(node => node.id()) : [];
    const endpointsSelected = link => [link.source, link.target].every(id => {
        const row = deviceIndex.get(id);
        return row?.selected && deviceEligible(row);
    });
    const canSelectLink = link => confirmedLink(link) && !onTarget(link) && endpointsSelected(link)
        && (link.kind !== 'logical' || field('include-logical').checked);
    const shownLinks = () => {
        const filter = field('link-filter').value, term = field('link-search').value.trim().toLowerCase();
        return (current?.results?.links || []).filter(link => {
            if (filter === 'ready' && !canSelectLink(link) || filter === 'review' && confirmedLink(link) ||
                filter === 'existing' && !onTarget(link)) return false;
            return !term || [deviceIndex.get(link.source)?.name, deviceIndex.get(link.target)?.name,
                link.source_interface, link.target_interface].join(' ').toLowerCase().includes(term);
        });
    };
    function updateSelectionSummary() {
        const devices = current?.results?.devices || [], links = current?.results?.links || [];
        const selected = devices.filter(row => row.selected && deviceEligible(row));
        const skipped = devices.filter(row => row.selected && !deviceEligible(row)).length;
        const newDevices = selected.filter(row => field('new-map').checked || !row.existing_id);
        const withoutAddress = newDevices.filter(row => !row.primary_ip).length;
        const selectedLinks = links.filter(link => link.selected && canSelectLink(link));
        field('no-links').hidden = !selected.length || selectedLinks.length > 0;
        field('selection-summary').textContent = [
            t('Добавится устройств', 'New devices') + ' · ' + newDevices.length,
            t('Добавится связей', 'New links') + ' · ' + selectedLinks.length,
            t('Уже на карте', 'Existing devices') + ' · ' + (selected.length - newDevices.length),
            skipped ? t('Нужна проверка IP', 'IP review required') + ' · ' + skipped : '',
            withoutAddress ? t('Без IP: ICMP-мониторинг недоступен', 'No IP: ICMP monitoring unavailable') + ' · ' + withoutAddress : '',
        ].filter(Boolean).join('   /   ');
        return selectedLinks;
    }
    function renderLinks() {
        dirtyPages.delete('links');
        const fragment = document.createDocumentFragment();
        const links = current?.results?.links || [];
        const rows = shownLinks();
        const unresolved = current?.results?.unresolved_count || 0;
        const warnings = current?.progress || {};
        field('link-help').textContent = [
            t('Найдено', 'Found') + ' · ' + links.length,
            t('Подтверждено', 'Confirmed') + ' · ' + links.filter(confirmedLink).length,
            t('Несопоставленные соседи', 'Unmatched neighbors') + ' · ' + unresolved,
            warnings.limit_reason === 'duration-limit' || warnings.inventory_checked < warnings.inventory_total
                ? t('Сбор завершён частично. Показаны доступные данные.', 'Collection was incomplete. Showing available data.') : '',
        ].filter(Boolean).join('   /   ');
        if (!rows.length) fragment.append(textElement('p', links.length
            ? t('По этому фильтру связей нет.', 'No links match the filter.')
            : t('Связи не найдены. Проверьте LLDP/CDP и диагностику запуска.', 'No links found. Check LLDP/CDP and the run diagnostics.'), 'discovery-notice'));
        for (const link of pageRows('links', rows, renderLinks)) {
            const label = document.createElement('label'); label.className = 'discovery-link-summary small';
            const check = document.createElement('input'); check.type = 'checkbox'; check.className = 'form-check-input';
            check.checked = link.selected && canSelectLink(link); check.disabled = !canReview() || !canSelectLink(link);
            check.setAttribute('aria-label', t('Выбрать связь', 'Select link'));
            check.addEventListener('change', () => { link.selected = check.checked; invalidate(); });
            const endpoints = document.createElement('span'); endpoints.className = 'discovery-link-endpoints';
            const endpoint = (device, port) => {
                const value = textElement('span', '', 'discovery-link-endpoint');
                value.append(textElement('strong', deviceIndex.get(device)?.name || '—'),
                    textElement('span', port || t('Порт не определён', 'Port unresolved'), 'text-muted'));
                return value;
            };
            const arrow = textElement('span', '↔', 'discovery-link-arrow');
            arrow.setAttribute('aria-hidden', 'true');
            endpoints.append(endpoint(link.source, link.source_interface), arrow, endpoint(link.target, link.target_interface));
            const meta = textElement('span', '', 'discovery-link-meta');
            const reason = onTarget(link) ? t('Уже на карте', 'Already on map') : link.kind === 'logical' && link.confidence !== 'logical-aggregate'
                ? t('Логическая связь · включается отдельно', 'Logical connection · separate opt-in') : link.confidence === 'logical-aggregate'
                ? t('Логический агрегат', 'Logical aggregate') : !confirmedLink(link)
                ? reasonLabel(link.reason) : !endpointsSelected(link)
                ? t('Выберите оба устройства', 'Select both devices') : link.confirm || link.confidence === 'manual'
                ? t('Подтверждено вручную', 'Manually confirmed') : link.confidence === 'bidirectional'
                ? t('Двусторонняя', 'Bidirectional') : t('Односторонняя', 'Unidirectional');
            meta.append(textElement('strong', reason), textElement('span', link.protocols.join(' / ')));
            label.append(check, endpoints, meta);
            const edit = document.createElement('details'), summary = document.createElement('summary');
            summary.textContent = t('Проверить порты', 'Review ports'); edit.append(summary);
            if (canReview() && !onTarget(link) && link.confidence !== 'logical-aggregate') {
                edit.addEventListener('toggle', guarded(async () => {
                    if (!edit.open || edit.children.length > 1) return;
                    const form = textElement('div', t('Загрузка интерфейсов…', 'Loading interfaces…'), 'discovery-port-editor');
                    edit.append(form);
                    let endpoints;
                    try { endpoints = await Promise.all(['source', 'target'].map(side => deviceDetails(link[side]))); }
                    catch (error) { form.remove(); throw error; }
                    const controls = ['source', 'target'].map((side, index) => {
                        const device = deviceIndex.get(link[side]);
                        const label = textElement('label', device?.name || '—', 'small');
                        const ports = endpoints[index].interfaces.filter(port =>
                            port.name && port.if_type !== 161 && !port.lag?.is_aggregate && port.name.length <= 32);
                        const input = textElement(device?.snmp ? 'select' : 'input', '', device?.snmp
                            ? 'form-select form-select-sm' : 'form-control form-control-sm');
                        if (device?.snmp) {
                            input.add(new Option(t('Выберите порт', 'Choose port'), ''));
                            for (const name of new Set(ports.map(port => port.name))) input.add(new Option(name, name));
                        } else input.maxLength = 32;
                        input.value = link[side + '_interface'];
                        label.append(input);
                        return { label, input };
                    });
                    const apply = textElement('button', t('Подтвердить порты', 'Confirm ports'), 'btn btn-outline-primary btn-sm');
                    apply.type = 'button';
                    const update = () => { apply.disabled = controls.some(({ input }) => !input.value.trim()); };
                    for (const { input } of controls) input.oninput = update;
                    apply.onclick = () => {
                        [link.source_interface, link.target_interface] = controls.map(({ input }) => input.value.trim());
                        link.edited = link.confirm = link.selected = true;
                        invalidate(); renderLinks();
                    };
                    update(); form.replaceChildren(...controls.map(({ label }) => label), apply);
                }));
            }
            const row = document.createElement('div');
            row.className = 'discovery-link';
            row.append(label); if (edit.hasChildNodes() && canReview() && !onTarget(link) && link.confidence !== 'logical-aggregate') row.append(edit);
            fragment.append(row);
        }
        field('links').replaceChildren(fragment);
    }
    function showTab(name) {
        tab = name;
        root.dataset.resultTab = name;
        updateScreen();
        root.querySelectorAll('[data-network-tab]').forEach(button =>
            button.setAttribute('aria-pressed', String(button.dataset.networkTab === name)));
        root.querySelectorAll('[data-network-section]').forEach(section => {
            section.hidden = section.dataset.networkSection !== name;
        });
        const reviewing = name !== 'import';
        field('review-layout').hidden = !reviewing;
        (reviewing ? field('review-policies') : field('policy-home')).append(field('policies'));
        if (name === 'devices' && dirtyPages.has(name)) renderDevices();
        if (name === 'links' && dirtyPages.has(name)) renderLinks();
        if (name === 'import') {
            field('layout-scope').closest('label').hidden = field('new-map').checked || !selectedSegment().length;
            updateSelectionSummary();
            if (layout) preview?.fit();
        }
        if (name === 'conflicts' || name === 'diagnostics') guarded(renderDiagnostics)();
    }
    function render() {
        deviceIndex = new Map((current?.results?.devices || []).map(row => [row.id, row]));
        dirtyPages.add('devices'); dirtyPages.add('links');
        renderProgress();
        field('reuse-text').textContent = currentMapAvailable
            ? t('Сопоставьте результаты с текущей картой, чтобы продолжить.', 'Reconcile the results with the current map to continue.')
            : t('Проверьте результаты перед импортом на другую карту.', 'Review the results before importing them into another map.');
        field('reuse').textContent = currentMapAvailable
            ? t('Использовать результаты здесь', 'Use results on this map')
            : t('Открыть результаты', 'Open results');
        field('preview').disabled = !canReview() || saving || Boolean(worker);
        field('repartition').disabled = !canReview() || saving;
        if (field('results').hidden) return;
        showTab(tab);
    }
    function scheduleRefresh() {
        clearTimeout(timer);
        if (active(current) && !root.hidden && modal.classList.contains('show')) {
            timer = setTimeout(guarded(refresh), 2000);
        }
    }
    async function refresh(details = false) {
        if (!current || starting || saving || cancelling || importing || refreshing === jobEpoch) return;
        const epoch = jobEpoch, id = current.id;
        refreshing = epoch;
        field('refresh').disabled = true;
        clearTimeout(timer);
        try {
            const path = 'jobs/' + id;
            let updated = await request(details ? path + '?view=review' : path + '?summary=1');
            if (!active(updated) && !details && (active(current) || !current.results)) updated = await request(path + '?view=review');
            if (epoch !== jobEpoch) return;
            if (layout && updated.results && layout.revision !== updated.results.revision) invalidate();
            const wasActive = active(current);
            if (!current.results && updated.results) restoreLogicalSelection(updated.results);
            current = { ...current, ...updated };
            if (joined !== id && window.socket?.connected) {
                window.socket.emit('join_room', 'network-discovery:' + id); joined = id;
            }
            if (wasActive && !active(current)) {
                if (current.error) status(serverMessage(current.error));
                else if (!current.results?.devices?.length) status(t('Устройства не найдены.', 'No devices found.'));
            }
            if (updated.results) { invalidate(); render(); }
            else renderProgress();
            return true;
        } finally {
            if (refreshing === epoch) refreshing = undefined;
            if (epoch === jobEpoch) { renderProgress(); scheduleRefresh(); }
        }
    }
    function renderBindings() {
        const previous = new Map([...bindings].map(([key, input]) => [key, input.value]));
        bindings.clear(); field('profile-ranges').replaceChildren();
        const names = [...field('profiles').selectedOptions].map(option => option.label);
        const first = field('profiles').selectedOptions[0];
        if (first) field('main-profile').value = first.value;
        field('profiles-summary').textContent = [
            t('Профили SNMP', 'SNMP profiles'),
            names.length === 1 ? names[0] : names.length || t('выберите профиль', 'choose a profile'),
        ].join(' · ');
        for (const option of field('profiles').selectedOptions) {
            const label = document.createElement('label'); label.className = 'form-label d-block small';
            const input = document.createElement('textarea'); input.className = 'form-control form-control-sm'; input.rows = 2;
            input.value = previous.get(option.value) || '';
            input.placeholder = t('Пусто — вся разрешённая область', 'Empty means the entire permitted scope');
            label.append(document.createTextNode(option.textContent), input);
            field('profile-ranges').append(label); bindings.set(option.value, input);
        }
    }
    function renderHistory(jobs) {
        const selected = current?.id;
        field('history').replaceChildren(new Option(t('Выберите запуск', 'Choose a discovery'), ''),
            ...jobs.map(row => new Option(historyLabel(row), row.id)));
        if (selected && !jobs.some(row => row.id === selected) && current?.created_at) {
            field('history').add(new Option(historyLabel(current), selected));
        }
        field('history').value = selected || '';
    }
    async function history() {
        const data = await request('jobs');
        types = data.types;
        metadataLoaded = true;
        const defaultType = field('default-type');
        if (defaultType) {
            const previous = defaultType.value;
            defaultType.replaceChildren(new Option(t('Автовыбор сетевого типа', 'Automatic network type'), ''));
            for (const type of types) defaultType.add(new Option(type.name, type.id));
            const preferred = types.find(type => /(switch|коммут|комут|cloudengine|catalyst|коммутатор)/i.test(type.name)) || types[0];
            defaultType.value = previous && types.some(type => String(type.id) === previous) ? previous : String(preferred?.id || '');
        }
        const chosen = new Set([...field('profiles').selectedOptions].map(option => option.value));
        field('profiles').replaceChildren(...data.profiles.map(row => new Option(
            row.id === 'global' ? t('Глобальный профиль', 'Global profile') : row.name,
            row.id, false, chosen.size ? chosen.has(row.id) : row.id === 'global')));
        field('main-profile').replaceChildren(...data.profiles.map(row => new Option(
            row.id === 'global' ? t('Глобальный профиль', 'Global profile') : row.name, row.id)));
        renderBindings();
        renderSetupSummary();
        field('import-profile').replaceChildren(new Option(t('Сохранить профиль обнаружения', 'Keep discovered profile'), ''),
            ...data.profiles.filter(profile => profile.id === 'global' || profile.id.startsWith('discovery:'))
                .map(profile => new Option(profile.name, profile.id)));
        renderHistory(data.jobs);
        const maps = data.maps ?? [];
        const target = field('target-map');
        target.replaceChildren(new Option(t('Текущая карта', 'Current map'), ''),
            ...maps.filter(map => map.id !== mapId).map(map => new Option(map.name, map.id)));
        field('go-target').disabled = true;
        if (data.maps) setCurrentMapAvailable(maps.some(map => map.id === mapId));
        updateTargetChoices();
        if (!current && !transferred) {
            let saved; try { saved = localStorage.getItem(key); } catch { /* Optional storage. */ }
            const previous = data.jobs.find(job => job.id === saved) || data.jobs.find(job => job.map_id === mapId) || data.jobs[0];
            if (previous) { current = previous; await refresh(true); field('history').value = previous.id; }
        }
        renderProgress();
    }
    async function reconcileTarget() {
        const target = field('new-map').checked ? null : mapId;
        if (current.map_id === target) return;
        const previous = current.results;
        const fresh = await request('jobs/' + current.id + '/reuse', 'POST', { map_id: target });
        const oldDevices = new Map(previous.devices.map(row => [row.id, row]));
        for (const row of fresh.results.devices) {
            const old = oldDevices.get(row.id);
            if (!old || old.match === 'conflict' || row.match === 'conflict') continue;
            row.selected = old.selected;
            const ips = new Map(old.ips.map(ip => [ip.address, ip.selected]));
            for (const ip of row.ips) if (ips.has(ip.address) && !ip.virtual && !ip.ambiguous) {
                ip.selected = ips.get(ip.address);
            }
            if (!old.existing_id && !row.existing_id) {
                row.name = old.name;
                row.type_id = old.type_id;
                if (usableAddresses(row).some(ip => ip.address === old.primary_ip)) row.primary_ip = old.primary_ip;
            }
            for (const key of ['monitoring_ip', 'snmp_ip']) {
                if (usableAddresses(row).some(ip => ip.address === old[key])) row[key] = old[key];
                else if (row[key] && !usableAddresses(row).some(ip => ip.address === row[key])) row[key] = '';
            }
        }
        const oldLinks = new Map(previous.links.map(row => [row.id, row]));
        for (const link of fresh.results.links) {
            const old = oldLinks.get(link.id);
            if (!old) continue;
            if (confirmedLink(old) || old.selected) link.selected = old.selected;
            if (old.confirm || old.confidence === 'manual') {
                Object.assign(link, { source_interface: old.source_interface, target_interface: old.target_interface,
                    edited: true, confirm: true });
            }
        }
        current = fresh;
        jobEpoch++;
        details.clear();
        detailId = null;
        field('device-detail').hidden = true;
        field('history').add(new Option(historyLabel(fresh), fresh.id, true, true));
        try { localStorage.setItem(key, fresh.id); } catch { /* Optional storage. */ }
    }

    async function saveReview() {
        if (active(current)) throw Error(t('Дождитесь завершения обнаружения', 'Wait for discovery to finish'));
        const devices = current.results.devices.map(row => {
            const usable = usableAddresses(row);
            const primary = row.existing_id && !field('new-map').checked || usable.some(ip => ip.address === row.primary_ip)
                ? row.primary_ip : usable[0]?.address || (row.lldp_only ? '' : row.primary_ip);
            return { id: row.id, name: row.name, primary_ip: primary,
                monitoring_ip: row.monitoring_ip || null, snmp_ip: row.snmp_ip || '',
                type_id: row.type_id || defaultTypeId(), selected: row.selected && deviceEligible(row),
                ips: row.ips.filter(ip => ip.selected !== false).map(ip => ip.address) };
        });
        if (!devices.some(row => row.selected)) throw Error(t('У выбранных устройств нет допустимых основных IP.', 'The selected devices have no eligible primary addresses.'));
        const data = await request('jobs/' + current.id + '?view=review', 'PATCH', {
            revision: current.results.revision,
            devices,
            links: current.results.links.map(row => ({ id: row.id, selected: row.selected,
                ...(row.edited && { source_interface: row.source_interface, target_interface: row.target_interface }),
                ...(row.confirm && { confirm: true }) })),
        });
        current.results = data.results;
        deviceIndex = new Map(data.results.devices.map(row => [row.id, row]));
        dirtyPages.add('devices'); dirtyPages.add('links');
    }
    async function calculate() {
        if (starting || saving || worker || importing) return;
        invalidate();
        if (!canReview()) return;
        if (!current.results.devices.some(row => row.selected)) throw Error(t('Выберите устройства для импорта.', 'Choose devices to import.'));
        if (tab === 'import' && field('new-map').checked && !field('map-name').value.trim()) throw Error(t('Введите название новой карты.', 'Enter a name for the new map.'));
        saving = true;
        const reviewGeneration = generation;
        renderProgress();
        field('preview').disabled = true;
        try {
            await reconcileTarget();
            await saveReview();
        }
        finally { saving = false; renderProgress(); field('preview').disabled = false; }
        if (reviewGeneration !== generation) return;
        const newMap = field('new-map').checked, requestedMode = field('layout').value;
        const mode = newMap && requestedMode !== 'none' ? 'full' : requestedMode;
        if (mode !== requestedMode) field('layout').value = mode;
        if (mode === 'none') {
            layout = { positions: {}, routes: {}, revision: current.results.revision };
            field('import').disabled = false;
            status(t('Новые устройства будут доступны в списке неразмещённых. Разместить их можно после импорта.',
                'New devices will be available in the unplaced list. Place them after importing.'));
            return;
        }
        const graph = newMap ? { nodes: [], groups: [], edges: [] } : captureTopology(cy, new Set(), field('layout-cards')?.checked !== false, {}, mode === 'full').topology;
        [...graph.nodes, ...graph.groups].forEach(node => { node.fixed = true; });
        const mapping = new Map();
        const nodeIndex = new Map(graph.nodes.map(node => [node.id, node]));
        for (const row of current.results.devices.filter(row => row.selected && deviceEligible(row))) {
            const id = !newMap && row.existing_id ? String(row.existing_id) : 'discovery-' + row.id;
            mapping.set(row.id, id);
            if (!nodeIndex.has(id) && !(!newMap && row.existing_id)) {
                const type = types.find(type => type.id === row.type_id);
                const ownIps = (row.ips || []).filter(ip => !ip.virtual && !ip.ambiguous).map(ip => ip.address);
                const primaryIp = row.primary_ip || (ownIps.includes(row.monitoring_ip) ? row.monitoring_ip : ownIps[0]);
                const node = layoutDevice({ id, name: row.name, hostname: row.hostname || row.system?.sysName, primaryIp,
                    ips: ownIps,
                    type: type?.name, width: type?.width, height: type?.height, visible: true,
                    icon: type?.icon ? '/static/uploads/icons/' + encodeURIComponent(type.icon) : undefined,
                    unplaced: true, ...(mode !== 'full' && { x: 0, y: 0 }) }, field('layout-cards')?.checked !== false);
                graph.nodes.push(node); nodeIndex.set(id, node);
            }
        }
        const portSpeeds = new Map(current.results.devices.map(row => [row.id,
            new Map((row.interfaces || []).map(port => [port.name, Number(port.speed_bps) || 0]))]));
        for (const link of updateSelectionSummary()) {
            const source = mapping.get(link.source), target = mapping.get(link.target);
            if (!nodeIndex.has(source) || !nodeIndex.has(target)) continue;
            graph.edges.push({ id: 'discovery-' + link.id, source, target, visible: true, enabled: true, width: 2, sourceInterface: link.source_interface, targetInterface: link.target_interface,
                speed: link.layout_speed_bps ?? Math.max(portSpeeds.get(link.source)?.get(link.source_interface) || 0,
                    portSpeeds.get(link.target)?.get(link.target_interface) || 0) });
        }
        const present = result => {
            field('canvas').hidden = field('preview-fit').hidden = false;
            field('preview-empty').hidden = true;
            preview ||= createPreview(field('canvas'));
            preview.present(graph, result);
            field('preview-frame').scrollIntoView({ block: 'nearest' });
            field('import').disabled = false;
        };
        if (!newMap && !current.results.devices.some(row => row.selected && !row.existing_id)) {
            layout = { positions: {}, revision: current.results.revision };
            present({ positions: {}, groupBounds: {} });
            status(t('Новых устройств нет. Проверьте обновления и новые связи перед импортом.', 'No new devices. Review updates and new links before import.'));
            return;
        }
        const token = generation;
        status(t('Расчёт предпросмотра…', 'Calculating preview…'));
        const pending = new Worker(root.dataset.worker);
        field('preview').disabled = true;
        worker = pending;
        pending.onmessage = ({ data }) => guarded(async () => {
            if (Number.isFinite(data.progress)) {
                if (token === generation) status(t('Расчёт предпросмотра…', 'Calculating preview…') + ' ' + data.progress + '%');
                return;
            }
            pending.terminate();
            if (token !== generation) return;
            clearTimeout(workerDeadline);
            worker = null;
            field('preview').disabled = false;
            if (data.error) { status(t('Не удалось рассчитать расстановку. Проверьте выбранные устройства и связи.', 'Layout calculation failed. Review the selected devices and links.')); return; }
            const preferred = data.candidates?.[data.preferred];
            const result = preferred?.variant !== 'original' && preferred?.applicable
                ? preferred : data.candidates?.find(c => c.variant !== 'original' && c.applicable);
            if (!result) { status(t('Раскладка не помещается. Измените режим.', 'No applicable layout. Change the mode.')); return; }
            const positions = {};
            for (const [temporary, id] of mapping) {
                const point = result.positions[id] || nodeIndex.get(id);
                if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) positions[temporary] = { x: point.x, y: point.y };
            }
            const routes = {};
            for (const [id, path] of Object.entries(result.routes || {})) {
                if (!id.startsWith('discovery-') || path.length < 3 || path.length > 18) continue;
                const points = path.slice(1, -1).map(point => relativeControl(path[0], path.at(-1), point));
                if (points.some((point, index) => { const p = controlPosition(path[0], path.at(-1), point);
                    return Math.hypot(p.x - path[index + 1].x, p.y - path[index + 1].y) > 1e-4; })) {
                    status(t('Маршрут выходит за допустимые границы.', 'Route exceeds supported bounds.')); return;
                }
                routes[id.slice(10)] = { mode: 'segments', origin: 'layout', points };
            }
            let viewport;
            if (newMap) {
                const points = Object.values(positions), width = cy?.width() || window.innerWidth - 300,
                    height = cy?.height() || window.innerHeight - 130;
                const spanX = Math.max(...points.map(p => p.x)) - Math.min(...points.map(p => p.x)) + 160;
                const spanY = Math.max(...points.map(p => p.y)) - Math.min(...points.map(p => p.y)) + 160;
                if (Math.min((width - 100) / spanX, (height - 100) / spanY) < .1) {
                    const degrees = new Map(graph.nodes.map(n => [n.id, 0]));
                    for (const edge of graph.edges) for (const id of [edge.source, edge.target]) degrees.set(id, (degrees.get(id) || 0) + 1);
                    const focus = [...mapping].sort((a, b) => degrees.get(b[1]) - degrees.get(a[1]))[0][0];
                    const point = positions[focus], zoom = .75;
                    viewport = { pan_x: width / 2 - point.x * zoom, pan_y: height / 2 - point.y * zoom, zoom };
                }
            }
            layout = { positions, routes, viewport, report: data.report, revision: current.results.revision };
            present(result);
            status(viewport ? t('Общий вид слишком велик для минимального зума редактора. После импорта откроется участок у ключевого узла; проверьте композицию.', 'The diagram exceeds the editor overview zoom range. Import opens a key node area; review the composition.')
                : t('Проверьте схему и подтвердите импорт.', 'Review the diagram and confirm import.'));
        })();
        pending.onerror = () => { if (token !== generation) return; invalidate(); status(t('Ошибка расчёта', 'Layout failed')); };
        workerDeadline = setTimeout(() => {
            if (token !== generation) return;
            invalidate();
            status(t('Предпросмотр не успел рассчитаться. Попробуйте другой режим.', 'Layout preview timed out. Try another mode.'));
        }, 60000);
        const segment = !newMap && field('layout-scope').value === 'selected' ? selectedSegment() : [];
        const scope = segment.length ? { ids: [...segment, ...[...mapping.values()].filter(id => id.startsWith('discovery-'))] } : null;
        worker.postMessage({ topology: graph, mode, scope, source: 'discovery', diagnostic: true, settings: layoutSettings({ routing: field('routing').value, profile: field('layout-profile')?.value || 'auto',
                orientation: field('layout-orientation')?.value || 'vertical' }), alternatives: mode === 'full', reportProgress: true });
    }
    modal.querySelectorAll('[data-network-mode]').forEach(button => button.addEventListener('click', guarded(async () => {
        const network = button.dataset.networkMode === 'network';
        modal.querySelectorAll('[data-network-mode]').forEach(mode => mode.setAttribute('aria-pressed', String(mode === button)));
        root.hidden = !network;
        modal.classList.toggle('discovery-workspace', network);
        modal.querySelector('[data-network-neighbors]').hidden = network;
        modal.querySelector('.modal-footer').hidden = network;
        if (network) {
            if (!metadataLoaded) await history();
            if (transferred) {
                const job = await request('jobs/' + transferred + '/reuse', 'POST', {
                    map_id: currentMapAvailable ? mapId : null, carry_review: true });
                sessionStorage.removeItem(transferKey(mapId));
                transferred = null;
                showJob(job);
                field('history').add(new Option(historyLabel(job), job.id, true, true));
                showTab('import');
            }
            if (active(current)) await refresh();
            if (layout) preview?.fit();
        } else clearTimeout(timer);
    }), events));
    const secretInputs = [...root.querySelectorAll('[data-network-secret]')];
    const clearSecrets = () => secretInputs.forEach(input => { input.value = ''; });
    const profileData = () => {
        const secrets = Object.fromEntries(secretInputs.filter(input => input.value && !input.disabled)
            .map(input => [input.dataset.networkSecret, input.value]));
        const value = part => field('profile-' + part).value;
        const options = { enabled: true, version: value('version'), port: Number(value('port')),
            timeout: Number(value('timeout')), retries: Number(value('retries')) };
        if (options.version === '3') Object.assign(options, { username: value('username'), context_name: value('context'),
            security_level: value('security'), auth_protocol: value('auth'), priv_protocol: value('privacy') });
        return { options, secrets };
    };
    const syncProfileForm = () => {
        const mode = field('profile-mode').value;
        const v3 = field('profile-version').value === '3';
        const security = field('profile-security').value;
        const conditional = [
            [field('profile-name'), mode === 'new'],
            ...['username', 'context', 'security'].map(name => [field('profile-' + name), v3]),
            [field('profile-auth'), v3 && security !== 'noAuthNoPriv'],
            [field('profile-privacy'), v3 && security === 'authPriv'],
            ...secretInputs.map(input => [input, {
                community: !v3, auth_password: v3 && security !== 'noAuthNoPriv', priv_password: v3 && security === 'authPriv'
            }[input.dataset.networkSecret]]),
        ];
        for (const [input, visible] of conditional) {
            input.closest('label').hidden = input.disabled = !visible;
        }
        field('snmp-settings').hidden = !controls.get('snmp').checked;
        for (const key of ['lldp', 'cdp']) {
            controls.get(key).disabled = !controls.get('snmp').checked;
            controls.get(key).closest('label').title = controls.get('snmp').checked ? ''
                : t('Для получения соседей включите SNMP.', 'Enable SNMP to read neighbors.');
        }
        field('saved-profiles').hidden = mode !== 'saved';
        field('profile-form').hidden = mode === 'saved';
        field('temporary-note').hidden = mode !== 'temporary';
        field('save-profile').hidden = mode !== 'new';
    };
    for (const id of ['profile-mode', 'profile-version', 'profile-security']) {
        field(id).addEventListener('change', syncProfileForm, events);
    }
    controls.get('snmp').addEventListener('change', syncProfileForm, events);
    syncProfileForm();
    field('save-profile').addEventListener('click', guarded(async () => {
        let saved;
        try {
            saved = await request('profiles', 'POST', { name: field('profile-name').value.trim(), ...profileData() });
        } finally { clearSecrets(); }
        await history();
        for (const option of field('profiles').options) option.selected = option.value === saved.id;
        field('profile-mode').value = 'saved';
        syncProfileForm();
        renderBindings(); status(t('Профиль сохранён. Выберите область и запустите обнаружение.', 'Profile saved. Choose a scope and start discovery.'));
    }), events);
    field('main-profile').addEventListener('change', () => {
        for (const option of field('profiles').options) option.selected = option.value === field('main-profile').value;
        renderBindings();
    }, events);
    field('profiles').addEventListener('change', renderBindings, events);
    field('count').addEventListener('click', guarded(async () => {
        const value = await request('scope', 'POST', {
            scope: field('scope').value, exclusions: field('exclusions').value,
        });
        field('count-text').textContent = value.count + ' IP';
    }), events);
    function restoreLogicalSelection(results) {
        field('include-logical').checked = Boolean(results?.links?.some(link =>
            link.kind === 'logical' && link.selected && confirmedLink(link)));
    }
    function showJob(job) {
        jobEpoch++;
        details.clear();
        field('device-detail').hidden = true; detailId = null;
        field('open-map').hidden = true;
        for (const key of ['addresses', 'diagnostics', 'conflicts', 'statistics', 'partitions']) field(key).replaceChildren();
        field('partitions').value = '';
        field('partitions').closest('details').open = false;
        current = job;
        restoreLogicalSelection(job?.results);
        setupRequested = false;
        invalidate();
        pages.devices = pages.links = 0;
        tab = 'devices';
        try {
            if (job) localStorage.setItem(key, job.id);
            else localStorage.removeItem(key);
        } catch { /* Optional storage. */ }
        render();
    }
    field('scan-settings').addEventListener('click', () => {
        setupRequested = true;
        status('');
        updateScreen();
        field('scope').focus({ preventScroll: true });
    }, events);
    field('return-results').addEventListener('click', () => {
        setupRequested = false;
        render();
    }, events);
    field('back-review').addEventListener('click', () => showTab('devices'), events);
    field('continue').addEventListener('click', () => showTab('import'), events);
    field('reuse').addEventListener('click', guarded(async () => {
        if (!reusable() || saving || importing) return;
        saving = field('reuse').disabled = true;
        renderProgress();
        try {
            const job = await request('jobs/' + current.id + '/reuse', 'POST', {
                map_id: currentMapAvailable ? mapId : null });
            showJob(job);
            field('history').add(new Option(historyLabel(job), job.id, true, true));
            status(job.map_id ? t('Результаты сопоставлены с текущей картой.', 'Results reconciled with the current map.')
                : t('Результаты готовы к импорту на другую карту.', 'Results are ready to import into another map.'));
        } finally { saving = field('reuse').disabled = false; render(); }
    }), events);
    field('start').addEventListener('click', guarded(async () => {
        if (starting || saving || importing || active(current)) return;
        if (!field('scope').value.trim()) {
            field('scope').focus();
            status(t('Введите подсеть, диапазон или IP-адрес.', 'Enter a subnet, range or IP address.'));
            return;
        }
        const mode = controls.get('snmp').checked ? field('profile-mode').value : 'saved';
        if (mode === 'new') throw Error(t('Сохраните профиль перед началом поиска.', 'Save the profile before starting the scan.'));
        const mapLocked = window.dragLocked ?? window.initialMapLocked;
        const payload = { ...settings(), map_id: mapLocked ? null : mapId };
        if (mode === 'temporary') Object.assign(payload,
            { profiles: ['global'], profile_ranges: {}, temporary_profile: profileData() });
        starting = true;
        status(t('Запуск поиска…', 'Starting scan…'));
        renderProgress();
        field('preview').disabled = field('import').disabled = true;
        try {
            const job = await request('jobs', 'POST', payload);
            setCurrentMapAvailable(Boolean(mapId && job.map_id === mapId));
            showJob(job);
            field('history').add(new Option(historyLabel(job), job.id, true, true));
            status('');
            scheduleRefresh();
        } finally {
            if (mode === 'temporary') clearSecrets();
            starting = false;
            renderProgress();
            field('preview').disabled = !canReview() || Boolean(worker);
            field('import').disabled = !layout || !canReview();
        }
    }), events);
    field('refresh').addEventListener('click', guarded(async () => {
        status(t('Обновление результатов…', 'Refreshing results…'));
        if (await refresh(!active(current))) {
            status(t('Сохранённые результаты обновлены.', 'Saved results refreshed.'));
        }
        field('history-panel').open = false;
    }), events);
    field('repeat').addEventListener('click', guarded(async () => {
        if (!current?.status || active(current) || starting || saving || importing) return;
        starting = true;
        field('history-panel').open = false;
        status(t('Повторный запуск поиска…', 'Starting repeat scan…'));
        renderProgress();
        try {
            const job = await request('jobs', 'POST', {
                repeat_job_id: current.id, map_id: (window.dragLocked ?? window.initialMapLocked) ? null : mapId
            });
            setCurrentMapAvailable(Boolean(mapId && job.map_id === mapId));
            showJob(job);
            field('history').add(new Option(historyLabel(job), job.id, true, true));
            status(t('Запущено новое сканирование.', 'A new scan has started.'));
        } finally {
            starting = false;
            renderProgress();
            scheduleRefresh();
        }
    }), events);
    async function removeHistory(selectedOnly) {
        if (saving || starting || cancelling || importing) return;
        if (selectedOnly && (!current?.status || active(current))) return;
        const message = selectedOnly
            ? t('Удалить выбранный запуск из истории?', 'Delete the selected discovery run?')
            : t('Удалить все завершённые запуски? Активные задания и импортированные карты сохранятся.',
                'Delete all finished runs? Active jobs and imported maps will remain.');
        if (!window.confirm(message)) return;
        saving = true;
        renderProgress();
        try {
            const result = await request('jobs', 'DELETE', selectedOnly ? { job_id: current.id } : {});
            const data = await request('jobs');
            if (current && (selectedOnly || !data.jobs.some(job => job.id === current.id))) {
                clearTimeout(timer);
                showJob(undefined);
            }
            renderHistory(data.jobs);
            status(t('Удалено запусков: ', 'Runs deleted: ') + result.deleted);
            field('history-panel').open = false;
        } finally { saving = false; renderProgress(); scheduleRefresh(); }
    }
    field('delete').addEventListener('click', guarded(() => removeHistory(true)), events);
    field('clear-history').addEventListener('click', guarded(() => removeHistory(false)), events);
    field('cancel').addEventListener('click', guarded(async () => {
        if (!active(current) || cancelling) return;
        const id = current.id, epoch = ++jobEpoch;
        cancelling = true;
        renderProgress();
        try {
            const updated = await request('jobs/' + id, 'DELETE');
            if (jobEpoch !== epoch) return;
            current = updated;
            render();
        } finally { cancelling = false; renderProgress(); scheduleRefresh(); }
    }), events);
    field('history').addEventListener('change', guarded(async () => {
        clearTimeout(timer);
        field('history-panel').open = false;
        status('');
        const id = field('history').value;
        showJob(id ? { id } : undefined);
        if (id) await refresh(true);
    }), events);
    root.querySelectorAll('[data-network-tab]').forEach(button => button.addEventListener('click', () => {
        if (!field('results').hidden) showTab(button.dataset.networkTab);
    }, events));
    const reasonLabel = key => discoveryReason(key, t);
    let reportKey, reportPromise;
    async function diagnosticReport() {
        const job = current;
        const logical = field('include-logical').checked;
        const key = current.id + ':' + current.results.revision + ':' + logical;
        if (key !== reportKey) {
            reportKey = key;
            reportPromise = request('jobs/' + current.id + '/diagnostics?include_logical=' + (logical ? '1' : '0')).catch(error => {
                if (reportKey === key) reportKey = null;
                throw error;
            });
        }
        const report = await reportPromise;
        if (job !== current || current.status === 'imported') return report;
        const currentLinks = new Map(current.results.links.map(link => [link.id, link]));
        const links = report.links.map(link => {
            const draft = currentLinks.get(link.id);
            if (!draft || !confirmedLink(draft)) return link;
            const reason = draft.kind === 'logical' && !logical ? 'logical-interface-opt-in'
                : onTarget(draft) ? 'already-exists' : !endpointsSelected(draft) ? 'outside-import'
                : draft.selected ? null : 'excluded';
            return { ...link, selected: draft.selected, confidence: draft.confirm ? 'manual' : draft.confidence,
                reason, import_status: reason ? 'skipped' : 'ready' };
        });
        const byId = new Map(links.map(link => [link.id, link]));
        return { ...report, links, records: report.records.map(record => {
            const link = byId.get(record.link_id);
            return link ? { ...record, selected: link.selected, import_reason: link.reason, import_status: link.import_status } : record;
        }), statistics: { ...report.statistics,
            physical_links: links.filter(link => link.kind !== 'logical' && ['unidirectional', 'bidirectional', 'manual'].includes(link.confidence)).length,
            review_links: links.filter(link => ['incomplete', 'logical-aggregate'].includes(link.confidence)).length,
            selected_links: links.filter(link => link.import_status === 'ready').length,
            skipped_links: links.filter(link => link.import_status === 'skipped').length,
            excluded_logical_links: links.filter(link => ['logical-interface-opt-in', 'aggregate-members-unconfirmed'].includes(link.reason)).length } };
    }
    async function renderDiagnostics() {
        const epoch = jobEpoch;
        const report = await diagnosticReport();
        if (epoch !== jobEpoch) return;
        const deviceName = id => report.devices[id]?.name || id;
        const statLabels = {
            addresses_observed: ['Обнаруженные IP', 'Discovered IPs'], unique_devices: ['Устройства', 'Devices'],
            additional_addresses: ['Дополнительные адреса', 'Additional addresses'], snmp_devices: ['Устройства с ответом SNMP', 'SNMP responders'],
            neighbor_records: ['Записи LLDP/CDP', 'LLDP/CDP records'], matched_records: ['Записи с найденным соседом', 'Records with matched neighbor'],
            matched_targets: ['Найденные устройства-соседи', 'Matched neighbor devices'],
            physical_links: ['Подтверждённые физические связи', 'Confirmed physical links'],
            excluded_logical_links: ['Исключённые логические связи', 'Excluded logical links'],
            selected_links: ['Выбрано для импорта', 'Selected for import'], skipped_links: ['Пропущено связей', 'Skipped links'],
            review_links: ['Связи на проверку', 'Links to review'], unresolved: ['Несопоставленные записи', 'Unmatched records'],
            imported_devices: ['Импортированные устройства', 'Imported devices'], imported_links: ['Импортированные связи', 'Imported links'],
        };
        field('statistics').replaceChildren(...Object.entries(statLabels).map(([key, label]) =>
            textElement('li', `${t(...label)} · ${report.statistics[key]}`)));
        field('conflicts').replaceChildren(...(report.conflicts.length ? report.conflicts.map(row =>
            textElement('li', [reasonLabel(row.reason), row.address, row.devices.map(deviceName).join(', ')].filter(Boolean).join(' · ')))
            : [textElement('li', t('Конфликтов идентификации нет', 'No identity conflicts'))]));
        const issues = report.records.filter(record => record.import_reason || record.import_status === 'unknown' && record.reason);
        const tableIssues = report.tables.flatMap(row => Object.entries(row.table_states || {})
            .filter(([, state]) => state !== 'read')
            .map(([table, state]) => [row.ip, table, reasonLabel(state)].join(' · ')));
        const probeIssues = report.probes.filter(row => row.snmp_state === 'auth_error'
            || row.snmp_state === 'unavailable').map(row => [row.ip, row.snmp_state === 'auth_error'
                ? t('SNMP отклонил учётные данные. Проверьте профиль.', 'SNMP rejected the credentials. Check the profile.')
                : t('Ответ SNMP не получен. Проверьте доступность и профиль.', 'No SNMP response. Check reachability and the profile.')].join(' · '));
        field('diagnostics').replaceChildren(...issues.slice(0, 100).map(row => textElement('li',
            [row.source_ip, deviceName(row.source), row.local_port || row.local_port_id, row.target ? deviceName(row.target) : row.management_ips?.join(', '),
                row.remote_port, reasonLabel(row.import_reason || row.reason)].filter(Boolean).join(' · '))),
            ...[...tableIssues, ...probeIssues].slice(0, 100).map(text => textElement('li', text)));
        if (issues.length > 100 || tableIssues.length > 100) field('diagnostics').append(textElement('li',
            t('Остальные записи доступны в полном отчёте.', 'More entries are available in the full report.')));
        field('addresses').textContent = report.probes.map(row =>
            [row.ip, row.icmp ? 'ICMP OK' : 'ICMP —', row.snmp ? 'SNMP OK' : 'SNMP —'].join(' · ')).join('\n');
        const search = field('diagnostic-search').value.trim().toLocaleLowerCase();
        for (const item of field('diagnostics').children) item.hidden = search && !item.textContent.toLocaleLowerCase().includes(search);
    }
    field('partitions').closest('details').addEventListener('toggle', guarded(async event => {
        if (!event.target.open || field('partitions').value) return;
        const epoch = jobEpoch;
        const full = await request('jobs/' + current.id);
        if (epoch !== jobEpoch) return;
        field('partitions').value = full.results.devices.filter(row => row.members.length).map(row => row.members.join(' ')).join('\n');
    }), events);
    field('export').addEventListener('click', guarded(async () => {
        const report = await diagnosticReport();
        const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url; link.download = 'linkvision-discovery.json'; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }), events);
    field('diagnostic-search').addEventListener('input', () => {
        const search = field('diagnostic-search').value.trim().toLocaleLowerCase();
        for (const item of field('diagnostics').children) item.hidden = search && !item.textContent.toLocaleLowerCase().includes(search);
    }, events);
    field('repartition').addEventListener('click', guarded(async () => {
        if (!canReview()) return;
        invalidate();
        const data = await request('jobs/' + current.id + '?view=review', 'PATCH', { revision: current.results.revision,
            partitions: field('partitions').value.trim().split('\n').map(line => line.trim().split(/\s+/)) });
        current.results = data.results; details.clear(); field('device-detail').hidden = true; detailId = null; render();
    }), events);
    for (const [name, page, renderPage] of [['device-filter', 'devices', renderDevices], ['search', 'devices', renderDevices], ['sort', 'devices', renderDevices],
        ['link-search', 'links', renderLinks], ['link-filter', 'links', renderLinks]]) {
        field(name).addEventListener('input', () => {
            clearTimeout(searchTimer);
            pages[page] = 0;
            dirtyPages.add(page);
            searchTimer = setTimeout(() => { if (tab === page && dirtyPages.has(page)) renderPage(); }, 120);
        }, events);
    }
    for (const [name, selected] of [['select-all', true], ['deselect', false]]) field(name).addEventListener('click', () => {
        if (!canReview()) return;
        visibleDevices().filter(deviceEligible).forEach(row => { row.selected = selected; }); invalidate(); renderDevices();
    }, events);
    field('select-links').addEventListener('click', () => {
        if (!canReview()) return;
        shownLinks().filter(canSelectLink).forEach(link => { link.selected = true; });
        invalidate(); renderLinks();
    }, events);
    field('preview').addEventListener('click', guarded(calculate), events);
    field('layout-export')?.addEventListener('click', () => downloadLayoutReport(layout?.report), events);
    field('include-logical').addEventListener('change', () => {
        for (const link of current?.results?.links || []) {
            if (link.kind === 'logical') link.selected = field('include-logical').checked && confirmedLink(link) && endpointsSelected(link);
        }
        invalidate();
        if (tab === 'links') renderLinks();
    }, events);
    field('fit').addEventListener('click', () => {
        field('preview-frame').scrollIntoView({ block: 'nearest' });
        preview?.fit();
    }, events);
    field('zoom-in').addEventListener('click', () => preview?.zoomBy(1.25), events);
    field('zoom-out').addEventListener('click', () => preview?.zoomBy(0.8), events);
    field('default-type').addEventListener('change', invalidate, events);
    field('map-name').addEventListener('input', () => { field('import').disabled = !layout || !field('map-name').value.trim(); }, events);
    for (const name of ['new-map', 'layout', 'layout-scope', 'routing', 'layout-profile', 'layout-orientation', 'layout-cards']) field(name)?.addEventListener('change', () => {
        if (name === 'new-map') updateTarget();
        invalidate();
    }, events);
    function setCurrentMapAvailable(available) {
        if (available === currentMapAvailable) return;
        currentMapAvailable = available;
        updateTarget();
        invalidate();
    }
    function updateTargetChoices() {
        const select = field('target-map');
        if (select.options.length) {
            select.options[0].textContent = currentMapAvailable ? t('Текущая карта', 'Current map')
                : t('Выберите другую карту', 'Choose another map');
        }
        field('map-choice').hidden = !mapId || select.options.length < 2
            || (currentMapAvailable && field('new-map').checked);
    }
    function updateTarget() {
        if (!currentMapAvailable) field('new-map').checked = true;
        field('new-map').disabled = !currentMapAvailable;
        const newMap = field('new-map').checked;
        field('layout').value = newMap ? 'full' : 'incremental';
        field('map-name').hidden = !newMap;
        field('target-unavailable').hidden = !mapId || currentMapAvailable;
        updateTargetChoices();
        field('existing-options').hidden = newMap;
        field('layout-scope').closest('label').hidden = newMap || !selectedSegment().length;
    }
    updateTarget();
    field('target-map').addEventListener('change', () => {
        field('go-target').disabled = !field('target-map').value || !canReview();
    }, events);
    field('go-target').addEventListener('click', guarded(async () => {
        const target = Number(field('target-map').value);
        if (!target || !canReview() || saving || importing) return;
        saving = true;
        try {
            await saveReview();
            sessionStorage.setItem(transferKey(target), current.id);
            window.location.assign('/map/' + target);
        } finally { saving = false; }
    }), events);
    field('import').addEventListener('click', guarded(async () => {
        if (!layout || !canReview() || importing) return;
        importing = true; field('import').disabled = true;
        renderProgress();
        try {
            const result = await request('jobs/' + current.id + '/import', 'POST', { revision: layout.revision,
                map_id: field('new-map').checked ? null : mapId, map_name: field('map-name').value,
                positions: layout.positions, viewport: layout.viewport, routes: layout.routes || {}, add_addresses: field('add-addresses').checked, add_interfaces: field('add-interfaces').checked,
                layout: field('layout').value !== 'none',
                include_logical: field('include-logical').checked,
                icmp_monitoring: field('icmp-monitoring').checked, monitor_links: field('monitor-links').checked,
                snmp_monitoring: field('snmp-monitoring').checked, snmp_verified_only: true,
                snmp_access: field('snmp-access').checked, snmp_profile: field('import-profile').value || null,
                update_monitoring: !field('new-map').checked && field('update-monitoring').checked,
                update_snmp_access: !field('new-map').checked && field('update-snmp-access').checked });
            current.status = 'imported';
            current.imported = result;
            reportKey = null;
            const open = field('open-map');
            open.href = '/map/' + result.map_id;
            open.hidden = false;
            const summary = t('Импортировано', 'Imported') + ' · ' + result.devices.length + ' ' + t('устройств', 'devices')
                + ' · ' + result.links.length + ' ' + t('связей', 'links')
                + ' · ICMP ' + (result.icmp_enabled ?? 0) + '/' + result.devices.length
                + (result.icmp_without_address?.length ? ' · ' + t('Нет адреса для мониторинга', 'No monitoring address') + ' ' + result.icmp_without_address.length : '');
            const missing = result.snmp_unavailable?.length || 0;
            status(missing ? summary + ' · ' + t('Требуется настроить SNMP', 'SNMP setup required') + ' · ' + missing : summary);
            render();
        } finally { importing = false; renderProgress(); if (layout) field('import').disabled = false; }
    }), events);
    const socketUpdate = data => {
        if (data.id !== current?.id || !active(current) || root.hidden || !modal.classList.contains('show')) return;
        if (!active(data) || !data.progress) { guarded(refresh)(); return; }
        current = { ...current, status: data.status, progress: data.progress };
        renderProgress();
        scheduleRefresh();
    };
    const reconnect = () => { joined = null; if (current && !root.hidden) guarded(refresh)(); };
    window.socket?.on('network_discovery_progress', socketUpdate);
    window.socket?.on('connect', reconnect);
    if (transferred) {
        window.bootstrap.Modal.getOrCreateInstance(modal).show();
        modal.querySelector('[data-network-mode="network"]').click();
    }
    // Switching between discovery modes leaves the same modal over the map.
    modal.addEventListener('show.bs.modal', () => setMapCovered(cy, true), events);
    modal.addEventListener('hidden.bs.modal', () => {
        setMapCovered(cy, false);
        clearTimeout(timer); timer = null;
        if (worker) invalidate();
    }, events);
    modal.addEventListener('shown.bs.modal', guarded(async () => {
        if (root.hidden) return;
        if (current) await refresh();
        else if (!metadataLoaded) await history();
    }), events);
    updateScreen();
    return () => { setMapCovered(cy, false); controller.abort(); clearTimeout(timer); clearTimeout(searchTimer); invalidate(); preview?.destroy();
        window.socket?.off('network_discovery_progress', socketUpdate); window.socket?.off('connect', reconnect); };
}
