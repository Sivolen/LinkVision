// undoRedo.js – управление историей позиций всех узлов (устройства, фигуры, группы)
import { http } from '../utils/http.js';
import { t } from '../i18n/i18n.js';
import { showToast } from '../utils/toast.js';
import { beginSelfUpdate, endSelfUpdate } from '../utils/state.js';
import { isShapeId, parseRawId } from './ids.js';
import { flushPendingDragSaves } from './interactions.js';
import { updateAllGroups } from './groupResize.js';
import { updateAllEdgeLabels } from './edgeLabels.js';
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

    function saveState(description = '') {
        if (isUndoRedo) return;

        // Позиции compound-групп производны от детей и при восстановлении не
        // применяются. Не сохраняем их в каждом снимке, чтобы история меньше
        // расходовала память на больших графах.
        const movableNodes = cy.nodes().filter(node => !node.data('isGroup'));
        const positions = {};
        movableNodes.forEach(node => {
            const pos = node.position();
            positions[node.id()] = { x: pos.x, y: pos.y };
        });
        const viewport = { pan: cy.pan(), zoom: cy.zoom() };

        if (currentIndex < history.length - 1) {
            history = history.slice(0, currentIndex + 1);
        }

        const links = {};
        cy.edges().forEach(edge => {
            if (!edge.data('isCollapseProxy')) links[edge.id()] = {
                enabled: edge.data('enabled') !== false,
                manual_route: structuredClone(edge.data('manual_route') || null)
            };
        });
        history.push({ positions, viewport, description, links });
        const nodeCount = movableNodes.length;
        const historyLimit = nodeCount
            ? Math.max(2, Math.min(MAX_HISTORY, Math.floor(MAX_HISTORY_NODE_SNAPSHOTS / nodeCount)))
            : MAX_HISTORY;
        if (history.length > historyLimit) {
            history.splice(0, history.length - historyLimit);
        }
        currentIndex = history.length - 1;

        updateButtons();
    }

    async function restoreState(index) {
        if (isUndoRedo || window.linkGeometryEditing || window.canEditMap !== true) return;
        if (index < 0 || index >= history.length) return;
        const state = history[index];
        if (!state) return;

        isUndoRedo = true;
        updateButtons();
        beginSelfUpdate();
        try {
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
            cy.batch(() => {
                for (const [id, pos] of Object.entries(state.positions)) {
                    const node = cy.getElementById(id);
                    // Позицию групп-родителей (compound) НЕ восстанавливаем вручную:
                    // она производная от позиций детей и пересчитывается Cytoscape
                    // сама. Если задать её явно, вызов node.position() сдвигает всех
                    // детей на дельту (storedPos − текущаяПозицияРодителя). А внутри
                    // cy.batch() позиция родителя ещё НЕ пересчитана после того, как
                    // мы уже расставили детей, поэтому дельта считается от устаревшей
                    // позиции и смещение применяется к детям ПОВТОРНО. Когда узел
                    // группы идёт в истории ПОСЛЕ своих детей (так бывает, если группу
                    // создали вокруг уже существующих устройств), это и даёт «удвоение»
                    // координат при undo/redo — группа улетает всё дальше от места.
                    // Достаточно восстановить позиции листьев (устройств/фигур).
                    if (node.length && !node.data('isGroup')) {
                        node.position(pos);
                    }
                }
            });
            cy.style().update();

            // Критично для compound-узлов (групп): после восстановления позиций
            // детей нужно заставить Cytoscape пересчитать размеры/позицию родителя.
            // Без этого группа визуально остаётся на новом месте.
            updateAllGroups();
            updateAllEdgeLabels();
            updateEdgeCurves();

            syncPositionsToServer(cy);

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
    function syncPositionsToServer(cy) {
        const nodes = cy.nodes().filter(n => !n.data('isGroup'));
        const updates = nodes.map(node => {
            const pos = node.position();
            return { id: node.id(), x: Math.round(pos.x), y: Math.round(pos.y) };
        }).filter(u => u.id && !isNaN(u.x) && !isNaN(u.y));
        if (updates.length === 0) return;

        // Разделяем на устройства и фигуры
        const deviceUpdates = updates.filter(u => !isShapeId(u.id));
        const shapeUpdates = updates.filter(u => isShapeId(u.id));

        beginSelfUpdate();
        const promises = [];

        // Все устройства — одним bulk-запросом
        if (deviceUpdates.length) {
            promises.push(
                http.put('/api/devices/positions', deviceUpdates.map((u) => ({ id: u.id, x: u.x, y: u.y })))
            );
        }

        // Фигуры (нет bulk-эндпоинта) — по одной
        for (const upd of shapeUpdates) {
            const shapeId = parseRawId(upd.id);
            promises.push(
                http.put(`/api/shape/${shapeId}`, { x: upd.x, y: upd.y })
            );
        }

        Promise.allSettled(promises).finally(() => {
            endSelfUpdate();
        });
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

    window.undo = async () => {
        // Если только что был drag (устройства/фигуры/группы) — его сохранение
        // ещё может ждать в 500мс debounce. Если пользователь жмёт "Отменить"
        // раньше, чем оно долетит до saveState(), это отложенное сохранение
        // прилетит ПОЗЖЕ восстановления и перезапишет историю поверх того,
        // что пользователь только что отменил — с эффектом "работает через раз".
        // Поэтому сначала принудительно завершаем все такие сохранения.
        try {
            await flushPendingDragSaves();
        } catch (e) {
            console.error('flushPendingDragSaves error:', e);
        }

        if (currentIndex > 0) await restoreState(currentIndex - 1);
        else if (typeof showToast === 'function') showToast(t('undoRedo.nothingUndo'), '', 'info');
    };

    window.redo = async () => {
        try {
            await flushPendingDragSaves();
        } catch (e) {
            console.error('flushPendingDragSaves error:', e);
        }

        if (currentIndex < history.length - 1) await restoreState(currentIndex + 1);
        else if (typeof showToast === 'function') showToast(t('undoRedo.nothingRedo'), '', 'info');
    };

    // Не сохраняем начальное состояние здесь – оно будет сохранено после загрузки карты
    return { saveState };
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
