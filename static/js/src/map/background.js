// background.js – работа с фоновым изображением
import { getCy } from './core.js';
import { allowViewportZoom, fitMapContent } from './fit.js';
import { registerCleanup } from './moduleRegistry.js';

let bgImageWidth = null;
let bgImageHeight = null;
let backgroundLoaded = false;
let elementsLoaded = false;
let pendingFit = false;
let skipAutoFit = false;
// Пользователь начал взаимодействовать с картой (скролл/зум/перетаскивание) —
// значит начальный авто-фит применять уже нельзя, иначе будет «телепортация».
let userInteracted = false;
let lastGridSize = null;
let lastGridPosition = null;
let lastGridImage = null;
let lastBackgroundTransform = null;

export function markUserInteracted() { userInteracted = true; }
export function resetUserInteracted() { userInteracted = false; }

export function setSkipAutoFit(value) { skipAutoFit = value; window._skipAutoFit = value;}
export function setElementsLoaded(loaded) { elementsLoaded = loaded; checkReadyAndFit(); }
export function setBackgroundLoaded(loaded) { backgroundLoaded = loaded; checkReadyAndFit(); }
export function setPendingFit(value) { pendingFit = value; }

export function getBgDimensions() { return { width: bgImageWidth, height: bgImageHeight }; }
export function getBgImageSize() { return { width: bgImageWidth, height: bgImageHeight }; } // для элементов
export function isElementsLoaded() { return elementsLoaded; }

export function loadBackground(bgUrl) {
    if (!bgUrl) {
        setBackgroundLoaded(true);
        return;
    }
    const img = new Image();
    img.onload = () => {
        bgImageWidth = img.naturalWidth;
        bgImageHeight = img.naturalHeight;
        const bgEl = document.getElementById('cy-background');
        if (bgEl) {
            bgEl.style.backgroundImage = `url(/static/uploads/maps/${bgUrl})`;
            bgEl.style.backgroundSize = `${bgImageWidth}px ${bgImageHeight}px`;
            bgEl.style.width = `${bgImageWidth}px`;
            bgEl.style.height = `${bgImageHeight}px`;
            bgEl.classList.add('has-image');
        }
        setBackgroundLoaded(true);
        resetTransformCache();
        updateBackgroundTransform();
    };
    img.onerror = () => {
        console.error('Failed to load background');
        setBackgroundLoaded(true);
    };
    img.src = `/static/uploads/maps/${bgUrl}`;
}

// Базовый шаг сетки в координатах карты (см. .cy-canvas в style.css)
export const GRID_STEP = 25;

function resetTransformCache() {
    lastGridSize = null;
    lastGridPosition = null;
    lastGridImage = null;
    lastBackgroundTransform = null;
}

export function updateBackgroundTransform() {
    const cy = getCy();
    if (!cy) return;

    const pan = cy.pan();
    const zoom = cy.zoom();

    // Сетка нарисована CSS-фоном на контейнере #cy. Привязываем её к мировым
    // координатам карты: шаг ячейки масштабируется зумом, а начало отсчёта
    // следует за pan. Иначе сетка статична на экране (всегда 25px) и не
    // совпадает с устройствами при панораме/зуме.
    const cyEl = cy.container();
    if (cyEl) {
        const cell = GRID_STEP * zoom;
        // При отдалении ячейки мельчают и плотные точки рябят. Плавно гасим
        // прозрачность точек с уменьшением шага (через color-mix), а при шаге
        // < ~7px прячем сетку совсем. При приближении — точки полные.
        const alpha = Math.max(0, Math.min(1, (cell - 7) / (GRID_STEP - 7)));
        const gridSize = `${cell}px ${cell}px`;
        const gridPosition = `${pan.x}px ${pan.y}px`;
        const gridImage = alpha <= 0
            ? 'none'
            : `radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--cy-grid) ${Math.round(alpha * 100)}%, transparent) 1px, transparent 1px)`;
        if (gridSize !== lastGridSize) {
            cyEl.style.backgroundSize = gridSize;
            lastGridSize = gridSize;
        }
        if (gridPosition !== lastGridPosition) {
            cyEl.style.backgroundPosition = gridPosition;
            lastGridPosition = gridPosition;
        }
        if (gridImage !== lastGridImage) {
            cyEl.style.backgroundImage = gridImage;
            lastGridImage = gridImage;
        }
    }

    // Фото-подложка (если задана) едет тем же трансформом
    const bgEl = document.getElementById('cy-background');
    if (!bgEl) return;
    if (!bgImageWidth || !bgImageHeight) {
        if (lastBackgroundTransform !== 'none') {
            bgEl.style.transform = 'none';
            lastBackgroundTransform = 'none';
        }
        return;
    }
    const transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
    if (transform !== lastBackgroundTransform) {
        bgEl.style.transform = transform;
        bgEl.style.transformOrigin = '0 0';
        lastBackgroundTransform = transform;
    }
}

export function cleanupBackgroundTransform() {
    resetTransformCache();
}

registerCleanup(cleanupBackgroundTransform);

export function enforcePanBounds() {
    const cy = getCy();
    if (!cy || !bgImageWidth || !bgImageHeight) return;
    const zoom = cy.zoom();
    const containerWidth = cy.width();
    const containerHeight = cy.height();
    const scaledImgWidth = bgImageWidth * zoom;
    const scaledImgHeight = bgImageHeight * zoom;
    let minPanX, maxPanX, minPanY, maxPanY;
    if (scaledImgWidth > containerWidth) {
        minPanX = containerWidth - scaledImgWidth;
        maxPanX = 0;
    } else {
        minPanX = (containerWidth - scaledImgWidth) / 2;
        maxPanX = (containerWidth - scaledImgWidth) / 2;
    }
    if (scaledImgHeight > containerHeight) {
        minPanY = containerHeight - scaledImgHeight;
        maxPanY = 0;
    } else {
        minPanY = (containerHeight - scaledImgHeight) / 2;
        maxPanY = (containerHeight - scaledImgHeight) / 2;
    }
    const currentPan = cy.pan();
    const newPanX = Math.min(Math.max(currentPan.x, minPanX), maxPanX);
    const newPanY = Math.min(Math.max(currentPan.y, minPanY), maxPanY);
    if (Math.abs(newPanX - currentPan.x) > 0.5 || Math.abs(newPanY - currentPan.y) > 0.5) {
        cy.pan({ x: newPanX, y: newPanY });
    }
}

export function fitImageToView(elements = null) {
    const cy = getCy();
    if (!cy) return;
    
    // Если есть фоновое изображение - используем его размеры
    if (bgImageWidth && bgImageHeight) {
        const width = cy.width(), height = cy.height();
        const fitZoom = Math.min(width / bgImageWidth, height / bgImageHeight) * 0.95;
        const zoom = Math.max(cy.minZoom(), Math.min(cy.maxZoom(), fitZoom));
        const panX = (width - bgImageWidth * zoom) / 2;
        const panY = (height - bgImageHeight * zoom) / 2;
        cy.viewport({ pan: { x: panX, y: panY }, zoom });
        updateBackgroundTransform();
        enforcePanBounds();
    } else {
        // Если фона нет - просто фитим контент
        fitMapContent(cy, elements, 50);
    }
}

function checkReadyAndFit() {
    // Если пользователь уже начал взаимодействовать с картой до конца загрузки —
    // не трогаем вьюпорт (иначе резкая «телепортация» на подогнанную позицию).
    if (userInteracted) return;
    if (!skipAutoFit && backgroundLoaded && elementsLoaded && !pendingFit) {
        const cyEl = document.getElementById('cy');
        const panX = parseFloat(cyEl.dataset.panX) || 0;
        const panY = parseFloat(cyEl.dataset.panY) || 0;
        const zoom = parseFloat(cyEl.dataset.zoom) || 1;
        if (cyEl.dataset.restoreExactView === 'true' || panX !== 0 || panY !== 0 || zoom !== 1) {
            allowViewportZoom(getCy(), zoom);
            getCy().viewport({ pan: { x: panX, y: panY }, zoom });
        } else {
            fitImageToView();
        }
        updateBackgroundTransform();
        enforcePanBounds();
        // Элементы и фон могут загрузиться в любом порядке. Этот сигнал
        // означает, что начальный viewport уже установлен окончательно —
        // потребители не должны ориентироваться на прежний zoom по умолчанию.
        window.dispatchEvent(new CustomEvent('linkvision:viewport-ready'));
    }
}

export function boundNodePosition(pos) {
    if (!bgImageWidth || !bgImageHeight) return pos;
    const margin = 30;
    return {
        x: Math.min(Math.max(pos.x, margin), bgImageWidth - margin),
        y: Math.min(Math.max(pos.y, margin), bgImageHeight - margin)
    };
}

export function updateMapBackground(background) {
    const bgEl = document.getElementById('cy-background');
    if (!bgEl) return;
    if (background) {
        bgEl.dataset.background = background;
        loadBackground(background);
    } else {
        bgEl.dataset.background = '';
        bgEl.style.backgroundImage = 'none';
        bgEl.classList.remove('has-image');
        bgImageWidth = null;
        bgImageHeight = null;
        setBackgroundLoaded(true);
        const cy = getCy();
        if (cy) {
            fitMapContent(cy, null, 50);
        }
    }
}
window.setSkipAutoFit = setSkipAutoFit;
