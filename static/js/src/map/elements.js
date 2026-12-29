import { mapRevision, markMapChanged } from '../utils/state.js';
import { isMapBusy, scheduleResync } from './resync.js';
import { getCy } from './core.js';
import { boundNodePosition, setElementsLoaded, getBgImageSize } from './background.js';
import { addPulsingNode, removePulsingNode } from './pulse.js';
import { updateEdgeLabel, updateAllEdgeLabels, updateEdgeLabelsForNode, updateEdgeLabelsForNodes } from './edgeLabels.js';
import { updateEdgeCurves } from './edgeBundling.js';
import { refreshZoomEmphasis } from './zoomEmphasis.js';
import { updateAllGroups, updateGroupsForNodes } from './groupResize.js';
import { updateSidebarCounter, setSidebarCounter } from './sidebar.js';
import { http } from '../utils/http.js';
import { t } from '../i18n/i18n.js';

const wrapText = window.wrapText || ((text) => text);

export function shapeLabel(shape) {
    const label = wrapText(shape.description || '', 30);
    return shape.shape_type === 'map_link' ? '↗ ' + label : label;
}

// Keep only the latest values per device while a full snapshot is in flight.
let liveStatuses = null;
export function recordLiveStatuses(statuses, apply) {
    if (!liveStatuses) return;
    liveStatuses.apply = apply;
    for (const item of statuses) {
        const id = String(item.id);
        const merged = { ...liveStatuses.items.get(id), ...item };
        if (item.status === 'up') merged.acknowledged = false;
        liveStatuses.items.set(id, merged);
    }
}

// Номер последнего запущенного запроса: ответ устаревшего запроса (реконнект и
// map_updated пришли почти одновременно) игнорируется, а не накладывается.
let loadSeq = 0;
let loadRetryTimer = null;
const MAX_LOAD_RETRIES = 6; // паузы 2,4,8,16,30,30 с

function scheduleLoadRetry(mapId, attempt) {
    if (attempt >= MAX_LOAD_RETRIES) {
        if (typeof window.showToast === 'function') {
            window.showToast(t('toast.errorTitle'), t('connection.loadFailedMsg'), 'error');
        }
        // index.js по этому событию перезагрузит карту при следующем реконнекте.
        window.dispatchEvent(new CustomEvent('elements:loadfailed'));
        return;
    }
    const delay = Math.min(30000, 2000 * Math.pow(2, attempt));
    loadRetryTimer = setTimeout(() => {
        loadRetryTimer = null;
        if (String(window.currentMapId) !== String(mapId)) return;
        loadElements(mapId, attempt + 1);
    }, delay);
}

export function loadElements(mapId, attempt = 0) {
    const cy = getCy();
    if (!cy) return;

    if (liveStatuses?.cy === cy && liveStatuses.mapId === mapId) {
        // One follow-up read covers all reload requests received during this one.
        markMapChanged();
        return;
    }
    const revision = mapRevision;
    liveStatuses = { cy, mapId, items: new Map() };

    // ВАЖНО: граф больше НЕ очищается до ответа сервера. Раньше remove() шёл
    // перед fetch, и если сервер после рестарта ещё не отвечал, карта
    // оставалась пустой. Теперь старые элементы живут до успешной загрузки.
    const reqId = ++loadSeq;
    if (loadRetryTimer) {
        clearTimeout(loadRetryTimer);
        loadRetryTimer = null;
    }

    fetchWithRetry(`/api/map/${mapId}/elements`, { signal: AbortSignal.timeout(30000) })
        .then(res => res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`)))
        .then(data => {
            // Пока шёл запрос: запущен более свежий / карту закрыли или сменили.
            if (reqId !== loadSeq || getCy() !== cy) return;
            if (window.currentMapId != null && String(window.currentMapId) !== String(mapId)) return;

            const pending = liveStatuses;
            liveStatuses = null;
            const changed = revision !== mapRevision;
            const reload = () => window.withViewportRestore(() => loadElements(mapId));
            if (window.__mapLoadedOnce && (changed || isMapBusy())) {
                scheduleResync(reload);
                return;
            }

            const { width: bgW, height: bgH } = getBgImageSize();
            const startTime = performance.now();

            // Подготовка всех элементов для batch-операции
            const allElements = [];
            const groupMap = {};

            // ГРУППЫ - создаем с parent СРАЗУ
            if (data.groups && data.groups.length) {
                console.log('📦 Groups with parents:', data.groups.filter(g => g.parent_group_id).map(g => `${g.id}->${g.parent_group_id}`));
                
                // Строим карту групп для быстрого доступа
                data.groups.forEach(g => {
                    groupMap[g.id] = `group_${g.id}`;
                });
                
                // Создаем все группы С parent, если есть
                data.groups.forEach(g => {
                    const groupId = `group_${g.id}`;
                    const groupData = {
                        group: 'nodes',
                        data: {
                            id: groupId,
                            name: g.name,
                            color: g.color,
                            isGroup: true,
                            group_id: g.id,
                            fontSize: g.font_size || 11,
                        }
                    };
                    
                    // ★★★ КРИТИЧЕСКИ ВАЖНО: устанавливаем parent СРАЗУ при создании ★★★
                    if (g.parent_group_id && groupMap[g.parent_group_id]) {
                        groupData.data.parent = groupMap[g.parent_group_id];
                        console.log(`Creating group ${g.id} with parent ${g.parent_group_id}`);
                    }
                    
                    allElements.push(groupData);
                });
            }

            // ФИГУРЫ
            if (data.shapes && data.shapes.length) {
                console.log(`🔷 Loading ${data.shapes.length} shapes from API`);
                data.shapes.forEach(shape => {
                    console.log(`  Shape ${shape.id}: x=${shape.x}, y=${shape.y}`);
                    allElements.push({
                        group: 'nodes',
                        data: {
                            id: `shape_${shape.id}`,
                            isShape: true,
                            shape_type: shape.shape_type,
                            target_map_id: shape.target_map_id ?? null,
                            portal_shape: shape.portal_shape ?? null,
                            width: shape.width,
                            height: shape.height,
                            color: shape.color,
                            opacity: shape.opacity,
                            description: shape.description,
                            label: shapeLabel(shape),
                            fontSize: shape.font_size || 12
                        },
                        position: { x: shape.x, y: shape.y }
                    });
                });
            } else {
                console.log('🔷 No shapes in API response');
            }

            // УСТРОЙСТВА - оптимизированная обработка
            if (data.nodes && data.nodes.length) {
                data.nodes.forEach(n => {
                    if (!n.data || !n.data.id) return;
                    n.data.id = String(n.data.id);
                    if (n.data.group_id && groupMap[n.data.group_id]) {
                        // ВАЖНО: parent должен быть строкой ID родительского узла
                        n.data.parent = String(groupMap[n.data.group_id]);
                    } else {
                        delete n.data.parent;
                    }
                    if (bgW && bgH && n.data.x !== undefined && n.data.y !== undefined) {
                        const bounded = boundNodePosition({ x: n.data.x, y: n.data.y });
                        n.data.x = bounded.x;
                        n.data.y = bounded.y;
                    }
                    allElements.push(n);
                });
            }

            // РЁБРА - оптимизированная обработка
            if (data.edges && data.edges.length) {
                data.edges.forEach(e => {
                    if (!e.data || !e.data.source || !e.data.target) return;
                    e.data.source = String(e.data.source);
                    e.data.target = String(e.data.target);
                    e.data.id = `link_${String(e.data.id)}`;
                    if (e.data.font_size === undefined) e.data.font_size = 8;
                    const { source_interface, target_interface, ...data } = e.data;
                    e.data = { ...data, ...linkPorts(e.data) };
                    allElements.push(e);
                });
            }

            // Единая batch-операция для всех элементов
            cy.batch(() => {
                cy.elements().remove();
                cy.add(allElements);
            });

            // ★★★ Принудительно обновляем размеры групп после загрузки ★★★
            if (typeof window.forceUpdateAllGroups === 'function') {
                setTimeout(() => window.forceUpdateAllGroups(), 100);
            }

            // Проверка загруженных фигур
            if (cy) {
                const shapeNodes = cy.nodes('[isShape]');
                console.log(`Loaded ${shapeNodes.length} shapes into graph`);
                shapeNodes.forEach(n => {
                    const pos = n.position();
                    console.log(`  Shape ${n.id()}: x=${pos.x}, y=${pos.y}`);
                });
            }

            // Обновление меток, разведения линий и групп
            updateAllEdgeLabels();
            updateEdgeCurves();
            updateAllGroups();

            // Пересчитываем счётчик проблемных устройств в сайдбаре "от истины"
            // (по факту загруженных данных), а не полагаемся на накопленную
            // историю +1/-1 из socket-событий — так после force-перезагрузки
            // (например, после реконнекта сокета) счётчик гарантированно
            // корректен, даже если какие-то события были пропущены, пока
            // клиент был отключён.
            const problemCount = cy.nodes().filter(n =>
                !n.data('isGroup') && !n.data('isShape') &&
                n.data('acknowledged') !== true &&
                (n.data('monitoring_enabled') === true || n.data('monitoring_enabled') === 'true') &&
                (n.data('status') === 'down' || n.data('status') === 'partial')
            ).length;
            setSidebarCounter(mapId, problemCount);

            pending.apply?.([...pending.items.values()]);
            setElementsLoaded(true);
            cy.resize();
            window.dispatchEvent(new CustomEvent('elements:loaded'));

            // Оптимизированное применение стилей
            const downNodes = [];
            const partialNodes = [];

            cy.nodes().forEach(node => {
                const monitoringRaw = node.data('monitoring_enabled');
                const isMonitoringOff = (monitoringRaw === 'false' || monitoringRaw === false);
                if (!isMonitoringOff) {
                    const status = node.data('status');
                    if (status === 'down') downNodes.push(node);
                    else if (status === 'partial') partialNodes.push(node);
                }
            });

            // Пакетное применение стилей — один проход рендера
            cy.batch(() => {
                downNodes.forEach(node => addPulsingNode(cy, node, 'down'));
                partialNodes.forEach(node => addPulsingNode(cy, node, 'partial'));
            });

            const loadTime = performance.now() - startTime;
            console.log(`⚡ Elements loaded in ${loadTime.toFixed(0)}ms (${allElements.length} elements)`);

            if (typeof window.loadSidebarMaps === 'function') {
                setTimeout(() => window.loadSidebarMaps(), 300);
            }
            // A busy map must still show its first snapshot while edits continue.
            if (changed) scheduleResync(reload);
        })
        .catch(err => {
            if (reqId !== loadSeq) return; // уже идёт более свежая загрузка
            liveStatuses = null;
            if (getCy() !== cy || String(window.currentMapId) !== String(mapId)) return;
            console.error('Load elements error:', err);
            scheduleLoadRetry(mapId, attempt);
        });
}

export async function addDeviceToGraph(device) {
    const cy = getCy();
    if (!cy) return;
    if (cy.getElementById(String(device.id)).length) return;

    let groupParent = undefined;
    if (device.group_id) {
        let groupNode = cy.getElementById(`group_${device.group_id}`);
        if (!groupNode.length) {
            try {
                const groupData = await http.get(`/api/map/${window.currentMapId}/groups`);
                const group = groupData.find(g => g.id === device.group_id);
                if (group) {
                    groupNode = cy.add({
                        group: 'nodes',
                        data: {
                            id: `group_${group.id}`,
                            name: group.name,
                            color: group.color,
                            isGroup: true,
                            group_id: group.id,
                            fontSize: group.font_size || 11
                        }
                    });
                }
            } catch (err) { console.error(err); }
        }
        if (groupNode && groupNode.length) {
            // ВАЖНО: parent должен быть строкой
            groupParent = String(`group_${device.group_id}`);
        }
    }

    const ipLabel = device.primary_ip || device.ips?.[0] || '';

    cy.batch(() => {
        cy.add({
            group: 'nodes',
            data: {
                id: String(device.id),
                name: device.name,
                ip: ipLabel,
                primary_ip: ipLabel,
                ips: device.ips || [],
                type_id: device.type_id,
                type: device.type_name || device.type || "Unknown",
                hostname: device.hostname || device.name,
                group_id: device.group_id,
                unplaced: device.unplaced === true,
                parent: groupParent, // Теперь это строка или undefined
                monitoring_enabled: device.monitoring_enabled ? 'true' : 'false',
                status: device.status || 'up',
                acknowledged: device.acknowledged === true,
                quality_status: device.quality_status || 'unknown',
                quality_latency_ms: device.quality_latency_ms ?? null,
                quality_jitter_ms: device.quality_jitter_ms ?? null,
                quality_loss_percent: device.quality_loss_percent ?? null,
                iconUrl: device.iconUrl || '',
                width: device.width || null,
                height: device.height || null,
                fontSize: device.font_size || null
            },
            position: {
                x: device.x ?? device.pos_x ?? 100,
                y: device.y ?? device.pos_y ?? 100
            }
        });
    });
    cy.style().update();
    cy.resize(); // принудительный пересчёт размеров

    // Если добавленное устройство уже проблемное (и мониторится) — запускаем
    // пульсацию сразу, а не только после следующего статус-события.
    const monOn = device.monitoring_enabled === true || device.monitoring_enabled === 'true';
    if (monOn) {
        const added = cy.getElementById(String(device.id));
        if (device.status === 'down') addPulsingNode(cy, added, 'down');
        else if (device.status === 'partial') addPulsingNode(cy, added, 'partial');
    }

    console.log('Device added to graph:', device.id);
}

export function removeDeviceFromGraph(deviceId) {
    const cy = getCy();
    if (!cy) return;
    const node = cy.getElementById(String(deviceId));
    if (node.length) {
        const status = node.data('status');
        const monitoringOn = node.data('monitoring_enabled') === true || node.data('monitoring_enabled') === 'true';
        // Если удаляемое устройство прямо сейчас числилось алярмом в сайдбаре —
        // декрементируем счётчик, иначе он останется завышенным до перезагрузки
        // страницы (тот же класс бага, что и в updateDevice() выше).
        if (monitoringOn && (status === 'down' || status === 'partial')) {
            updateSidebarCounter(window.currentMapId, false);
        }
        // Останавливаем пульсацию, если она была
        removePulsingNode(cy, node);
        node.remove();
    }
}

export function updateDevice(device) {
    const cy = getCy();
    if (!cy) return;
    const node = cy.getElementById(String(device.id));
    if (!node.length) return;

    const has = (k) => Object.prototype.hasOwnProperty.call(device, k);
    const monitoringOn = device.monitoring_enabled === true || device.monitoring_enabled === 'true';
    const availableIps = device.ips || node.data('ips') || [];
    const ipLabel = has('primary_ip') ? (device.primary_ip || availableIps[0] || '')
        : (availableIps.includes(node.data('primary_ip')) ? node.data('primary_ip') : availableIps[0] || '');

    const wasMonitoringOn = node.data('monitoring_enabled') === true || node.data('monitoring_enabled') === 'true';
    const previousStatus = node.data('status');
    const wasAcknowledged = node.data('acknowledged') === true;

    node.data({
        name: device.name,
        type_id: device.type_id,
        ...(has("type_name") || has("type") ? { type: device.type_name || device.type || "Unknown" } : {}),
        ...(has("hostname") ? { hostname: device.hostname || device.name } : {}),
        group_id: device.group_id,
        monitoring_enabled: monitoringOn ? 'true' : 'false',
        ...(has('acknowledged') ? { acknowledged: device.acknowledged === true } : {}),
        // Обновляем только пришедшие поля (из сокета приходят iconUrl/ips/размеры,
        // из модалки — нет; так смена типа/IP отражается у других клиентов без F5,
        // а частичный вызов не затирает прежние значения).
        ...(has('ips') || has('primary_ip') ? { ip: ipLabel, primary_ip: ipLabel, ips: availableIps } : {}),
        ...(has('iconUrl') ? { iconUrl: device.iconUrl || '' } : {}),
        ...(has('width') ? { width: device.width ?? null } : {}),
        ...(has('height') ? { height: device.height ?? null } : {}),
        ...(has('quality_status') ? { quality_status: device.quality_status || 'unknown' } : {}),
        ...(has('quality_latency_ms') ? { quality_latency_ms: device.quality_latency_ms ?? null } : {}),
        ...(has('quality_jitter_ms') ? { quality_jitter_ms: device.quality_jitter_ms ?? null } : {}),
        ...(has('quality_loss_percent') ? { quality_loss_percent: device.quality_loss_percent ?? null } : {}),
    });

    // Мониторинг только что ВЫКЛЮЧИЛИ — status в data узла мог остаться
    // старым ('down'/'partial') от последнего пинга ДО отключения, потому
    // что раньше эта функция его не трогала вовсе. Из-за этого устройство,
    // явно выключенное из мониторинга через модалку, продолжало считаться
    // "алярмом" везде, где код проверяет просто node.data('status') —
    // в усилении при отдалении (zoomEmphasis.js) и в счётчике сайдбара,
    // хотя визуально узел уже показывался серым как отключённый.
    if (wasMonitoringOn && !monitoringOn) {
        const wasAlarm = !wasAcknowledged && (previousStatus === 'down' || previousStatus === 'partial');
        node.data({
            status: 'up',
            acknowledged: false,
            quality_status: 'unknown',
            quality_latency_ms: null,
            quality_jitter_ms: null,
            quality_loss_percent: null,
        });
        removePulsingNode(cy, node);
        if (wasAlarm) {
            updateSidebarCounter(window.currentMapId, false);
        }
    }

    let groupParent = null;
    if (device.group_id) {
        const groupNode = cy.getElementById(`group_${device.group_id}`);
        if (groupNode.length) {
            // parent должен быть строкой
            groupParent = String(`group_${device.group_id}`);
        }
    }
    // ВАЖНО: смена parent на уже существующем узле через node.data('parent', …)
    // молча не работает в Cytoscape — это лишь меняет поле данных, но не
    // переносит узел в новый compound-родитель на холсте. Именно поэтому
    // после назначения группы в модалке узел визуально оставался снаружи
    // группы до перезагрузки страницы (при перезагрузке узел создаётся
    // заново уже СРАЗУ с нужным parent, а создание — единственный случай,
    // когда прямое присваивание data сработало бы). Правильный API для
    // изменения родителя существующего элемента — eles.move().
    if ((node.data('parent') || null) !== groupParent) {
        node.move({ parent: groupParent });
    }

    // Серый стиль мониторинга в ver2 — чисто data-driven (селектор
    // node[monitoring_enabled="false"] в styles.js), поэтому достаточно обновить
    // data + пересчитать стиль: селектор сам наложит/снимет серый.
    cy.style().update();
    refreshZoomEmphasis();
}

export function addShapeToGraph(shape) {
    const cy = getCy();
    if (!cy) return;
    if (cy.getElementById(`shape_${shape.id}`).length) return;

    cy.batch(() => {
        cy.add({
            group: 'nodes',
            data: {
                id: `shape_${shape.id}`,
                isShape: true,
                shape_type: shape.shape_type,
                target_map_id: shape.target_map_id ?? null,
                portal_shape: shape.portal_shape ?? null,
                width: shape.width,
                height: shape.height,
                color: shape.color,
                opacity: shape.opacity,
                description: shape.description,
                label: shapeLabel(shape),
                fontSize: shape.font_size || 12
            },
            position: { x: shape.x ?? 100, y: shape.y ?? 100 }
        });
    });
}

export function removeShapeFromGraph(shapeId) {
    const cy = getCy();
    if (!cy) return;
    const node = cy.getElementById(`shape_${shapeId}`);
    if (node.length) {
        node.remove();
    }
}

export function removeLinkFromGraph(linkId) {
    const cy = getCy();
    if (cy) cy.getElementById(String(linkId)).remove();
}

function linkPorts(data) {
    const [source, target] = data.label?.split('↔') || [];
    return {
        noSourcePort: !data.source_interface,
        noTargetPort: !data.target_interface,
        srcIface: data.source_interface || source?.trim() || 'eth0',
        tgtIface: data.target_interface || target?.trim() || 'eth0',
    };
}

export function addLinkToGraph(linkData) {
    const cy = getCy();
    if (!cy) return;

    const srcId = String(linkData.source_device_id);
    const tgtId = String(linkData.target_device_id);
    const linkId = `link_${String(linkData.id)}`;

    // Проверим, не существует ли уже
    if (cy.getElementById(linkId).length) return;

    // Оба конца должны быть в графе — иначе Cytoscape бросит ошибку (ребро без узла).
    // Может случиться при переупорядочивании событий (связь пришла раньше устройства).
    if (!cy.getElementById(srcId).length || !cy.getElementById(tgtId).length) {
        console.warn('addLinkToGraph: пропущено — нет узла-конца связи', srcId, tgtId);
        return;
    }

    const ports = linkPorts(linkData);

    cy.batch(() => {
        cy.add({
            group: 'edges',
            data: {
                id: linkId,
                source: srcId,
                target: tgtId,
                label: linkData.label || ports.srcIface + ' ↔ ' + ports.tgtIface,
                link_type: linkData.link_type,
                layout_speed_bps: linkData.layout_speed_bps,
                color: linkData.line_color || '#6c757d',
                width: linkData.line_width || 2,
                style: linkData.line_style || 'solid',
                enabled: linkData.enabled !== false,
                manual_route: linkData.manual_route || null,
                display_name: linkData.display_name ?? null,
                source_display_name: linkData.source_display_name ?? null,
                target_display_name: linkData.target_display_name ?? null,
                font_size: linkData.font_size || 8,
                ...ports,
            }
        });
    });
    updateEdgeLabel(cy.getElementById(linkId));
    cy.style().update();
}

export function updateLinkInGraph(linkData) {
    const cy = getCy();
    if (!cy) return;

    const linkId = `link_${String(linkData.id)}`;
    const edge = cy.getElementById(linkId);
    if (!edge.length) return;

    const ports = {};
    if (Object.hasOwn(linkData, 'source_interface')) ports.noSourcePort = !linkData.source_interface;
    if (Object.hasOwn(linkData, 'target_interface')) ports.noTargetPort = !linkData.target_interface;
    if (Object.hasOwn(linkData, 'source_interface')) ports.srcIface = linkData.source_interface;
    if (Object.hasOwn(linkData, 'target_interface')) ports.tgtIface = linkData.target_interface;
    edge.data({
        ...ports,
        ...(Object.hasOwn(linkData, 'layout_speed_bps') ? { layout_speed_bps: linkData.layout_speed_bps } : {}),
        ...(Object.hasOwn(linkData, 'link_type') ? { link_type: linkData.link_type } : {}),
        color: linkData.line_color || edge.data('color'),
        width: linkData.line_width || edge.data('width'),
        style: linkData.line_style || edge.data('style'),
        ...(Object.hasOwn(linkData, 'enabled') ? { enabled: linkData.enabled } : {}),
        ...Object.fromEntries(['display_name', 'source_display_name', 'target_display_name']
            .filter(field => Object.hasOwn(linkData, field)).map(field => [field, linkData[field]])),
        ...(Object.hasOwn(linkData, 'manual_route') ? { manual_route: linkData.manual_route } : {}),
        font_size: linkData.font_size || edge.data('font_size'),
    });
    if (Object.keys(ports).length) updateEdgeLabel(edge);
    else if (linkData.label != null) edge.data('label', linkData.label);
    return edge;
}

export function updateDevicePositionInGraph(deviceId, x, y) {
    const cy = getCy();
    if (!cy) return;

    const node = cy.getElementById(String(deviceId));
    if (!node.length) return;

    node.position({ x, y });
    node.data('unplaced', false);
    // Пересчитываем только рёбра и группы, затронутые перемещённым узлом.
    updateEdgeLabelsForNode(node);
    if (typeof window.updateEdgeCurves === 'function') window.updateEdgeCurves();
    updateGroupsForNodes([node]);
}

export function updateDevicePositionsInGraph(positions) {
    const cy = getCy();
    if (!cy || !Array.isArray(positions)) return;

    const changedNodes = [];
    cy.batch(() => {
        positions.forEach(({ id, x, y, unplaced }) => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            const node = cy.getElementById(String(id));
            if (!node.length || node.data('isGroup') || node.data('isShape')) return;
            node.position({ x, y });
            node.data('unplaced', unplaced === true);
            changedNodes.push(node);
        });
    });

    if (!changedNodes.length) return;
    updateEdgeLabelsForNodes(changedNodes);
    if (typeof window.updateEdgeCurves === 'function') window.updateEdgeCurves();
    updateGroupsForNodes(changedNodes);
}

export function updateGroupInGraph(groupData) {
    const cy = getCy();
    if (!cy) return;

    const groupId = `group_${groupData.id}`;
    const groupNode = cy.getElementById(groupId);
    if (!groupNode.length) return;

    groupNode.data({
        name: groupData.name,
        color: groupData.color,
        fontSize: groupData.font_size || groupNode.data('fontSize'),
    });
    
    // Обработка смены родителя
    if (groupData.parent_group_id !== undefined) {
        const newParentId = groupData.parent_group_id ? `group_${groupData.parent_group_id}` : undefined;
        const currentParent = groupNode.parent();
        const currentParentId = currentParent.length ? currentParent.id() : undefined;
        
        if (currentParentId !== newParentId) {
            if (newParentId) {
                const parentNode = cy.getElementById(newParentId);
                if (parentNode.length) {
                    console.log(`Moving group ${groupData.id} to parent ${groupData.parent_group_id}`);
                    groupNode.move({ parent: parentNode });
                    // НЕМЕДЛЕННО обновляем размеры родителя
                    if (typeof window.forceUpdateAllGroups === 'function') {
                        setTimeout(() => window.forceUpdateAllGroups(), 50);
                    }
                } else {
                    console.warn(`Parent group ${groupData.parent_group_id} not found`);
                }
            } else {
                console.log(`Moving group ${groupData.id} to root`);
                groupNode.move({ parent: undefined });
                if (typeof window.forceUpdateAllGroups === 'function') {
                    setTimeout(() => window.forceUpdateAllGroups(), 50);
                }
            }
        }
    }
    
    if (typeof window.updateAllGroups === 'function') {
        window.updateAllGroups();
    }
    cy.style().update();
}

export function addGroupToGraph(groupData) {
    const cy = getCy();
    if (!cy) return;

    const groupId = `group_${groupData.id}`;
    if (cy.getElementById(groupId).length) return;

    // Создаём группу
    const groupEl = {
        group: 'nodes',
        data: {
            id: groupId,
            name: groupData.name,
            color: groupData.color,
            isGroup: true,
            group_id: groupData.id,
            fontSize: groupData.font_size || 11,
        }
    };
    
    // ★★★ Устанавливаем parent СРАЗУ при создании ★★★
    if (groupData.parent_group_id) {
        const parentId = `group_${groupData.parent_group_id}`;
        const parentNode = cy.getElementById(parentId);
        if (parentNode.length) {
            groupEl.data.parent = parentId;
            console.log(`Creating group ${groupData.id} with parent ${groupData.parent_group_id}`);
        } else {
            console.warn(`Parent group ${groupData.parent_group_id} not found when adding group ${groupData.id}`);
        }
    }

    cy.batch(() => {
        cy.add(groupEl);
    });
    cy.style().update();
    
    if (typeof window.updateAllGroups === 'function') {
        window.updateAllGroups();
    }
}

export function removeGroupFromGraph(groupId) {
    const cy = getCy();
    if (!cy) return;

    const groupIdStr = `group_${groupId}`;
    const groupNode = cy.getElementById(groupIdStr);
    if (groupNode.length) {
        // При удалении вложенной группы поднимаем её детей к ЕЁ родителю (а не на самый верх)
        const currentParent = groupNode.parent();
        // Получаем прямых детей (не потомков) — если группа свёрнута, children() вернёт пустой массив
        const children = groupNode.children();
        children.forEach(child => {
            child.move({ parent: currentParent.length ? currentParent : undefined });
        });
        groupNode.unwrap();
        groupNode.remove();
        if (typeof window.updateAllGroups === 'function') window.updateAllGroups();
    }
}

export function reloadMapElements() {
    const mapId = window.currentMapId;
    if (mapId) loadElements(mapId);
}

// Экспорт для глобального доступа
window.addShapeToGraph = addShapeToGraph;
window.removeShapeFromGraph = removeShapeFromGraph;

/** Отладка: показать все группы с их родителями в консоли */
window.debugGroups = function() {
    const cy = getCy();
    if (!cy) { console.error('cy not available'); return; }
    console.log('🔍 === Debug Groups ===');
    cy.nodes('[isGroup]').forEach(g => {
        const parent = g.parent();
        console.log(`${g.id()} "${g.data('name')}" parent: ${parent.length ? parent.id() : 'none'}`);
    });
    console.log('=== End Debug ===');
};
