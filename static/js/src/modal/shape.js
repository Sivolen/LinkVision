/**
 * Shape Management Module
 * Управление фигурами на карте
 */

import { showToast } from '../utils/toast.js';
import { t } from '../i18n/i18n.js';
import { reloadMapWithViewportRestore } from './mapIntegration.js';
import { http } from '../utils/http.js';
import { beginSelfUpdate, endSelfUpdate } from '../utils/state.js';
import { parseRawId } from '../map/ids.js';
import { initColorPicker as initSharedColorPicker } from './colorPicker.js';

// Переменные модуля
let shapeModal = null;
let currentShapeId = null;
let shapeEditX = null;
let shapeEditY = null;
let setShapeColor = null;

const PORTAL_SIZES = {
    rectangle: { width: 145, height: 48 },
    square: { width: 90, height: 90 },
    circle: { width: 96, height: 96 },
    ellipse: { width: 96, height: 96 },
    triangle: { width: 100, height: 90 },
    diamond: { width: 100, height: 100 },
};

/**
 * Открыть модальное окна фигуры
 */
export function openShapeModal(shapeNode = null) {
    if (!shapeModal) {
        const el = document.getElementById('shapeModal');
        if (el) shapeModal = new bootstrap.Modal(el);
        else return;
    }

    const idField = document.getElementById('shape_id');
    const typeSelect = document.getElementById('shape_type');
    const targetSelect = document.getElementById('shape_target_map_id');
    const targetField = document.getElementById('shapeTargetMapField');
    const appearanceField = document.getElementById('shapePortalAppearanceField');
    const appearanceSelect = document.getElementById('shape_portal_shape');
    const storedAppearance = shapeNode?.data('portal_shape') || 'rectangle';
    const currentAppearance = storedAppearance === 'ellipse' ? 'circle' : storedAppearance;
    appearanceSelect.value = currentAppearance;
    const widthInput = document.getElementById('shape_width');
    const heightInput = document.getElementById('shape_height');
    const colorInput = document.getElementById('shape_color');
    const opacityInput = document.getElementById('shape_opacity');
    const descriptionInput = document.getElementById('shape_description');
    const deleteBtn = document.getElementById('deleteShapeBtn');
    const fontSizeInput = document.getElementById('shape_font_size');

    if (shapeNode) {
        currentShapeId = parseRawId(shapeNode.id());
        idField.value = currentShapeId; // Устанавливаем ID в скрытое поле!

        // Сохраняем текущую позицию фигуры из графа
        updateShapePositionFromNode(shapeNode);

        typeSelect.value = shapeNode.data('shape_type');
        targetSelect.value = shapeNode.data('target_map_id') ?? '';
        widthInput.value = shapeNode.data('width');
        heightInput.value = shapeNode.data('height');
        colorInput.value = shapeNode.data('color') || '#3498db';
        opacityInput.value = shapeNode.data('opacity');
        descriptionInput.value = shapeNode.data('description') || '';
        if (deleteBtn) {
            deleteBtn.style.display = 'inline-block';
            deleteBtn.onclick = () => deleteShape(currentShapeId, typeSelect.value === 'map_link');
        }
        fontSizeInput.value = shapeNode.data('fontSize') || 12;

        // Обновляем превью цвета
        setShapeColor?.(colorInput.value);

        // Добавляем слушатель для обновления позиции при перетаскивании
        if (window.cy) {
            const shapeNodeEl = window.cy.getElementById(`shape_${currentShapeId}`);
            if (shapeNodeEl.length) {
                shapeNodeEl.on('dragfree', function() {
                    updateShapePositionFromNode(shapeNodeEl);
                });
            }
        }
    } else {
        currentShapeId = null;
        idField.value = '';
        shapeEditX = null;
        shapeEditY = null;
        typeSelect.value = 'square';
        targetSelect.value = '';
        widthInput.value = 80;
        heightInput.value = 80;
        colorInput.value = '#3498db';
        opacityInput.value = 1;
        descriptionInput.value = '';
        if (deleteBtn) deleteBtn.style.display = 'none';
        fontSizeInput.value = 12;

        // Сброс превью цвета для новой фигуры
        setShapeColor?.(colorInput.value);
    }

    const opacitySpan = document.getElementById('opacity_value');
    if (opacitySpan) {
        const percent = Math.round(opacityInput.value * 100);
        opacitySpan.textContent = `${percent}%`;
    }

    // Права проверяем при КАЖДОМ открытии и выставляем обе ветки явно —
    // кнопки теперь всегда в DOM (шаблон рендерит их для любого, у кого
    // вообще есть редакторская связь с картой), поэтому только отключаем
    // их при отсутствии прав редактирования именно сейчас (карта
    // заблокирована), а не прячем.
    const canEdit = window.canEditMap === true;
    const title = document.getElementById('shapeModalTitle');
    const descriptionLabel = document.getElementById('shapeDescriptionLabel');
    const shapeSections = document.querySelectorAll('#shapeModal [data-shape-only]');
    document.getElementById('shapeTypeField').hidden = shapeNode?.data('shape_type') === 'map_link';
    const updateForm = () => {
        const isMapLink = typeSelect.value === 'map_link';
        title.textContent = isMapLink
            ? (shapeNode ? title.dataset.editLinkTitle : title.dataset.createLinkTitle)
            : title.dataset.shapeTitle;
        descriptionLabel.textContent = isMapLink ? descriptionLabel.dataset.linkLabel : descriptionLabel.dataset.shapeLabel;
        shapeSections.forEach(section => { section.hidden = isMapLink; });
        targetField.hidden = !isMapLink;
        appearanceField.hidden = !isMapLink;
        appearanceSelect.disabled = !canEdit || !isMapLink;
        targetSelect.disabled = !canEdit || !isMapLink;
        targetSelect.required = isMapLink;
        descriptionInput.required = isMapLink;
    };
    const applyShapeSize = () => {
        const appearance = typeSelect.value === 'map_link' ? appearanceSelect.value : typeSelect.value;
        const size = PORTAL_SIZES[appearance] || PORTAL_SIZES.rectangle;
        widthInput.value = size.width;
        heightInput.value = size.height;
    };
    appearanceSelect.onchange = applyShapeSize;
    typeSelect.onchange = () => {
        applyShapeSize();
        updateForm();
    };
    updateForm();
    [typeSelect, widthInput, heightInput, colorInput, opacityInput, descriptionInput, fontSizeInput].forEach((el) => {
        if (el) el.disabled = !canEdit;
    });
    document.querySelectorAll('#shapeModal .color-btn, #shapeModal .color-swatch').forEach(el => {
        el.disabled = !canEdit;
    });
    const saveBtn = document.querySelector('#shapeModal .btn-primary');
    if (saveBtn) {
        saveBtn.disabled = !canEdit;
        saveBtn.title = canEdit ? '' : t('common.accessDenied');
    }
    if (deleteBtn) {
        deleteBtn.disabled = !canEdit;
        deleteBtn.title = canEdit ? '' : t('common.accessDenied');
    }

    shapeModal.show();
}

/**
 * Обновить координаты фигуры из узла графа
 */
function updateShapePositionFromNode(shapeNode) {
    const pos = shapeNode.position();
    shapeEditX = pos.x;
    shapeEditY = pos.y;
}

/**
 * Сохранить фигуру
 */
export async function saveShape() {
    Logger.info('saveShape called');

    const id = document.getElementById('shape_id').value;
    if (window.canEditMap !== true) return;
    const shapeType = document.getElementById('shape_type').value;
    const destination = Number(document.getElementById('shape_target_map_id').value);
    const width = parseFloat(document.getElementById('shape_width').value);
    const height = parseFloat(document.getElementById('shape_height').value);
    const color = document.getElementById('shape_color').value;
    const opacity = parseFloat(document.getElementById('shape_opacity').value);
    const description = document.getElementById('shape_description').value.trim();
    const fontSize = parseInt(document.getElementById('shape_font_size').value, 10) || 12;

    Logger.info('Form data:', { id, shapeType, width, height, color, opacity, description, fontSize });

    if (!shapeType || !width || !height) {
        showToast(t('toast.errorTitle'), t('modal.shape.required'), 'error');
        return;
    }

    const isMapLink = shapeType === 'map_link';
    if (isMapLink && (!destination || !description)) {
        showToast(t('toast.errorTitle'), t('mapPortal.required'), 'error');
        return;
    }
    const cy = window.cy;
    const newPosition = isMapLink && cy
        ? { x: (cy.width() / 2 - cy.pan().x) / cy.zoom(), y: (cy.height() / 2 - cy.pan().y) / cy.zoom() }
        : { x: 100, y: 100 };
    const appearanceSelect = document.getElementById('shape_portal_shape');
    const appearance = appearanceSelect.value;
    const data = {
        portal_shape: isMapLink ? appearance : null,
        target_map_id: isMapLink ? destination : null,
        map_id: window.currentMapId,
        shape_type: shapeType,
        x: id && shapeEditX !== null ? shapeEditX : newPosition.x,
        y: id && shapeEditY !== null ? shapeEditY : newPosition.y,
        width,
        height,
        color: color,
        opacity: opacity,
        description: description,
        font_size: fontSize
    };

    Logger.info('Sending data:', data);

    const url = id ? `/api/shape/${id}` : '/api/shape';
    const method = id ? 'PUT' : 'POST';

    Logger.info('Request:', { method, url });

    const saveBtn = document.getElementById('saveShapeBtn');
    const btnText = saveBtn?.querySelector('.btn-text');
    const btnLoader = saveBtn?.querySelector('.btn-loader');
    if (btnText) btnText.classList.add('d-none');
    if (btnLoader) btnLoader.classList.remove('d-none');
    if (saveBtn) saveBtn.disabled = true;

    beginSelfUpdate();

    try {
        const result = await (method === 'POST' ? http.post : http.put)(url, data);
        Logger.info('Shape saved successfully');
        Logger.info('Shape ID:', id);

        if (!id) {
            // Для новой фигуры добавляем её в граф сразу
            const newShape = {
                id: result.id,
                shape_type: data.shape_type,
                target_map_id: data.target_map_id,
                portal_shape: data.portal_shape,
                x: data.x,
                y: data.y,
                width: data.width,
                height: data.height,
                color: data.color,
                opacity: data.opacity,
                description: data.description,
                font_size: data.font_size
            };
            if (typeof window.addShapeToGraph === 'function') {
                await window.addShapeToGraph(newShape);
            }
            Logger.info('Showing toast: Фигура создана');
            showToast(t('toast.successTitle'), t(isMapLink ? 'mapPortal.created' : 'modal.shape.created'), 'success');
        } else {
            // Для обновления - удаляем старую фигуру и добавляем новую
            Logger.info('Showing toast: Фигура обновлена');
            if (typeof window.removeShapeFromGraph === 'function') {
                window.removeShapeFromGraph(id);
            }

            const updatedShape = {
                id: result.id,
                shape_type: data.shape_type,
                target_map_id: data.target_map_id,
                portal_shape: data.portal_shape,
                x: data.x,
                y: data.y,
                width: data.width,
                height: data.height,
                color: data.color,
                opacity: data.opacity,
                description: data.description,
                font_size: data.font_size
            };
            if (typeof window.addShapeToGraph === 'function') {
                await window.addShapeToGraph(updatedShape);
            }
            showToast(t('toast.successTitle'), t(isMapLink ? 'mapPortal.updated' : 'modal.shape.updated'), 'success');
        }

        shapeModal.hide();
    } catch (err) {
        Logger.error('Ошибка сохранения фигуры:', err);
        showToast(t('toast.errorTitle'), err.message || t(isMapLink ? 'mapPortal.saveFail' : 'modal.shape.saveFail'), 'error');
    } finally {
        if (btnText) btnText.classList.remove('d-none');
        if (btnLoader) btnLoader.classList.add('d-none');
        if (saveBtn) saveBtn.disabled = false;
        endSelfUpdate();
    }
}

/**
 * Удалить фигуру
 */
export async function deleteShape(shapeId, isMapLink = false) {
    window.confirmAction(t(isMapLink ? 'mapPortal.delete' : 'modal.shape.deleteTitle'), t('common.areYouSure'), async () => {
        beginSelfUpdate();

        try {
            await http.del(`/api/shape/${shapeId}`);

            // Удаляем фигуру из графа сразу
            if (typeof window.removeShapeFromGraph === 'function') {
                window.removeShapeFromGraph(shapeId);
            }

            showToast(t('toast.successTitle'), t(isMapLink ? 'mapPortal.deleted' : 'modal.shape.deleted'), 'success');

            shapeModal?.hide();

            await reloadMapWithViewportRestore();
        } catch (err) {
            Logger.error('Ошибка удаления фигуры:', err);
            showToast(t('toast.errorTitle'), err.message || t(isMapLink ? 'mapPortal.deleteFail' : 'modal.shape.deleteFail'), 'error');
        } finally {
            endSelfUpdate();
        }
    });
}

/**
 * Инициализация модального окна фигур
 */
export function initShapeModal() {
    // Обновление значения прозрачности
    const opacityInput = document.getElementById('shape_opacity');
    const opacitySpan = document.getElementById('opacity_value');
    
    if (opacityInput && opacitySpan) {
        // Установить начальное значение
        const initialPercent = Math.round(parseFloat(opacityInput.value) * 100);
        opacitySpan.textContent = `${initialPercent}%`;

        opacityInput.addEventListener('input', function() {
            const percent = Math.round(parseFloat(this.value) * 100);
            opacitySpan.textContent = `${percent}%`;
        });
    }

    // Инициализация цветоселектора
    initShapeColorPicker();

    Logger.info('Shape modal инициализирован');
}

/**
 * Инициализация цветоселектора для фигур
 */
function initShapeColorPicker() {
    setShapeColor = initSharedColorPicker({
        buttonId: 'shapeColorPickerBtn',
        panelId: 'shapeColorPanel',
        inputId: 'shape_color',
        previewId: 'shapeColorPreview',
        codeId: 'shapeColorCode',
    });
    if (!setShapeColor) {
        Logger.error('Shape color picker: элементы не найдены');
        return;
    }
    window.setShapeColor = setShapeColor;
    setShapeColor(document.getElementById('shape_color')?.value || '#3498db');
}

// Экспорт для глобального доступа
window.openShapeModal = openShapeModal;
window.saveShape = saveShape;
window.deleteShape = deleteShape;
