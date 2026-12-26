import { initLinkSnmp } from './snmpLink.js';
/**
 * Link Management Module
 * Управление связями между устройствами
 */

import { showToast } from '../utils/toast.js';
import { t } from '../i18n/i18n.js';
import { http } from '../utils/http.js';
import { beginSelfUpdate, endSelfUpdate } from '../utils/state.js';
import { linkDisplayName } from '../map/linkLabelText.js';
import { parseRawId } from '../map/ids.js';
import { initColorPicker as initSharedColorPicker } from './colorPicker.js';

// Переменные модуля
let linkModal = null;
let setLinkColor = null;

const displayNameFields = ['display_name', 'source_display_name', 'target_display_name'];

function readDisplayNames() {
    return Object.fromEntries(displayNameFields.map(field =>
        [field, document.getElementById(`link_${field}`).value.trim() || null]));
}

function fillDisplayNames(edge = {}) {
    for (const field of displayNameFields) document.getElementById(`link_${field}`).value = edge[field] ?? '';
    document.getElementById('link_legacy_name_field').hidden = !edge.display_name;
}

/**
 * Обновить предпросмотр связи
 */
function updateLinkPreview() {
    const src = document.getElementById('link_src_iface')?.value || 'eth0';
    const tgt = document.getElementById('link_tgt_iface')?.value || 'eth0';
    const preview = document.getElementById('link_preview');
    const names = readDisplayNames();
    if (preview) preview.textContent = linkDisplayName(src, tgt, names.source_display_name, names.target_display_name, names.display_name);
    for(const [side,field] of [['source','link_src_device_name'],['target','link_tgt_device_name']]){
        const caption=document.getElementById(field);
        const id=document.getElementById('link_'+side)?.value;
        if(caption)caption.textContent=window.cy?.getElementById?.(String(id))?.data?.('name') || id || '';
    }
}

/**
 * Открыть модальное окно для новой связи
 */
export function openLinkModal(sourceId, targetId) {
    if (window.canEditMap !== true || window.dragLocked === true) return;
    if (!linkModal) {
        const el = document.getElementById('linkModal');
        if (el) linkModal = new bootstrap.Modal(el);
        else return;
    }
    
    document.getElementById('linkModal').dataset.viewOnly = 'false';
    document.getElementById('link_id').value = '';
    document.getElementById('link_enabled').checked = true;
    document.getElementById('linkEnabledLabel').textContent = t('linkEditing.enabled');
    document.getElementById('link_source').value = sourceId;
    document.getElementById('link_target').value = targetId;
    document.getElementById('link_src_iface').value = 'eth0';
    document.getElementById('link_tgt_iface').value = 'eth0';
    fillDisplayNames();
    document.getElementById('link_type').value = '';
    setLinkColor?.('#6c757d');
    document.getElementById('link_line_width').value = 2;
    document.getElementById('link_line_style').value = 'solid';
    document.getElementById('linkModalTitle').textContent = t('modal.link.newTitle');
    document.getElementById('linkDeleteBtn').style.display = 'none';
    document.getElementById('link_font_size').value = 8;
    updateLinkPreview();

    applyLinkModalEditPermission();
    linkModal.show();
}

/**
 * Открыть модальное окно для редактирования связи
 */
export function openLinkModalForEdit(edge, viewOnly = false) {
    if ((!viewOnly && (window.canEditMap !== true || window.dragLocked === true)) || edge.data('isCollapseProxy')) return;
    document.getElementById('linkModal').dataset.viewOnly = String(viewOnly);
    if (!linkModal) {
        const el = document.getElementById('linkModal');
        if (el) linkModal = new bootstrap.Modal(el);
        else return;
    }
    
    const data = edge.data();
    document.getElementById('link_id').value = data.id;
    document.getElementById('link_source').value = data.source;
    document.getElementById('link_target').value = data.target;
    
    let srcIface = data.srcIface;
    let tgtIface = data.tgtIface;
    if (!srcIface || !tgtIface) {
        const parts = (data.label || 'eth0↔eth0').split('↔');
        srcIface = parts[0].trim();
        tgtIface = parts[1]?.trim() || '';
    }
    
    document.getElementById('link_src_iface').value = srcIface;
    document.getElementById('link_tgt_iface').value = tgtIface;
    fillDisplayNames(data);
    document.getElementById('link_type').value = data.link_type || '';
    setLinkColor?.(data.color || '#6c757d');
    document.getElementById('link_line_width').value = data.width || 2;
    document.getElementById('link_line_style').value = data.style || 'solid';
    document.getElementById('linkModalTitle').textContent = viewOnly ? (document.documentElement.lang.startsWith('en') ? 'Link statistics' : 'Статистика связи') : t('modal.link.editTitle');
    const deleteButton = document.getElementById('linkDeleteBtn');
    if (deleteButton) {
        deleteButton.style.display = 'inline-block';
        deleteButton.onclick = () => deleteLink(data.id);
    }
    document.getElementById('link_font_size').value = data.font_size || 8;
    document.getElementById('link_enabled').checked = data.enabled !== false;
    document.getElementById('linkEnabledLabel').textContent = t('linkEditing.enabled');
    updateLinkPreview();
    applyLinkModalEditPermission();
    linkModal.show();
}

/**
 * Привести поля/кнопки модалки связи в соответствие с текущим правом
 * редактирования карты. Вызывается при КАЖДОМ открытии модалки и всегда
 * выставляет обе ветки (можно/нельзя) явно — иначе disabled, оставленный от
 * прошлого открытия в заблокированном состоянии карты, не снимается сам
 * после разблокировки, пока страница не будет перезагружена. Кнопки теперь
 * только отключаются (disabled), а не скрываются — видимость Delete
 * по-прежнему зависит от того, новая это связь или существующая (см. выше).
 */
function applyLinkModalEditPermission() {
    const canEdit = window.canEditMap === true && window.dragLocked !== true && document.getElementById('linkModal')?.dataset.viewOnly !== 'true';
    document.querySelectorAll('#linkGeneralPanel input, #linkGeneralPanel select, #linkGeneralPanel .color-btn, #linkGeneralPanel .color-swatch').forEach(el => {
        el.disabled = !canEdit;
    });
    const saveBtn = document.getElementById('saveLinkBtn');
    if (saveBtn) {
        saveBtn.disabled = !canEdit;
        saveBtn.title = canEdit ? '' : t('common.accessDenied');
    }
    const deleteBtn = document.querySelector('#linkModal .btn-danger');
    if (deleteBtn) {
        deleteBtn.disabled = !canEdit;
        deleteBtn.title = canEdit ? '' : t('common.accessDenied');
    }
}

/**
 * Подтвердить создание/обновление связи
 */
export function confirmCreateLink() {
    if (window.canEditMap !== true || window.dragLocked === true) return;
    const linkId = document.getElementById('link_id').value;
    const src = document.getElementById('link_source')?.value;
    const tgt = document.getElementById('link_target')?.value;
    const fields = {
        source_interface: document.getElementById('link_src_iface')?.value || 'eth0',
        target_interface: document.getElementById('link_tgt_iface')?.value || 'eth0',
        ...readDisplayNames(),
        link_type: document.getElementById('link_type')?.value || null,
        line_color: document.getElementById('link_line_color')?.value,
        line_width: parseInt(document.getElementById('link_line_width')?.value) || 2,
        line_style: document.getElementById('link_line_style')?.value,
        font_size: parseInt(document.getElementById('link_font_size').value, 10) || 8,
        enabled: document.getElementById('link_enabled').checked,
    };

    if (!src || !tgt) {
        showToast(t('toast.errorTitle'), t('modal.link.noDevices'), 'error');
        return;
    }

    const sourceId = typeof src === 'number' ? src : parseInt(src);
    const targetId = typeof tgt === 'number' ? tgt : parseInt(tgt);

    if (isNaN(sourceId) || isNaN(targetId)) {
        showToast(t('toast.errorTitle'), t('modal.link.invalidIds'), 'error');
        return;
    }

    return saveLink(linkId, fields, sourceId, targetId);
}

async function saveLink(linkId, fields, sourceId, targetId) {
    const mapId = window.currentMapId;
    window.setLinkSaving(true);
    linkModal?.hide();
    beginSelfUpdate();
    try {
        if (linkId) {
            const { link } = await http.put('/api/link/' + parseRawId(linkId), fields);
            if (window.currentMapId !== mapId) return;
            const edge = window.updateLinkInGraph(link);
            if (edge) {
                edge.removeStyle('line-color width line-style');
                window.saveState?.(t('linkEditing.changed'));
                window.cy.style().update();
            }
            showToast(t('toast.successTitle'), t('modal.link.updated'), 'success');
        } else {
            const { source_interface, target_interface, ...style } = fields;
            const { link } = await http.post('/api/link', {
                map_id: mapId,
                source_id: sourceId,
                target_id: targetId,
                src_iface: source_interface,
                tgt_iface: target_interface,
                ...style,
            });
            if (window.currentMapId !== mapId) return;
            window.addLinkToGraph(link);
            window.resetLinkMode?.();
            showToast(t('toast.successTitle'), t('modal.link.created'), 'success');
        }
    } catch (err) {
        Logger.error('Ошибка сохранения связи:', err);
        const message = linkId ? 'modal.link.updateFail' : 'modal.link.createFail';
        showToast(t('toast.errorTitle'), err.message || t(message), 'error');
    } finally {
        endSelfUpdate();
        window.setLinkSaving(false);
    }
}

// Совместимость с вызовами из старых шаблонов.
function linkFields(srcIface, tgtIface, linkType, lineColor, lineWidth, lineStyle, fontSize, displayNames = {}) {
    return {
        source_interface: srcIface, target_interface: tgtIface, link_type: linkType || null,
        line_color: lineColor, line_width: lineWidth, line_style: lineStyle, font_size: fontSize,
        enabled: document.getElementById('link_enabled').checked,
        ...displayNames,
    };
}

function createLinkWithInterfaces(sourceId, targetId, ...args) {
    return saveLink(null, linkFields(...args), sourceId, targetId);
}

export function updateLink(linkId, ...args) {
    return saveLink(linkId, linkFields(...args));
}

/**
 * Удалить связь
 */
export function deleteLink(linkId) {
    if (window.canEditMap !== true || window.dragLocked === true) return;
    window.confirmAction(t('modal.link.deleteTitle'), t('modal.link.deleteMsg'), () => {
        if (window.canEditMap !== true || window.dragLocked === true) return;
        const numericId = parseRawId(String(linkId));
        beginSelfUpdate();

        http.del(`/api/link/${numericId}`)
        .then(() => {
            if (window.cy) {
                window.cy.getElementById(String(linkId)).remove();
            }
            
            if (linkModal) linkModal.hide();
            showToast(t('toast.successTitle'), t('modal.link.deleted'), 'success');
        })
        .catch(err => {
            Logger.error('Ошибка удаления связи:', err);
            showToast(t('toast.errorTitle'), err.message || t('modal.link.deleteFail'), 'error');
        })
        .finally(() => {
            endSelfUpdate();
        });
    });
}

/**
 * Установить состояние сохранения связи
 */
export function setLinkSaving(isSaving) {
    const saveBtn = document.getElementById('saveLinkBtn');
    const btnText = saveBtn?.querySelector('.btn-text');
    const btnLoader = saveBtn?.querySelector('.btn-loader');
    
    if (!saveBtn) return;
    
    if (isSaving) {
        if (btnText) btnText.classList.add('d-none');
        if (btnLoader) btnLoader.classList.remove('d-none');
        saveBtn.disabled = true;
    } else {
        if (btnText) btnText.classList.remove('d-none');
        if (btnLoader) btnLoader.classList.add('d-none');
        saveBtn.disabled = false;
    }
}

/**
 * Применить пресет типа связи
 */
export function applyLinkTypePreset(type) {
    const select = document.getElementById('link_type');
    const option = select && Array.from(select.options).find(option => option.value === type);
    if (type && option) {
        const preset = option.dataset;
        const colorInput = document.getElementById('link_line_color');
        const widthInput = document.getElementById('link_line_width');
        const styleSelect = document.getElementById('link_line_style');
        
        if (colorInput) {
            if (setLinkColor) setLinkColor(preset.color);
            else colorInput.value = preset.color;
        }
        if (widthInput) widthInput.value = preset.width;
        if (styleSelect) styleSelect.value = preset.style;
        updateLinkPreview();
    }
}

/**
 * Инициализация модального окна связей
 */
export function initLinkModal() {
    initLinkSnmp();
    for (const id of ['link_src_iface', 'link_tgt_iface', ...displayNameFields.map(field => `link_${field}`)]) {
        document.getElementById(id)?.addEventListener('input', updateLinkPreview);
    }
    setLinkColor = initSharedColorPicker({
        buttonId: 'linkColorPickerBtn',
        panelId: 'linkColorPanel',
        inputId: 'link_line_color',
        previewId: 'linkColorPreview',
        codeId: 'linkColorCode',
    });
    setLinkColor?.(document.getElementById('link_line_color')?.value || '#6c757d');
    Logger.info('Link modal инициализирован');
}

// Экспорт для глобального доступа
window.openLinkModal = openLinkModal;
window.openLinkModalForEdit = openLinkModalForEdit;
window.confirmCreateLink = confirmCreateLink;
window.createLinkWithInterfaces = createLinkWithInterfaces;
window.updateLink = updateLink;
window.deleteLink = deleteLink;
window.setLinkSaving = setLinkSaving;
window.applyLinkTypePreset = applyLinkTypePreset;

window.openLinkSnmpStatistics = edge => openLinkModalForEdit(edge, true);
