// minimap.js — мини-карта (обзор) с фоном-планом, элементами и рамкой вьюпорта
import { getBgDimensions } from './background.js';
import { registerCleanup } from './moduleRegistry.js';
import { isViewportGesture } from './labelScale.js';
import { isMapCovered, PRESENTATION_RESUMED } from './mapPresentation.js';

let cy = null;
let panel = null, inner = null, bgEl = null, imgEl = null, rectEl = null;
let visible = true;
let refreshTimer = null;
let refreshFrame = 0;
let refreshInnerFrame = 0;
let detachPointerHandlers = null;
let toggleHandler = null;
let resizeObserver = null;
let snapshotRetryCount = 0;
let lastSnapshotAt = 0;
let lastViewportChangeAt = 0;
let pendingSnapshot = null;
let snapshotUrl = null;
const SNAPSHOT_MIN_INTERVAL_MS = 1500;
const VIEWPORT_IDLE_MS = 500;
let world = null;  // {x, y, w, h} — «мир» превью в модельных координатах
let scale = 1;     // px мини-карты на единицу модели
let innerWidth = 0, innerHeight = 0;
const KEY = 'minimapVisible';

// Минимальный «мир», когда фона нет — чтобы одиночный элемент не занимал всё
const MIN_WORLD_W = 1000;
const MIN_WORLD_H = 700;

export function initMinimap(instance) {
    cleanup();
    cy = instance;
    panel = document.getElementById('minimap');
    if (!panel) return;
    inner = panel.querySelector('.minimap-inner');
    bgEl = panel.querySelector('.minimap-bg');
    imgEl = panel.querySelector('.minimap-img');
    rectEl = panel.querySelector('.minimap-viewport');
    if (!inner || !imgEl || !rectEl) return;

    const saved = localStorage.getItem(KEY);
    visible = saved === null ? true : saved === 'true';
    applyVisibility();

    cy.on('viewport', onViewportChange);
    // Снимок зависит от элементов, их данных и положения. Не слушаем событие
    // style: пульсация аварийных узлов меняет стиль каждые 100 мс и постоянно
    // сбрасывала debounce, из-за чего первый снимок откладывался до 30 секунд.
    cy.on('add remove position data move free dragfree layoutstop ' + PRESENTATION_RESUMED, scheduleRefresh);
    window.addEventListener('elements:loaded', scheduleRefresh);

    // Размеры панели зависят от viewport. Пересчитываем масштаб и снимок при
    // изменении размера окна, в том числе при смене ориентации/полноэкранном режиме.
    if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(scheduleRefresh);
        resizeObserver.observe(panel);
    }

    // Навигация: клик/перетаскивание по мини-карте центрирует карту
    let dragging = false;
    let isDrag = false; // отличаем клик от перетаскивания
    let dragStartPos = { x: 0, y: 0 };
    const DRAG_THRESHOLD = 5; // px — порог для отличия клика от drag

    const navTo = (clientX, clientY, animate = false) => {
        if (!world) return;
        const r = inner.getBoundingClientRect();
        const mx = world.x + (clientX - r.left) / scale;
        const my = world.y + (clientY - r.top) / scale;
        const z = cy.zoom();
        const targetPan = { x: cy.width() / 2 - mx * z, y: cy.height() / 2 - my * z };

        if (animate) {
            // Анимированный переход для одиночного клика
            cy.animate(
                { pan: targetPan },
                { duration: 150, easing: 'ease-out' }
            );
        } else {
            // Мгновенный переход для drag
            cy.pan(targetPan);
        }
    };

    const onPointerDown = (e) => {
        dragging = true;
        isDrag = false;
        dragStartPos = { x: e.clientX, y: e.clientY };
        inner.setPointerCapture(e.pointerId);
        navTo(e.clientX, e.clientY, false); // Мгновенно при нажатии
        e.preventDefault();
    };

    const onPointerMove = (e) => {
        if (!dragging) return;

        // Проверяем, превышено ли расстояние для drag
        const dx = e.clientX - dragStartPos.x;
        const dy = e.clientY - dragStartPos.y;
        if (!isDrag && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
            isDrag = true;
        }

        if (dragging) {
            navTo(e.clientX, e.clientY, false); // Всегда мгновенно при drag
        }
    };

    const onPointerUp = (e) => {
        if (!dragging) return;
        dragging = false;

        // Если не было drag — это клик, анимируем
        if (!isDrag) {
            navTo(e.clientX, e.clientY, true); // Анимированный переход
        }
        isDrag = false;
    };

    inner.addEventListener('pointerdown', onPointerDown);
    inner.addEventListener('pointermove', onPointerMove);
    inner.addEventListener('pointerup', onPointerUp);
    inner.addEventListener('pointercancel', onPointerUp);
    detachPointerHandlers = () => {
        inner.removeEventListener('pointerdown', onPointerDown);
        inner.removeEventListener('pointermove', onPointerMove);
        inner.removeEventListener('pointerup', onPointerUp);
        inner.removeEventListener('pointercancel', onPointerUp);
    };

    toggleHandler = () => {
        visible = !visible;
        localStorage.setItem(KEY, visible);
        applyVisibility();
        if (visible) scheduleRefresh();
    };
    window.toggleMinimap = toggleHandler;

    scheduleRefresh();
}

function applyVisibility() {
    if (panel) panel.style.display = visible ? 'flex' : 'none';
    const btn = document.getElementById('minimapToggle');
    if (btn) btn.classList.toggle('active', visible);
}

function snapshotWait() {
    const now = Date.now();
    return Math.max(
        lastSnapshotAt + SNAPSHOT_MIN_INTERVAL_MS - now,
        lastViewportChangeAt + VIEWPORT_IDLE_MS - now
    );
}

function scheduleRefresh() {
    if (!visible || isMapCovered(cy) || refreshTimer || refreshFrame || refreshInnerFrame) return;
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        // Даём Cytoscape закончить текущий кадр после загрузки/изменения графа.
        // Иначе первый cy.png() может снять ещё не готовый canvas. Идентификаторы
        // кадров храним, чтобы callback старой карты не снимал canvas уже после
        // переключения на другую карту.
        const scheduledCy = cy;
        refreshFrame = requestAnimationFrame(() => {
            refreshFrame = 0;
            refreshInnerFrame = requestAnimationFrame(() => {
                refreshInnerFrame = 0;
                if (cy === scheduledCy) refresh();
            });
        });
    }, Math.max(250, snapshotWait()));
}

function retrySnapshot() {
    if (!visible || !cy || snapshotRetryCount >= 4) return;
    if (refreshTimer || refreshFrame || refreshInnerFrame) return;
    snapshotRetryCount += 1;
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        refresh();
    }, 250 * snapshotRetryCount);
}

// URL фонового плана из #cy-background (если есть)
function getBgUrl() {
    const el = document.getElementById('cy-background');
    if (!el) return null;
    const bi = getComputedStyle(el).backgroundImage;
    if (!bi || bi === 'none') return null;
    const m = bi.match(/url\(["']?(.*?)["']?\)/);
    return m ? m[1] : null;
}

// «Мир» превью: приоритет — размеры фона-плана; иначе габариты элементов,
// но не меньше минимального мира (чтобы один элемент не занимал всё)
function computeWorld(bounds) {
    const { width: bgW, height: bgH } = getBgDimensions();
    if (bgW && bgH) return { x: 0, y: 0, w: bgW, h: bgH };
    if (!bounds) return null;
    const bb = bounds;
    const w = Math.max(bb.w, MIN_WORLD_W);
    const h = Math.max(bb.h, MIN_WORLD_H);
    const cx = (bb.x1 + bb.x2) / 2, cyc = (bb.y1 + bb.y2) / 2;
    return { x: cx - w / 2, y: cyc - h / 2, w, h };
}

function releaseSnapshotUrl() {
    if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
    snapshotUrl = null;
}

async function refresh() {
    if (!cy || !visible || !panel || isMapCovered(cy)) return;
    // Полный снимок cy.png() дорог на больших картах. При перетаскивании
    // Cytoscape шлёт частые события position; откладываем снимок до отпускания
    // узла, иначе мини-карта будет многократно растрировать весь граф во время
    // движения группы.
    if (pendingSnapshot || snapshotWait() > 0
        || isViewportGesture(cy) || cy.nodes(':grabbed').length) {
        scheduleRefresh();
        return;
    }
    const elements = cy.elements();
    const bounds = elements.length ? elements.boundingBox() : null;
    world = computeWorld(bounds);
    const bgUrl = getBgUrl();
    if (!world) { // ни фона, ни элементов
        inner.style.width = inner.style.height = '0px';
        return;
    }

    const pw = panel.clientWidth, ph = panel.clientHeight;
    scale = Math.min(pw / world.w, ph / world.h);
    const iw = Math.max(1, Math.round(world.w * scale));
    const ih = Math.max(1, Math.round(world.h * scale));
    inner.style.width = iw + 'px';
    inner.style.height = ih + 'px';
    // Размеры меняются при обновлении снимка или панели. При навигации
    // используем кэш, чтобы не читать layout после записи стилей рамки.
    innerWidth = inner.clientWidth;
    innerHeight = inner.clientHeight;

    // Слой фона-плана
    if (bgEl) {
        if (bgUrl) { bgEl.src = bgUrl; bgEl.style.display = 'block'; }
        else { bgEl.removeAttribute('src'); bgEl.style.display = 'none'; }
    }

    rectEl.style.display = 'block';
    updateViewportRect();

    // Cytoscape всё ещё рисует граф синхронно, но кодирование PNG можно
    // вынести из текущего кадра через canvas.toBlob().
    if (bounds) {
        const { x, y } = world;
        const snapshotScale = scale;
        const snapshot = {};
        pendingSnapshot = snapshot;
        try {
            const blob = await cy.png({
                output: 'blob-promise', full: true, bg: 'transparent',
                maxWidth: iw * 2, maxHeight: ih * 2
            });
            if (pendingSnapshot !== snapshot || !visible) return;
            const url = URL.createObjectURL(blob);
            releaseSnapshotUrl();
            snapshotUrl = url;
            imgEl.src = url;
            imgEl.style.display = 'block';
            imgEl.style.left = ((bounds.x1 - x) * snapshotScale) + 'px';
            imgEl.style.top = ((bounds.y1 - y) * snapshotScale) + 'px';
            imgEl.style.width = (bounds.w * snapshotScale) + 'px';
            imgEl.style.height = (bounds.h * snapshotScale) + 'px';
            snapshotRetryCount = 0;
            lastSnapshotAt = Date.now();
        } catch (error) {
            if (pendingSnapshot !== snapshot || !visible) return;
            // На первом кадре рендерер/иконки ещё могут быть не готовы.
            // Повторяем автоматически, вместо ожидания ручного toggle.
            console.warn('Minimap snapshot failed; retrying.', error);
            retrySnapshot();
        } finally {
            if (pendingSnapshot === snapshot) pendingSnapshot = null;
        }
    } else {
        releaseSnapshotUrl();
        imgEl.removeAttribute('src');
        imgEl.style.display = 'none';
    }
}

function onViewportChange() {
    lastViewportChangeAt = Date.now();
    updateViewportRect();
}

function updateViewportRect() {
    if (!cy || !visible || !world || !rectEl) return;
    const ext = cy.extent();
    const rawL = (ext.x1 - world.x) * scale;
    const rawT = (ext.y1 - world.y) * scale;
    const rawR = (ext.x2 - world.x) * scale;
    const rawB = (ext.y2 - world.y) * scale;
    // Обрезаем каждую границу независимо — рамка корректно сжимается с любой стороны
    const l = Math.max(0, Math.min(rawL, innerWidth));
    const t = Math.max(0, Math.min(rawT, innerHeight));
    const r = Math.max(0, Math.min(rawR, innerWidth));
    const b = Math.max(0, Math.min(rawB, innerHeight));
    rectEl.style.left = l + 'px';
    rectEl.style.top = t + 'px';
    rectEl.style.width = Math.max(0, r - l) + 'px';
    rectEl.style.height = Math.max(0, b - t) + 'px';
}

export function cleanup() {
    if (cy) {
        cy.off('viewport', onViewportChange);
        cy.off('add remove position data move free dragfree layoutstop ' + PRESENTATION_RESUMED, scheduleRefresh);
    }
    window.removeEventListener('elements:loaded', scheduleRefresh);
    if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
    }
    if (detachPointerHandlers) {
        detachPointerHandlers();
        detachPointerHandlers = null;
    }
    if (window.toggleMinimap === toggleHandler) delete window.toggleMinimap;
    toggleHandler = null;
    if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
    }
    if (refreshFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(refreshFrame);
    if (refreshInnerFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(refreshInnerFrame);
    refreshFrame = 0;
    refreshInnerFrame = 0;
    snapshotRetryCount = 0;
    lastSnapshotAt = 0;
    lastViewportChangeAt = 0;
    pendingSnapshot = null;
    releaseSnapshotUrl();
    cy = null;
    panel = inner = bgEl = imgEl = rectEl = null;
    world = null;
}

registerCleanup(cleanup);
