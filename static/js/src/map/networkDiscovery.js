import { createPreview } from './smartLayout/preview.js';
import { relativeControl, controlPosition } from './linkGeometry.js';
import { captureTopology } from './smartLayout/snapshot.js';

export function initNetworkDiscovery(cy, mapId) {
    const modal = document.getElementById('snmpBatchModal');
    const root = modal?.querySelector('[data-network-panel]');
    if (!root) return () => {};
    const field = name => root.querySelector(`[data-network-${name}]`);
    const en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    const labels = { queued: t('В очереди', 'Queued'), running: t('Выполняется', 'Running'), cancelling: t('Отменяется', 'Cancelling'),
        cancelled: t('Отменено', 'Cancelled'), completed: t('Завершено', 'Completed'),
        completed_with_warnings: t('Завершено с предупреждениями', 'Completed with warnings'), failed: t('Ошибка', 'Failed'), imported: t('Импортировано', 'Imported'),
        existing: t('На карте', 'Existing'), new: t('Новое', 'New'), conflict: t('Конфликт', 'Conflict'),
        confirmed: t('Подтверждено', 'Confirmed'), observed: t('Обнаружено', 'Observed'), manual: t('Вручную', 'Manual') };
    const controller = new AbortController(), events = { signal: controller.signal };
    const active = job => ['queued', 'running', 'cancelling'].includes(job?.status);
    let joined, refreshing = false;
    let current, timer, types = [], worker, preview, layout, importing = false, generation = 0;
    if (!cy) {
        field('new-map').checked = true; field('new-map').disabled = true; field('layout').value = 'full';
    }
    const status = text => { field('status').textContent = text; };
    const key = `linkvision:network-discovery:${window.currentUserId}:${mapId}`;
    const request = async (path = '', method = 'GET', body) => {
        const response = await fetch('/api/network-discovery/' + path, { method, signal: controller.signal,
            headers: { 'Content-Type': 'application/json', 'X-CSRFToken': document.querySelector('meta[name="csrf-token"]')?.content || '' },
            ...(body && { body: JSON.stringify(body) }) });
        const data = await response.json();
        if (!response.ok) throw Error(data.error || t('Ошибка запроса', 'Request failed'));
        return data;
    };
    const invalidate = () => { layout = null; field('import').disabled = true; worker?.terminate(); worker = null; generation++; };
    const options = {
        icmp: [true, 'ICMP', 'ICMP'], snmp: [true, 'SNMP', 'SNMP'],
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
        label.className = 'col-md-6 small';
        const input = document.createElement('input');
        input.type = typeof value === 'boolean' ? 'checkbox' : 'number';
        input.className = input.type === 'checkbox' ? 'form-check-input me-2' : 'form-control form-control-sm';
        if (input.type === 'checkbox') input.checked = value;
        else { input.value = value; input.min = 0; input.step = name.endsWith('timeout') ? '.1' : '1'; }
        label.append(input, document.createTextNode(t(ru, english)));
        controls.set(name, input);
        field('options').append(label);
    }
    const settings = () => ({ scope: field('scope').value, exclusions: field('exclusions').value,
        preferred_scope: field('preferred').value,
        profiles: [...field('profiles').selectedOptions].map(option => option.value),
        profile_ranges: Object.fromEntries([...bindings].filter(([, input]) => input.value.trim()).map(([key, input]) => [key, input.value])),
        options: Object.fromEntries([...controls].map(([key, input]) => [key, input.type === 'checkbox' ? input.checked : Number(input.value)])) });
    const guarded = fn => async () => { try { await fn(); } catch (error) { if (!controller.signal.aborted) status(error.message); } };
    const typeSelect = row => {
        const select = document.createElement('select');
        select.className = 'form-select form-select-sm';
        select.add(new Option(t('Выберите тип', 'Choose type'), ''));
        for (const type of types) select.add(new Option(type.name, type.id));
        select.value = row.type_id || ''; select.disabled = Boolean(row.existing_id);
        select.addEventListener('change', () => { row.type_id = Number(select.value) || null; invalidate(); });
        return select;
    };
    function visibleDevices() {
        const term = field('search').value.toLowerCase();
        return (current.results?.devices || []).filter(row => [row.name, ...row.ips.map(ip => ip.address)].join(' ').toLowerCase().includes(term))
            .sort((a, b) => String(a[field('sort').value] || '').localeCompare(String(b[field('sort').value] || ''), undefined, { numeric: true }));
    }
    function renderDevices() {
        const body = field('devices');
        body.replaceChildren();
        for (const row of visibleDevices()) {
            const tr = document.createElement('tr');
            const cells = Array.from({ length: 4 }, () => { const td = document.createElement('td'); tr.append(td); return td; });
            const check = document.createElement('input'); check.type = 'checkbox'; check.checked = row.selected; check.disabled = row.match === 'conflict';
            check.addEventListener('change', () => { row.selected = check.checked; invalidate(); }); cells[0].append(check);
            const name = document.createElement('input'); name.className = 'form-control form-control-sm'; name.value = row.name; name.maxLength = 64; name.disabled = Boolean(row.existing_id);
            name.addEventListener('input', () => { row.name = name.value; invalidate(); });
            const ip = document.createElement('select'); ip.className = 'form-select form-select-sm';
            for (const value of row.ips.filter(ip => !ip.virtual && !ip.ambiguous)) ip.add(new Option(value.address, value.address));
            ip.value = row.primary_ip; ip.disabled = Boolean(row.existing_id); ip.addEventListener('change', () => { row.primary_ip = ip.value; invalidate(); });
            cells[1].append(name, ip);
            const detail = document.createElement('details'), summary = document.createElement('summary');
            summary.textContent = t('Все адреса и идентификаторы', 'Addresses and identity'); detail.append(summary);
            for (const entry of row.ips) {
                const label = document.createElement('label'); label.className = 'd-block small';
                const selected = document.createElement('input'); selected.type = 'checkbox'; selected.checked = entry.selected !== false;
                selected.addEventListener('change', () => { entry.selected = selected.checked; invalidate(); });
                label.append(selected, document.createTextNode(' ' + entry.address + ' ' + (entry.interface || '') + (entry.virtual ? ' [virtual]' : entry.ambiguous ? ' [ambiguous]' : '')));
                detail.append(label);
            }
            const identity = document.createElement('pre'); identity.className = 'small text-wrap'; identity.textContent = JSON.stringify(row.identity, null, 2); detail.append(identity); cells[1].append(detail);
            const hardware = document.createElement('div'); hardware.textContent = [row.vendor, row.model].filter(Boolean).join(' ');
            cells[2].append(hardware, typeSelect(row));
            cells[3].textContent = [labels[row.match], labels[row.confidence] || row.confidence, row.snmp ? 'SNMP' : 'ICMP',
                `${row.interfaces.length} IF · ${row.neighbors.length} LLDP/CDP`].join(' · ');
            const inventory = document.createElement('details'), inventoryTitle = document.createElement('summary');
            inventoryTitle.textContent = t('Интерфейсы', 'Interfaces'); inventory.append(inventoryTitle);
            inventory.addEventListener('toggle', () => {
                if (!inventory.open || inventory.children.length > 1) return;
                const text = document.createElement('pre'); text.className = 'small text-wrap';
                text.textContent = row.interfaces.map(p => [p.if_index, p.name, p.description, p.alias, p.mac,
                    p.oper_status, p.speed_bps].filter(value => value != null).join(' · ')).join('\n');
                inventory.append(text);
            }); cells[3].append(inventory);
            body.append(tr);
        }
    }
    function render() {
        const progress = current.progress || {};
        root.dataset.jobStatus = current.status;
        status([labels[current.status] || current.status, progress.stage || '', `${progress.checked || 0}/${progress.total || 0} IP`,
            `${progress.devices || 0} ${t('устройств', 'devices')}`, `${progress.links || 0} ${t('связей', 'links')}`,
            `${progress.errors || 0} ${t('ошибок', 'errors')}`, current.error || ''].filter(Boolean).join(' · '));
        field('cancel').hidden = !active(current);
        field('preview').disabled = active(current) || ['imported', 'failed'].includes(current.status);
        field('repartition').disabled = active(current) || current.status === 'imported';
        field('progress').max = progress.total || 1; field('progress').value = progress.checked || 0;
        field('results').hidden = !current.results?.devices?.length;
        renderDevices();
        field('devices').querySelectorAll('input, select').forEach(input => { input.disabled ||= active(current) || current.status === 'imported'; });
        field('links').replaceChildren();
        for (const link of current.results?.links || []) {
            const label = document.createElement('label'); label.className = 'd-block small mb-1';
            const check = document.createElement('input'); check.type = 'checkbox'; check.checked = link.selected; check.disabled = link.confidence === 'incomplete';
            check.addEventListener('change', () => { link.selected = check.checked; invalidate(); });
            const names = new Map(current.results.devices.map(d => [d.id, d.name]));
            label.append(check, document.createTextNode(` ${names.get(link.source)} · ${link.source_interface} ↔ ${names.get(link.target)} · ${link.target_interface} · ${link.protocols.join('/')} · ${link.confidence}`));
            const edit = document.createElement('details'), summary = document.createElement('summary');
            summary.textContent = t('Проверить интерфейсы', 'Review interfaces'); edit.append(summary);
            for (const side of ['source', 'target']) {
                const input = document.createElement('input'); input.className = 'form-control form-control-sm mb-1';
                input.maxLength = 32; input.value = link[side + '_interface'];
                input.addEventListener('change', () => { link[side + '_interface'] = input.value; link.edited = true; link.confirm = false; invalidate(); });
                edit.append(input);
            }
            const confirm = document.createElement('label'), accept = document.createElement('input'); accept.type = 'checkbox'; accept.checked = link.confirm === true;
            accept.addEventListener('change', () => { link.confirm = accept.checked; invalidate(); });
            confirm.append(accept, document.createTextNode(t(' Подтверждаю соответствие портов', ' Confirm port mapping'))); edit.append(confirm);
            field('links').append(label, edit);
        }
        field('diagnostics').textContent = JSON.stringify({ conflicts: current.results?.conflicts || [],
            unresolved: current.results?.unresolved || [], notObserved: current.results?.not_observed || [],
            errors: (current.results?.observations || []).filter(row => row.errors?.length).map(row => ({ ip: row.ip, reasons: row.errors })), progress }, null, 2);
        field('addresses').textContent = (progress.address_results || []).map(row =>
            [row.ip, row.context || 'default', row.icmp ? 'ICMP OK' : 'ICMP —', row.snmp ? 'SNMP OK' : 'SNMP —',
                row.response_ms != null ? row.response_ms + ' ms' : '', (row.ranges || []).join(', ')].join(' · ')).join('\n');
        field('partitions').value = (current.results?.devices || []).map(row => row.members.join(' ')).join('\n');
    }
    async function refresh() {
        if (!current || refreshing) return;
        refreshing = true; clearTimeout(timer);
        try {
            const updated = await request('jobs/' + current.id);
            if (layout && layout.revision !== updated.results?.revision) invalidate();
            current = updated;
            if (joined !== current.id && window.socket?.connected) {
                window.socket.emit('join_room', 'network-discovery:' + current.id); joined = current.id;
            }
            render();
        } finally {
            refreshing = false;
            if (active(current) && modal.classList.contains('show')) timer = setTimeout(guarded(refresh), 2000);
        }
    }
    function renderBindings() {
        const previous = new Map([...bindings].map(([key, input]) => [key, input.value]));
        bindings.clear(); field('profile-ranges').replaceChildren();
        for (const option of field('profiles').selectedOptions) {
            const label = document.createElement('label'); label.className = 'form-label d-block small';
            const input = document.createElement('textarea'); input.className = 'form-control form-control-sm'; input.rows = 2;
            input.value = previous.get(option.value) || '';
            input.placeholder = t('Пусто — вся разрешённая область', 'Empty means the entire permitted scope');
            label.append(document.createTextNode(option.textContent), input);
            field('profile-ranges').append(label); bindings.set(option.value, input);
        }
    }
    async function history() {
        const data = await request('jobs');
        types = data.types;
        field('profiles').replaceChildren(...data.profiles.map(row => new Option(row.name, row.id, row.id === 'global', row.id === 'global')));
        renderBindings();
        field('history').replaceChildren(new Option(t('Выберите запуск', 'Choose a discovery'), ''), ...data.jobs.map(row => new Option(`${row.created_at} · ${row.status}`, row.id)));
        if (!current) {
            let saved; try { saved = localStorage.getItem(key); } catch { /* Optional storage. */ }
            const previous = data.jobs.find(job => job.id === saved) || data.jobs[0];
            if (previous) { current = previous; await refresh(); field('history').value = previous.id; }
        }
    }
    async function saveReview() {
        if (active(current)) throw Error(t('Дождитесь завершения обнаружения', 'Wait for discovery to finish'));
        const data = await request('jobs/' + current.id, 'PATCH', {
            revision: current.results.revision,
            devices: current.results.devices.map(row => ({ id: row.id, name: row.name, primary_ip: row.primary_ip,
                type_id: row.type_id, selected: row.selected, ips: row.ips.filter(ip => ip.selected !== false).map(ip => ip.address) })),
            links: current.results.links.map(row => ({ id: row.id, selected: row.selected,
                ...(row.edited && { source_interface: row.source_interface, target_interface: row.target_interface }),
                ...(row.confirm && { confirm: true }) })),
        });
        current.results = data.results;
    }
    async function calculate() {
        invalidate();
        if (!current.results.devices.some(row => row.selected)) throw Error(t('Выберите устройства для импорта.', 'Choose devices to import.'));
        await saveReview();
        const newMap = field('new-map').checked, mode = field('layout').value;
        const graph = newMap ? { nodes: [], groups: [], edges: [] } : captureTopology(cy, new Set(), true).topology;
        [...graph.nodes, ...graph.groups].forEach(node => { node.fixed = true; });
        const mapping = new Map();
        for (const row of current.results.devices.filter(row => row.selected)) {
            const id = !newMap && row.existing_id ? String(row.existing_id) : 'discovery-' + row.id;
            mapping.set(row.id, id);
            if (!graph.nodes.some(node => node.id === id)) {
                const type = types.find(type => type.id === row.type_id);
                const w = type?.width || 40, h = type?.height || 40;
                const measure = document.createElement('canvas').getContext('2d'); measure.font = 'bold 12px Arial';
                const labelW = Math.max(100, measure.measureText(row.name).width + 20);
                graph.nodes.push({ id, name: row.name, type: type?.name, visible: true, w, h, iconW: w, iconH: h,
                    icon: type?.icon ? '/static/uploads/icons/' + encodeURIComponent(type.icon) : undefined,
                    label: { x: 0, y: h / 2 + 20, w: labelW, h: 36 }, labelW, unplaced: true,
                    ...(mode !== 'full' && { x: 0, y: 0 }) });
            }
        }
        for (const link of current.results.links.filter(link => link.selected && (newMap || !link.existing_id) && mapping.has(link.source) && mapping.has(link.target))) {
            graph.edges.push({ id: 'discovery-' + link.id, source: mapping.get(link.source), target: mapping.get(link.target), visible: true, enabled: true });
        }
        if (!newMap && !current.results.devices.some(row => row.selected && !row.existing_id)) {
            layout = { positions: {}, revision: current.results.revision };
            preview ||= createPreview(field('canvas'));
            preview.present(graph, { positions: {}, groupBounds: {} });
            field('import').disabled = false;
            status(t('Новых устройств нет. Проверьте обновления и новые связи перед импортом.', 'No new devices. Review updates and new links before import.'));
            return;
        }
        const token = generation;
        status(t('Расчёт предпросмотра…', 'Calculating preview…'));
        const pending = new Worker(root.dataset.worker);
        worker = pending;
        pending.onmessage = ({ data }) => {
            pending.terminate();
            if (token !== generation) return;
            worker = null;
            if (data.error) { status(data.error); return; }
            const result = data.candidates.find(c => c.variant !== 'original' && c.applicable);
            if (!result) { status(t('Раскладка не помещается. Измените режим.', 'No applicable layout. Change the mode.')); return; }
            const positions = {};
            for (const [temporary, id] of mapping) positions[temporary] = result.positions[id] || graph.nodes.find(n => n.id === id);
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
            layout = { positions, routes, viewport, revision: current.results.revision };
            preview ||= createPreview(field('canvas'));
            preview.present(graph, result);
            field('import').disabled = false;
            status(viewport ? t('Общий вид слишком велик для минимального зума редактора. После импорта откроется участок у ключевого узла; проверьте композицию.', 'The diagram exceeds the editor overview zoom range. Import opens a key node area; review the composition.')
                : t('Проверьте схему и подтвердите импорт.', 'Review the diagram and confirm import.'));
        };
        pending.onerror = () => { if (token !== generation) return; invalidate(); status(t('Ошибка расчёта', 'Layout failed')); };
        worker.postMessage({ topology: graph, mode, settings: { zeroState: newMap, routing: field('routing').value }, alternatives: false });
    }
    modal.querySelectorAll('[data-network-mode]').forEach(button => button.addEventListener('click', guarded(async () => {
        const network = button.dataset.networkMode === 'network';
        root.hidden = !network;
        modal.querySelector('[data-network-neighbors]').hidden = network;
        modal.querySelector('.modal-footer').hidden = network;
        if (network) { await history(); preview?.fit(); }
    }), events));
    field('save-profile').addEventListener('click', guarded(async () => {
        const inputs = [...root.querySelectorAll('[data-network-secret]')];
        const secrets = Object.fromEntries(inputs.filter(input => input.value).map(input => [input.dataset.networkSecret, input.value]));
        let saved;
        try {
            saved = await request('profiles', 'POST', { name: field('profile-name').value.trim(), secrets,
                options: { enabled: true, version: field('profile-version').value, username: field('profile-username').value,
                    context_name: field('profile-context').value, security_level: field('profile-security').value,
                    auth_protocol: field('profile-auth').value, priv_protocol: field('profile-privacy').value } });
        } finally { inputs.forEach(input => { input.value = ''; }); }
        await history();
        for (const option of field('profiles').options) option.selected = option.value === saved.id;
        renderBindings(); status(t('Профиль сохранён. Выберите область и запустите обнаружение.', 'Profile saved. Choose a scope and start discovery.'));
    }), events);
    field('profiles').addEventListener('change', renderBindings, events);
    field('count').addEventListener('click', guarded(async () => {
        const value = await request('scope', 'POST', settings()); field('count-text').textContent = value.count + ' IP';
    }), events);
    field('start').addEventListener('click', guarded(async () => {
        invalidate(); clearTimeout(timer);
        current = await request('jobs', 'POST', { ...settings(), map_id: mapId });
        try { localStorage.setItem(key, current.id); } catch { /* Optional storage. */ }
        field('history').add(new Option(current.created_at + ' · ' + current.status, current.id, true, true));
        render(); timer = setTimeout(guarded(refresh), 1000);
    }), events);
    field('refresh').addEventListener('click', guarded(refresh), events);
    field('cancel').addEventListener('click', guarded(async () => { current = await request('jobs/' + current.id, 'DELETE'); render(); }), events);
    field('history').addEventListener('change', guarded(async () => { invalidate(); clearTimeout(timer); current = { id: field('history').value }; await refresh(); }), events);
    field('repartition').addEventListener('click', guarded(async () => {
        invalidate();
        const data = await request('jobs/' + current.id, 'PATCH', { revision: current.results.revision,
            partitions: field('partitions').value.trim().split('\n').map(line => line.trim().split(/\s+/)) });
        current.results = data.results; render();
    }), events);
    for (const name of ['search', 'sort']) field(name).addEventListener('input', renderDevices, events);
    for (const [name, selected] of [['select-all', true], ['deselect', false]]) field(name).addEventListener('click', () => {
        visibleDevices().filter(row => row.match !== 'conflict').forEach(row => { row.selected = selected; }); invalidate(); renderDevices();
    }, events);
    field('preview').addEventListener('click', guarded(calculate), events);
    for (const name of ['new-map', 'layout', 'routing']) field(name).addEventListener('change', () => {
        invalidate(); if (name === 'new-map') field('layout').value = field(name).checked ? 'full' : 'incremental';
    }, events);
    field('import').addEventListener('click', guarded(async () => {
        if (!layout || importing) return;
        importing = true; field('import').disabled = true;
        try {
            const result = await request('jobs/' + current.id + '/import', 'POST', { revision: layout.revision,
                map_id: field('new-map').checked ? null : mapId, map_name: field('map-name').value,
                positions: layout.positions, viewport: layout.viewport, routes: layout.routes || {}, add_addresses: field('add-addresses').checked, add_interfaces: field('add-interfaces').checked,
                icmp_monitoring: field('icmp-monitoring').checked, monitor_links: field('monitor-links').checked, snmp_monitoring: field('snmp-monitoring').checked });
            window.location.assign('/map/' + result.map_id);
        } finally { importing = false; if (layout) field('import').disabled = false; }
    }), events);
    const socketUpdate = data => { if (data.id === current?.id && active(current) && modal.classList.contains('show')) guarded(refresh)(); };
    const reconnect = () => { joined = null; if (current && !root.hidden) guarded(refresh)(); };
    window.socket?.on('network_discovery_progress', socketUpdate);
    window.socket?.on('connect', reconnect);
    modal.addEventListener('hidden.bs.modal', () => { clearTimeout(timer); timer = null; if (worker) invalidate(); }, events);
    modal.addEventListener('shown.bs.modal', guarded(async () => { if (!root.hidden) { if (current) await refresh(); else await history(); } }), events);
    return () => { controller.abort(); clearTimeout(timer); invalidate(); preview?.destroy();
        window.socket?.off('network_discovery_progress', socketUpdate); window.socket?.off('connect', reconnect); };
}
