import { initNetworkDiscovery } from './networkDiscovery.js';
import { initPaths } from './pathAnalysis/controller.js';
import { initLinkUtilization } from './linkUtilization.js';
import { initNeighborDiscovery } from './neighborDiscovery.js';
import { initSnmpBatch } from './snmpBatch.js';
import { initSnmpEvents } from './snmpEvents.js';
import { initSnmpSettings } from '../snmpSettings.js';
import { initCy } from './core.js';
import { loadBackground, setElementsLoaded, setBackgroundLoaded, markUserInteracted, resetUserInteracted, fitImageToView, updateMapBackground } from './background.js';
import { loadElements, recordLiveStatuses } from './elements.js';
import { initInteractions, flushPendingDragSaves } from './interactions.js';
import { initNewNodeFeedback } from './newNodeFeedback.js';
import { initModes, setMode, isLinkMode, withTemporaryPanning } from './modes.js';
import { initResync, scheduleResync, isMapBusy } from './resync.js';
import { initViewport, saveViewportToServer, withViewportRestore } from './viewport.js';
import { initLayout } from './layout.js';
import { initSearch } from './search.js';
import { initVisibility, applyMapVisibility, getStatusFilter } from './visibility.js';
import { initLayers, refreshLayers } from './layers.js';
import { initSavedViews } from './savedViews.js';
import { initLock } from './lock.js';
import { initFullscreen } from './fullscreen.js';
import { initPulse, addPulsingNode, removePulsingNode } from './pulse.js';
import { initBulk, updateBulkEditButton } from './bulk.js';
import { initSidebarCounter, updateSidebarCounter } from './sidebar.js';
import { initMinimap } from './minimap.js';
import { initMapSummary } from './mapSummary.js';
import { initPortalStatuses } from './portalStatuses.js';
import { applyAcknowledgment } from './deviceAck.js';
import { initDeviceInspector } from './deviceInspector.js';
import { initUndoRedo } from './undoRedo.js';
import { beginSelfUpdate, endSelfUpdate, markMapChanged, isLocalOperation } from '../utils/state.js';
import { restoreCollapseState, refreshAllCollapsedStatuses, collapseGroup, expandGroup } from './groupCollapse.js';

// Импорт функций для инкрементальных обновлений
import {
    addDeviceToGraph as _addDeviceToGraph,
    removeDeviceFromGraph as _removeDeviceFromGraph,
    updateDevice as _updateDevice,
    addLinkToGraph,
    updateLinkInGraph,
    removeLinkFromGraph as _removeLinkFromGraph,
    addShapeToGraph as _addShapeToGraph,
    shapeLabel,
    removeShapeFromGraph as _removeShapeFromGraph,
    updateDevicePositionInGraph,
    updateDevicePositionsInGraph,
    addGroupToGraph,
    updateGroupInGraph,
    removeGroupFromGraph,
    reloadMapElements as _reloadMapElements,
} from './elements.js';

// Импорт для обновления меток и групп
import { updateAllEdgeLabels } from './edgeLabels.js';
import { updateEdgeCurves } from './edgeBundling.js';
import { initZoomEmphasis, refreshNodeZoomEmphasis } from './zoomEmphasis.js';
import { updateQualityMeasurements } from './qualityMeasurements.js';
import { initDeviceLabels } from './deviceLabels.js';
import { initLinkLabels } from './linkLabels.js';
import { cleanupLinkEditing } from './linkEditing.js';
import { refreshCollapsedLinkStates } from './groupCollapse.js';
import { initMapExport } from './mapExport.js';
import { updateAllGroups } from './groupResize.js';

// ─── Утилиты жизненного цикла карты и Socket.IO ────────────────────────────────
// initMap() может вызываться повторно без полной перезагрузки страницы. Все
// обработчики, созданные предыдущим экземпляром карты, нужно снять, иначе одно
// событие Socket.IO начнёт применяться несколько раз.
let mapCleanupHandlers = [];

function clearMapCleanupHandlers() {
    mapCleanupHandlers.forEach(cleanup => {
        try {
            cleanup();
        } catch (error) {
            console.error('Error cleaning up map listener:', error);
        }
    });
    mapCleanupHandlers = [];
}

function registerMapCleanup(cleanup) {
    mapCleanupHandlers.push(cleanup);
}

export function initMap(mapId) {
    clearMapCleanupHandlers();
    window.currentMapId = mapId;
    const reloadCurrentMap = () => withViewportRestore(() => loadElements(mapId));
    window.__mapLoadedOnce = false;
    if (!mapId || isNaN(parseInt(mapId))) {
        initCy(null);
        setElementsLoaded(true);
        setBackgroundLoaded(true);
        return;
    }

    if (window.socket) {
        const joinMapRoom = () => {
            window.socket.emit('join_room', `map_${mapId}`);
            window.socket.emit('request_status', { map_id: mapId });
        };
        let initialLoadFailed = false;
        const markInitialLoadFailed = () => { initialLoadFailed = true; };
        window.addEventListener('elements:loadfailed', markInitialLoadFailed);
        registerMapCleanup(() => window.removeEventListener('elements:loadfailed', markInitialLoadFailed));

        if (window.socket.connected) joinMapRoom();

        const handleSocketConnect = () => {
            joinMapRoom();
            if (window.__mapLoadedOnce) {
                refreshLayers().catch(error => console.warn('Layer resync failed:', error));
                scheduleResync(reloadCurrentMap);
            } else if (initialLoadFailed) {
                initialLoadFailed = false;
                loadElements(mapId);
            } else {
                // The first HTTP read may predate the room subscription.
                markMapChanged();
            }
        };
        window.socket.on('connect', handleSocketConnect);
        registerMapCleanup(() => window.socket.off('connect', handleSocketConnect));
    }

    const cy = initCy(mapId);
    window.cy = cy;
    registerMapCleanup(cleanupLinkEditing);
    registerMapCleanup(initResync(cy, { isExtraBusy: () => isLinkMode() || window.linkGeometryEditing === true }));
    // HTML-подписи устройств: слой создаётся до загрузки элементов, чтобы у
    // добавляемых узлов сразу гасилась нативная подпись (без «мигания»).
    initDeviceLabels(cy);
    registerMapCleanup(initLinkLabels(cy));
    registerMapCleanup(initMapExport(cy));
    window.dispatchEvent(new CustomEvent('linkvision:cy-ready', { detail: { cy } }));

    // Отмена «телепортации»: если пользователь начал скроллить/зумить/тянуть карту
    // до того, как отработал начальный авто-фит (фон+элементы грузятся асинхронно),
    // помечаем взаимодействие — и авто-фит уже не перекрывает вид.
    resetUserInteracted();
    const cyContainer = document.getElementById('cy');
    if (cyContainer) {
        const onFirstInteract = () => {
            markUserInteracted();
            cyContainer.removeEventListener('wheel', onFirstInteract);
            cyContainer.removeEventListener('mousedown', onFirstInteract);
        };
        cyContainer.addEventListener('wheel', onFirstInteract, { passive: true });
        cyContainer.addEventListener('mousedown', onFirstInteract);
        registerMapCleanup(() => {
            cyContainer.removeEventListener('wheel', onFirstInteract);
            cyContainer.removeEventListener('mousedown', onFirstInteract);
        });
    }

    const { saveState, prepareState } = initUndoRedo(cy);
    window.saveState = saveState;
    initInteractions(cy, prepareState);
    initNewNodeFeedback(cy);
    initModes(cy);
    initViewport(cy);
    initLayout(cy, prepareState);
    initVisibility(cy);
    initSearch(cy);
    initLayers(mapId);
    registerMapCleanup(initSavedViews(cy, mapId));
    initLock(cy);
    initFullscreen();
    initZoomEmphasis(cy);
    initPulse(cy);
    initBulk(cy, flushPendingDragSaves);
    window.addEventListener('linkvision:map-filter-changed', updateBulkEditButton);
    registerMapCleanup(() => window.removeEventListener('linkvision:map-filter-changed', updateBulkEditButton));
    initSidebarCounter(cy);
    initMinimap(cy);
    registerMapCleanup(initMapSummary(cy));
    registerMapCleanup(initPortalStatuses(cy, mapId, window.socket));
    registerMapCleanup(initDeviceInspector(cy));
    const pathMetrics = {};
    registerMapCleanup(initLinkUtilization(cy, mapId, pathMetrics));
    registerMapCleanup(initPaths(cy, pathMetrics));
    registerMapCleanup(initNeighborDiscovery(mapId));
    registerMapCleanup(initNetworkDiscovery(cy, Number(mapId)));
    registerMapCleanup(initSnmpBatch(cy,mapId));
    registerMapCleanup(initSnmpEvents(cy,mapId));

    const bgEl = document.getElementById('cy-background');
    if (bgEl && bgEl.dataset.background) loadBackground(bgEl.dataset.background);
    else setBackgroundLoaded(true);

    // Состояние свёрнутых групп восстанавливаем ПОСЛЕ того, как элементы реально
    // добавлены в граф: loadElements() ходит на сервер асинхронно, и вызов сразу
    // после него отрабатывал по пустому графу — из-за этого после F5 все группы
    // оказывались развёрнутыми. 'elements:loaded' диспатчится в elements.js.
    const restoreCollapsedGroups = () => {
        if (typeof restoreCollapseState === 'function') restoreCollapseState();
    };
    window.addEventListener('elements:loaded', restoreCollapsedGroups);
    registerMapCleanup(() => window.removeEventListener('elements:loaded', restoreCollapsedGroups));

    // Начальную историю фиксируем после завершения загрузки элементов, а не
    // через фиксированный таймер: медленный ответ сервера иначе оставлял пустой
    // снимок, и первый undo не мог восстановить исходные позиции.
    const saveInitialState = () => {
        if (typeof window.saveState === 'function') window.saveState('initial');
    };
    window.addEventListener('elements:loaded', saveInitialState, { once: true });
    registerMapCleanup(() => window.removeEventListener('elements:loaded', saveInitialState));

    // Флаг «карта хотя бы раз загружена» ставим по факту загрузки, а не сразу
    // после запуска запроса — иначе реконнект во время первой загрузки запускал
    // второй, параллельный reload.
    const markLoadedOnce = () => { window.__mapLoadedOnce = true; };
    window.addEventListener('elements:loaded', markLoadedOnce, { once: true });
    registerMapCleanup(() => window.removeEventListener('elements:loaded', markLoadedOnce));

    window.addEventListener('elements:loaded', applyMapVisibility);
    registerMapCleanup(() => {
        window.removeEventListener('elements:loaded', applyMapVisibility);
    });
    loadElements(mapId);

    if (!window.socket) {
        console.warn('⚠ window.socket не инициализирован — реалтайм отключён');
        return;
    }

    const listenSocket = (event, handler) => {
        window.socket.on(event, handler);
        registerMapCleanup(() => window.socket.off(event, handler));
    };
    const onMapEvent = (event, handler) => listenSocket(event, data => {
        if (Number(data.map_id) !== Number(mapId) || isLocalOperation(data.operation_id)) return;
        markMapChanged();
        handler(data);
    });
    onMapEvent('layers_updated', () => refreshLayers().catch(() => {}));
    onMapEvent('device_acknowledged', data => {
        applyAcknowledgment(cy, cy.getElementById(String(data.id)), data.acknowledged);
    });

    function writeChangedData(node, values) {
        const changed = Object.fromEntries(
            Object.entries(values).filter(([key, value]) => node.data(key) !== value)
        );
        if (Object.keys(changed).length) node.data(changed);
    }

    listenSocket('device_status', item => applyStatuses([item]));
    listenSocket('device_status_batch', applyStatuses);

    function applyStatuses(statuses) {
        recordLiveStatuses(statuses, applyStatuses);
        let groupStatusChanged = false;
        const changedNodes = new Set();
        cy.batch(() => {
            statuses.forEach(item => {
                const node = cy.getElementById(String(item.id));
                if (!node.length) return;

                const monitoringRaw = Object.prototype.hasOwnProperty.call(item, 'monitoring_enabled')
                    ? item.monitoring_enabled
                    : node.data('monitoring_enabled');
                const monitoringEnabled = (monitoringRaw === true || monitoringRaw === 'true');
                const oldMonitoring = node.data('monitoring_enabled');
                const oldQuality = node.data('quality_status');
                if (Object.prototype.hasOwnProperty.call(item, 'monitoring_enabled')) {
                    writeChangedData(node, { monitoring_enabled: monitoringEnabled ? 'true' : 'false' });
                }
                if (oldMonitoring !== node.data('monitoring_enabled')) {
                    changedNodes.add(node);
                    groupStatusChanged = true;
                }
                if (!monitoringEnabled) {
                    const statusChanged = node.data('status') !== 'up' || Boolean(node.data('acknowledged'));
                    groupStatusChanged ||= statusChanged;
                    if (statusChanged || oldQuality !== 'unknown') changedNodes.add(node);
                    if (!node.data('acknowledged') && ['down', 'partial'].includes(node.data('status'))) {
                        updateSidebarCounter(mapId, false);
                    }
                    if (node.data('status') !== 'up') node.data('status', 'up');
                    if (node.data('acknowledged')) {
                        node.data('acknowledged', false);
                    }
                    writeChangedData(node, {
                        quality_status: 'unknown'
                    });
                    updateQualityMeasurements(node);
                    removePulsingNode(cy, node);
                    return;
                }

                // Quality can change while availability stays "up". Always
                // apply the quality fields from the batch independently of the
                // status transition; otherwise a bad -> good recovery is sent by
                // the backend but silently ignored until the next page refresh.
                if (Object.prototype.hasOwnProperty.call(item, 'quality_status')) {
                    writeChangedData(node, {
                        quality_status: item.quality_status || 'unknown',
                    });
                    updateQualityMeasurements(node, item);
                }
                if (oldQuality !== node.data('quality_status')) changedNodes.add(node);

                const oldAck = node.data('acknowledged') === true;
                const nextAck = item.status === 'up' ? false : item.acknowledged ?? oldAck;
                if (node.data('status') !== item.status || oldAck !== nextAck) {
                    changedNodes.add(node);
                    groupStatusChanged = true;
                    const oldStatus = node.data('status');
                    node.data({ status: item.status, acknowledged: nextAck });
                    removePulsingNode(cy, node);
                    if (['down', 'partial'].includes(item.status)) addPulsingNode(cy, node, item.status);
                    const wasAlarm = !oldAck && ['down', 'partial'].includes(oldStatus);
                    const isAlarm = !nextAck && ['down', 'partial'].includes(item.status);
                    if (wasAlarm !== isAlarm) updateSidebarCounter(mapId, isAlarm);
                }
            });
        });
        // Cytoscape обновляет стили изменённых узлов при записи data внутри batch.
        refreshNodeZoomEmphasis(changedNodes);
        if (groupStatusChanged) refreshAllCollapsedStatuses();
        if (changedNodes.size && getStatusFilter() !== 'all') applyMapVisibility();
    }

    // ─── Точечные события ─────────────────────────────────────────────────────────

    // Создание устройства
    onMapEvent('device_created', (data) => {
        cy.batch(() => {
            _addDeviceToGraph(data.device);
        });
    });

    // Обновление устройства
    onMapEvent('device_updated', (data) => {
        _updateDevice(data.device);
    });

    // Удаление устройства
    onMapEvent('device_deleted', (data) => {
        _removeDeviceFromGraph(data.device_id);
    });

    // Изменение позиции устройства
    onMapEvent('device_position_updated', (data) => {
        updateDevicePositionInGraph(data.device_id, data.x, data.y);
    });

    // Массовое изменение позиций
    onMapEvent('bulk_position_updated', (data) => {
        if (Array.isArray(data.positions)) {
            cy.batch(() => {
                for (const route of data.route_updates || []) {
                    cy.getElementById(`link_${route.id}`).removeStyle('curve-style control-point-distances control-point-weights');
                    updateLinkInGraph(route);
                }
                updateDevicePositionsInGraph(data.positions);
            });
            return;
        }

        // Совместимость с сервером старой версии: у него в событии есть
        // только ID, поэтому перечитываем состояние карты целиком.
        scheduleResync(reloadCurrentMap);
    });

    // Создание связи
    onMapEvent('link_created', (data) => {
        cy.batch(() => {
            addLinkToGraph(data.link);
        });
        if (typeof window.updateEdgeCurves === 'function') window.updateEdgeCurves();
    });

    // Обновление связи
    onMapEvent('link_updated', (data) => {
        updateLinkInGraph(data.link);
        refreshCollapsedLinkStates(cy);
        if (typeof window.updateEdgeCurves === 'function') window.updateEdgeCurves();
    });

    // Удаление связи
    onMapEvent('link_deleted', (data) => {
        _removeLinkFromGraph(`link_${data.link_id}`);
        if (typeof window.updateEdgeCurves === 'function') window.updateEdgeCurves();
    });

    // Создание группы
    onMapEvent('group_created', (data) => {
        cy.batch(() => {
            addGroupToGraph(data.group);
        });
    });

    // Обновление группы
    onMapEvent('group_updated', (data) => {
        updateGroupInGraph(data.group);
    });

    // Удаление группы
    onMapEvent('group_deleted', (data) => {
        removeGroupFromGraph(data.group_id);
    });

    // Создание фигуры
    onMapEvent('shape_created', (data) => {
        cy.batch(() => {
            _addShapeToGraph(data.shape);
        });
    });

    // Обновление фигуры
    onMapEvent('shape_updated', (data) => {
        const shape = data.shape;
        const node = cy.getElementById(`shape_${shape.id}`);
        if (node.length) {
            node.position({ x: shape.x, y: shape.y });
            node.data({
                shape_type: shape.shape_type,
                target_map_id: shape.target_map_id ?? null,
                portal_shape: shape.portal_shape ?? null,
                label: shapeLabel(shape),
                fontSize: shape.font_size || 12,
                width: shape.width,
                height: shape.height,
                color: shape.color,
                opacity: shape.opacity,
                description: shape.description,
            });
            cy.style().update();
        }
    });

    // Удаление фигуры
    onMapEvent('shape_deleted', (data) => {
        _removeShapeFromGraph(data.shape_id);
    });

    // Полная перезагрузка карты (крупные изменения: импорт, массовое редактирование)
    onMapEvent('map_updated', () => scheduleResync(reloadCurrentMap));
}

window.setSkipNextMapUpdate = beginSelfUpdate;
window.clearSkipNextMapUpdate = endSelfUpdate;
window.zoomIn = () => {
    const cy = window.cy;
    if (cy) withTemporaryPanning(cy, () => {
        cy.zoom({ level: cy.zoom() * 1.2, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
    });
};
window.zoomOut = () => {
    const cy = window.cy;
    if (cy) withTemporaryPanning(cy, () => {
        cy.zoom({ level: cy.zoom() * 0.8, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
    });
};
window.resetZoom = () => {
    const cy = window.cy;
    if (cy) withTemporaryPanning(cy, () => fitImageToView());
};
window.fitImageToView = fitImageToView;
window.initMap = initMap;
window.setMode = setMode;
window.saveViewportToServer = saveViewportToServer;
window.reloadMapElements = _reloadMapElements;
window.addLinkToGraph = addLinkToGraph;
window.updateLinkInGraph = updateLinkInGraph;
window.addDeviceToGraph = _addDeviceToGraph;
window.removeDeviceFromGraph = _removeDeviceFromGraph;
window.updateDevice = _updateDevice;
window.addShapeToGraph = _addShapeToGraph;
window.removeShapeFromGraph = _removeShapeFromGraph;
window.updateMapBackground = updateMapBackground;
window.updateAllEdgeLabels = updateAllEdgeLabels;
window.updateEdgeCurves = updateEdgeCurves;
window.addPulsingNode = addPulsingNode;
window.removePulsingNode = removePulsingNode;
// Счётчик проблемных устройств в сайдбаре нужен и modal-бандлу: при открытии
// карточки устройства нода может синхронизироваться из details (см.
// syncNodeFromDetails в modal/device.js), и вместе со статусом надо поправить
// счётчик, иначе он останется с устаревшим значением до перезагрузки страницы.
window.updateSidebarCounter = updateSidebarCounter;
window.withViewportRestore = withViewportRestore;
window.isMapBusy = isMapBusy; // base.js: не перезагружать страницу посреди действия
window.collapseGroup = collapseGroup;
window.expandGroup = expandGroup;
window.restoreCollapseState = restoreCollapseState;

document.addEventListener('DOMContentLoaded', () => { initSnmpSettings(); });
