// undoRedo.js – управление историей позиций всех узлов (устройства, фигуры, группы)
import { http } from '../utils/http.js';
import { t } from '../i18n/i18n.js';
import { showToast } from '../utils/toast.js';
import { beginSelfUpdate, endSelfUpdate, rememberLocalOperation } from '../utils/state.js';
import { isShapeId, parseRawId } from './ids.js';
import { enqueuePositionWrite, putPosition } from './interactions.js';
import { updateAllGroups, updateGroupsForNodes } from './groupResize.js';
import { updateAllEdgeLabels, updateEdgeLabelsForNodes } from './edgeLabels.js';
import { updateEdgeCurves } from './edgeBundling.js';
import { registerCleanup } from './moduleRegistry.js';
import { refreshCollapsedLinkStates } from './groupCollapse.js';

let history = [];
let currentIndex = -1;
const MAX_HISTORY = 50;
const MAX_HISTORY_NODE_SNAPSHOTS = 250000;
let isUndoRedo = false;

export function initUndoRedo(cy) {
    // initMap может повторно использовать этот модуль для другой карты.
    // История предыдущего графа не должна применяться к новому.
    history = [];
    currentIndex = -1;
    isUndoRedo = false;

    let historyLimit = MAX_HISTORY;

    function record(state) {
        if (isUndoRedo || cy.destroyed()) return;
        if (currentIndex < history.length - 1) history.length = currentIndex + 1;
        history.push(state);
        while (history.length > historyLimit) {
            const first = history.shift();
            if (history[0].movement) {
                for (const { id, after } of history[0].movement) first.positions[id] = after;
                for (const { id, after } of history[0].routes || []) {
                    const link = first.links[`link_${id}`];
                    if (link) link.manual_route = after;
                }
                history[0] = { ...first, description: history[0].description };
            }
        }
        currentIndex = history.length - 1;
        updateButtons();
    }

    function prepareState(description = '', movement, routes) {
        if (movement && currentIndex >= 0) return () => record({ description, movement, routes });
        if (isUndoRedo) return () => {};
        // Позиции compound-групп производны от детей и при восстановлении не
        // применяются. Не сохраняем их в каждом снимке, чтобы история меньше
        // расходовала память на больших графах.
        const movableNodes = cy.nodes().filter(node => !node.data('isGroup'));
        const positions = {};
        movableNodes.forEach(node => {
            const pos = node.position();
            positions[node.id()] = { x: pos.x, y: pos.y,
                ...(!node.data('isShape') && { unplaced: node.data('unplaced') === true }) };
        });
        const viewport = { pan: cy.pan(), zoom: cy.zoom() };

        const links = {};
        cy.edges().forEach(edge => {
            if (!edge.data('isCollapseProxy')) links[edge.id()] = {
                enabled: edge.data('enabled') !== false,
                manual_route: structuredClone(edge.data('manual_route') || null)
            };
        });
        const nodeCount = movableNodes.length;
        historyLimit = nodeCount
            ? Math.max(2, Math.min(MAX_HISTORY, Math.floor(MAX_HISTORY_NODE_SNAPSHOTS / nodeCount)))
            : MAX_HISTORY;
        return () => record({ positions, viewport, description, links });
    }

    function saveState(description) {
        prepareState(description)();
    }

    async function restoreState(index) {
        if (cy.destroyed() || isUndoRedo || window.linkGeometryEditing || window.canEditMap !== true) return;
        if (index < 0 || index >= history.length) return;
        let state = history[index];
        if (!state) return;
        const undoMovement = index < currentIndex && history[currentIndex].movement;
        if (undoMovement || index > currentIndex && state.movement) {
            const movement = undoMovement || state.movement;
            const key = undoMovement ? 'before' : 'after';
            const routes = (undoMovement ? history[currentIndex] : state).routes?.map(route =>
                undoMovement ? { id: route.id, before: route.after, after: route.before } : route);
            state = { positions: Object.fromEntries(movement.map(change => [change.id, change[key]])), routes };
        } else if (state.movement) {
            let checkpoint = index - 1;
            while (history[checkpoint].movement) checkpoint--;
            const base = history[checkpoint];
            const positions = { ...base.positions }, links = structuredClone(base.links);
            for (let i = checkpoint + 1; i <= index; i++) {
                for (const { id, after } of history[i].movement) positions[id] = after;
                for (const { id, after } of history[i].routes || []) {
                    const link = links[`link_${id}`];
                    if (link) link.manual_route = after;
                }
            }
            state = { ...base, positions, links };
        }

        isUndoRedo = true;
        updateButtons();
        beginSelfUpdate();
        try {
            if (state.routes?.length) {
                const positions = Object.entries(state.positions).map(([id, pos]) => {
                    const node = cy.getElementById(id);
                    if (!node.length || node.locked() || node.data('isGroup') || isShapeId(id)) {
                        throw new Error(t('common.accessDenied'));
                    }
                    return { id, ...pos };
                });
                const operationId = window.crypto?.randomUUID?.() || `layout-history-${Date.now()}-${Math.random()}`;
                rememberLocalOperation(operationId);
                await putPosition('/api/devices/positions', { operation: 'layout', operation_id: operationId, positions, routes: state.routes });
                if (cy.destroyed()) return;
                cy.batch(() => {
                    for (const { id, x, y, unplaced } of positions) {
                        const node = cy.getElementById(id);
                        node.position({ x, y });
                        node.data('unplaced', unplaced === true);
                    }
                    for (const { id, after } of state.routes) {
                        const edge = cy.getElementById(`link_${id}`);
                        edge.removeStyle('curve-style control-point-distances control-point-weights');
                        edge.data('manual_route', structuredClone(after));
                    }
                });
                const moved = cy.collection(positions.map(({ id }) => cy.getElementById(id)));
                updateGroupsForNodes(moved);
                updateEdgeLabelsForNodes(moved);
                updateEdgeCurves();
                currentIndex = index;
                return;
            }
            const changes = Object.entries(state.links || {}).filter(([id, value]) => {
                const edge = cy.getElementById(id);
                return edge.length && (edge.data('enabled') !== false) !== value.enabled
                    || edge.length && JSON.stringify(edge.data('manual_route') || null) !== JSON.stringify(value.manual_route);
            });
            if (changes.length) {
                await http.put('/api/links/appearance', changes.map(([id, value]) => ({ id: Number(parseRawId(id)), ...value })));
                if (cy.destroyed()) return;
                changes.forEach(([id, value]) => {
                    const edge = cy.getElementById(id);
                    if (edge.length) { edge.removeStyle('curve-style control-point-distances control-point-weights'); edge.data(structuredClone(value)); }
                });
                refreshCollapsedLinkStates(cy);
            }
            const previous = new Map();
            const updates = Object.entries(state.positions).flatMap(([id, pos]) => {
                const node = cy.getElementById(id);
                if (!node.length || node.data('isGroup') || node.locked()) return [];
                const current = node.position();
                const hasFlag = typeof pos.unplaced === 'boolean';
                if (current.x === pos.x && current.y === pos.y && (!hasFlag || pos.unplaced === (node.data('unplaced') === true))) return [];
                previous.set(id, { ...current, unplaced: node.data('unplaced') === true });
                return [{ id, ...pos }];
            });
            cy.batch(() => {
                for (const { id, x, y, unplaced } of updates) {
                    const node = cy.getElementById(id);
                    node.position({ x, y });
                    if (!node.data('isShape')) node.data('unplaced', unplaced === true);
                }
            });
            if (state.links) {
                cy.style().update();
                updateAllGroups();
                updateAllEdgeLabels();
            } else if (updates.length) {
                const moved = cy.collection(updates.map(({ id }) => cy.getElementById(id)));
                updateGroupsForNodes(moved);
                updateEdgeLabelsForNodes(moved);
            }
            updateEdgeCurves();
            try {
                await syncPositionsToServer(updates);
            } catch (error) {
                if (!cy.destroyed()) {
                    cy.batch(() => {
                        for (const { id, x, y } of updates) {
                            const node = cy.getElementById(id);
                            if (node.length && node.position('x') === x && node.position('y') === y) {
                                const { unplaced, ...coords } = previous.get(id);
                                node.position(coords);
                                if (!node.data('isShape')) node.data('unplaced', unplaced);
                            }
                        }
                    });
                    updateEdgeCurves();
                }
                throw error;
            }
            if (cy.destroyed()) return;

            currentIndex = index;
            updateButtons();
        } catch (err) {
            console.error('Restore error:', err);
            showToast(t('toast.errorTitle'), err.message, 'error');
        } finally {
            isUndoRedo = false;
            endSelfUpdate();
            updateButtons();
        }
    }
    // Синхронизация позиций устройств и фигур с сервером
    async function syncPositionsToServer(updates) {
        if (updates.length === 0) return;

        // Разделяем на устройства и фигуры
        const deviceUpdates = updates.filter(u => !isShapeId(u.id));
        const shapeUpdates = updates.filter(u => isShapeId(u.id));

        const promises = [];

        // Все устройства — одним bulk-запросом
        if (deviceUpdates.length) {
            promises.push(
                putPosition('/api/devices/positions', deviceUpdates)
            );
        }

        // Фигуры (нет bulk-эндпоинта) — по одной
        for (const upd of shapeUpdates) {
            const shapeId = parseRawId(upd.id);
            promises.push(
                putPosition(`/api/shape/${shapeId}`, { x: upd.x, y: upd.y })
            );
        }

        const results = await Promise.allSettled(promises);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
    }
    function updateButtons() {
        const undoBtns = document.querySelectorAll('[data-map-action="undo"]');
        const redoBtns = document.querySelectorAll('[data-map-action="redo"]');
        // И границы истории, И текущее право редактирования карты — если
        // карта заблокирована для нас (canEditMap=false), сохранить откат
        // всё равно не получится (бэкенд отклонит), поэтому кнопка тоже
        // должна выглядеть неактивной, а не просто кликабельной вхолостую.
        const canEdit = window.canEditMap !== false && !isUndoRedo && !window.linkGeometryEditing;
        undoBtns.forEach(button => { button.disabled = (currentIndex <= 0) || !canEdit; });
        redoBtns.forEach(button => { button.disabled = (currentIndex >= history.length - 1) || !canEdit; });
    }
    // Позволяет lock.js пересчитать disabled после изменения прав
    // редактирования (не связанного с историей отмены), не трогая саму
    // историю — см. updateEditToolsDisabledState() в lock.js.
    window.refreshUndoRedoButtons = updateButtons;

    window.undo = () => enqueuePositionWrite(async () => {
        if (cy.destroyed()) return;
        if (currentIndex > 0) await restoreState(currentIndex - 1);
        else if (typeof showToast === 'function') showToast(t('undoRedo.nothingUndo'), '', 'info');
    });

    window.redo = () => enqueuePositionWrite(async () => {
        if (cy.destroyed()) return;
        if (currentIndex < history.length - 1) await restoreState(currentIndex + 1);
        else if (typeof showToast === 'function') showToast(t('undoRedo.nothingRedo'), '', 'info');
    });

    // Не сохраняем начальное состояние здесь – оно будет сохранено после загрузки карты
    return { saveState, prepareState };
}

export function cleanup() {
    history = [];
    currentIndex = -1;
    isUndoRedo = false;
    delete window.undo;
    delete window.redo;
    delete window.saveState;
    delete window.refreshUndoRedoButtons;
}

registerCleanup(cleanup);
