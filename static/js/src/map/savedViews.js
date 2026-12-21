import { http } from '../utils/http.js';
import { t } from '../i18n/i18n.js';
import { showToast } from '../utils/toast.js';
import { getVisibleLayerIds, setViewLayers, restorePersonalLayers, ensureLayersReady, waitForLayerVisibility } from './layers.js';
import { setTemporaryViewport, claimViewport } from './viewport.js';
import { markUserInteracted } from './background.js';
import { withTemporaryPanning } from './modes.js';
import { SavedViewSession } from './savedViewSession.js';
import { allowViewportZoom } from './fit.js';

const escape = value => String(value ?? '').replace(/[&<>\x22']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\x22':'&quot;',"'":'&#39;'}[c]));

export function initSavedViews(cy, mapId, readyLayers = ensureLayersReady) {
    const root = document.getElementById('savedViewsPanel');
    const toggle = document.getElementById('savedViewsToggle');
    if (!root || !toggle) return () => {};
    const url = `/api/map/${mapId}/views`;
    let list = [], defaultId = null, canShare = false, disposed = false, refreshing = 0, dialog = null, busy = false;
    // A portal return carries an explicit viewport from the originating map.
    let initialChoice = cy.container()?.dataset.restoreExactView !== 'true';
    let choiceVersion = 0;
    let pendingViewId = null;
    let loaded = window.__mapLoadedOnce, layersLoaded = false, initialResult = null;
    let changedBadge = null;
    const capture = () => ({ zoom: cy.zoom(), pan_x: cy.pan().x, pan_y: cy.pan().y });
    const session = new SavedViewSession({ capture, beforeApply: waitForLayerVisibility, layers: setViewLayers, restoreLayers: restorePersonalLayers,
        temporary: setTemporaryViewport,
        viewport: view => {
            allowViewportZoom(cy, view.zoom);
            claimViewport();
            markUserInteracted();
            withTemporaryPanning(cy, () => cy.viewport({ zoom: Math.min(cy.maxZoom(), Math.max(cy.minZoom(), view.zoom)), pan: { x: view.pan_x, y: view.pan_y } }));
        }
    });
    function updateChangedBadge() {
        if (!changedBadge) return;
        const view = session.active;
        let changed = false;
        if (view) {
            const { x, y } = cy.pan();
            const savedZoom = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), view.zoom));
            changed = Math.abs(cy.zoom() - savedZoom) > 0.0001
                || Math.abs(x - view.pan_x) > 0.5
                || Math.abs(y - view.pan_y) > 0.5;
        }
        if (changedBadge.hidden === changed) changedBadge.hidden = !changed;
    }
    const error = () => { if (!disposed) showToast(t('toast.errorTitle'), t('views.failed'), 'error'); };
    const state = () => ({ ...capture(), visible_layer_ids: getVisibleLayerIds() });
    async function apply(id) {
        const choice = ++choiceVersion;
        session.cancelSelection();
        pendingViewId = id;
        initialChoice = false;
        try {
            await readyLayers();
            if (disposed || choice !== choiceVersion) return;
            layersLoaded = true;
            const applied = await session.select(() => http.get(`${url}/${id}`));
            if (applied && !disposed) render();
        } catch {
            if (choice === choiceVersion) error();
        } finally {
            if (choice === choiceVersion) pendingViewId = null;
        }
    }
    function exit() { ++choiceVersion; pendingViewId = null; initialChoice = false; session.exit(); render(); }
    async function refresh() {
        const sequence = ++refreshing;
        const result = await http.get(url);
        if (disposed || sequence !== refreshing) return;
        list = result.views; defaultId = result.default_view_id; canShare = result.can_share;
        initialResult = result;
        if (pendingViewId !== null && !list.some(v => v.id === pendingViewId)) {
            ++choiceVersion;
            pendingViewId = null;
            session.cancelSelection();
        }
        if (session.active && !list.some(v => v.id === session.active.id)) session.restoreNormal();
        if (session.active) session.active = list.find(v => v.id === session.active.id) || null;
        render();
        tryDefault();
        return result;
    }
    async function mutate(action) {
        if (busy) return;
        busy = true; render();
        try { await action(); if (!disposed) await refresh(); } catch { error(); }
        finally { busy = false; if (!disposed) render(); }
    }
    function editor(view, renameOnly = false) {
        if (dialog || busy) return;
        const savedState = state(); // Capture when Save View is chosen, not after filling the form.
        const el = document.createElement('dialog'); dialog = el;
        el.className = 'map-layer-dialog';
        el.innerHTML = `<form><h3>${escape(t(view ? 'views.rename' : 'views.create'))}</h3><label class="map-layer-field">${escape(t('views.name'))}<input class="form-control" maxlength="80" required data-name></label><label class="map-layer-field" ${renameOnly || !canShare ? 'hidden' : ''}><span>${escape(t('views.access'))}</span><select class="form-select" data-access><option value="private">${escape(t('views.private'))}</option><option value="shared">${escape(t('views.shared'))}</option></select></label><p class="text-danger" role="alert" hidden></p><div class="map-layers-actions"><button type="button" class="btn btn-sm btn-outline-secondary" data-cancel>${escape(t('common.cancel'))}</button><button type="submit" class="btn btn-sm btn-primary">${escape(t('common.save'))}</button></div></form>`;
        el.setAttribute('aria-label', t(view ? 'views.rename' : 'views.create'));
        const name = el.querySelector('[data-name]'); name.value = view?.name || '';
        el.querySelector('[data-access]').value = view?.is_shared ? 'shared' : 'private';
        el.querySelector('[data-cancel]').onclick = () => el.close();
        el.addEventListener('close', () => { el.remove(); if (dialog === el) dialog = null; }, { once: true });
        const form = el.querySelector('form');
        form.onsubmit = async event => {
            event.preventDefault();
            if (!name.value.trim()) { name.setCustomValidity(t('views.name')); name.reportValidity(); return; }
            const submit = form.querySelector('[type=submit]'); if (submit.disabled) return;
            submit.disabled = true; el.querySelector('[data-cancel]').disabled = true;
            try {
                const body = view ? { name: name.value.trim() } : { ...savedState, name: name.value.trim(), is_shared: canShare && el.querySelector('[data-access]').value === 'shared' };
                const saved = await (view ? http.put(`${url}/${view.id}`, body) : http.post(url, body));
                if (disposed) return;
                el.close(); await refresh();
                // Saving a bookmark leaves the camera and normal layer preferences alone.
                if (session.active?.id === saved.id) { session.active = saved; render(); }
            } catch { const msg = el.querySelector('[role=alert]'); msg.textContent = t('views.failed'); msg.hidden = false; }
            finally { submit.disabled = false; el.querySelector('[data-cancel]').disabled = false; }
        };
        name.oninput = () => name.setCustomValidity('');
        el.addEventListener('cancel', event => { if (form.querySelector('[type=submit]').disabled) event.preventDefault(); });
        document.body.append(el); el.showModal(); name.focus();
    }
    const action = (id, command, label, icon) => `<button type="button" class="dropdown-item" data-command="${command}" data-id="${id}" ${busy || ((!layersLoaded || !loaded) && ['create', 'update'].includes(command)) ? 'disabled' : ''}><i class="fas fa-${icon}" aria-hidden="true"></i>${escape(t(`views.${label}`))}</button>`;
    function render() {
        if (disposed) return;
        toggle.title = t('views.title'); toggle.setAttribute('aria-label', t('views.title'));
        toggle.querySelector('[data-saved-views-label]').textContent = t('views.title');
        toggle.classList.toggle('active', Boolean(session.active));
        const group = shared => `<div class="map-views-section">${escape(t(shared ? 'views.shared' : 'views.private'))}</div>${list.filter(v => v.is_shared === shared).map(v => `<div class="map-view-row ${session.active?.id === v.id ? 'active' : ''}"><button type="button" class="map-view-apply" data-command="apply" data-id="${v.id}" title="${escape(v.name)}" aria-pressed="${session.active?.id === v.id}"><i class="fas fa-${session.active?.id === v.id ? 'check' : 'bookmark'}" aria-hidden="true"></i><span>${escape(v.name)}</span>${defaultId === v.id ? `<i class="fas fa-star" title="${escape(t('views.default'))}"></i>` : ''}</button><details class="map-view-actions"><summary title="${escape(t('views.actions'))}" aria-label="${escape(t('views.actions'))}"><i class="fas fa-ellipsis-v" aria-hidden="true"></i></summary><div>${action(v.id, 'apply', 'apply', 'eye')}${v.can_edit ? action(v.id, 'update', 'update', 'sync-alt') + action(v.id, 'rename', 'rename', 'pen') : ''}${action(v.id, 'default', 'makeDefault', 'star')}${v.can_share ? action(v.id, 'share', v.is_shared ? 'makePrivate' : 'makeShared', 'users') : ''}${v.can_edit ? action(v.id, 'delete', 'delete', 'trash') : ''}</div></details></div>`).join('')}`;
        root.innerHTML = `<div class="map-views-current">${escape(t('views.active'))}: <strong>${escape(session.active?.name || t('views.normal'))}</strong><span class="map-view-changed" data-view-changed hidden>${escape(t('views.changed'))}</span></div><div class="map-views-list">${list.length ? group(false) + group(true) : `<p>${escape(t('views.empty'))}</p>`}</div><div class="map-views-footer">${action('', 'create', 'create', 'plus')}${action('', 'exit', 'normal', 'map')}${defaultId ? action('', 'clearDefault', 'clearDefault', 'star') : ''}</div>`;
        changedBadge = root.querySelector('[data-view-changed]');
        updateChangedBadge();
    }
    const onClick = event => {
        const button = event.target.closest('[data-command]'); if (!button || button.disabled) return;
        event.stopPropagation();
        const command = button.dataset.command, id = Number(button.dataset.id), view = list.find(v => v.id === id);
        if (command === 'apply') return apply(id);
        if (command === 'exit') return exit();
        if (command === 'create') return editor();
        if (command === 'rename') return editor(view, true);
        if (command === 'delete') {
            window.confirmAction(t('views.delete'), t('views.deleteQuestion', { name: view.name }), () => {
                if (!disposed) mutate(() => http.del(`${url}/${id}`));
            });
        } else if (command === 'update') {
            const current = state(); mutate(() => http.put(`${url}/${id}`, current));
        } else if (command === 'share') mutate(() => http.put(`${url}/${id}`, { is_shared: !view.is_shared }));
        else if (command === 'default') mutate(() => http.put(`${url}/default`, { view_id: id }));
        else if (command === 'clearDefault') mutate(() => http.del(`${url}/default`));
    };
    root.addEventListener('click', onClick);
    const onRefresh = data => { if (Number(data.map_id) === Number(mapId)) refresh().catch(error); };
    const reconnect = () => {
        refresh().catch(error);
        if (!layersLoaded) loadLayers();
    };
    window.socket?.on('views_updated', onRefresh); window.socket?.on('connect', reconnect);
    function tryDefault() {
        if (disposed || !loaded || !layersLoaded || !initialResult || !initialChoice) return;
        initialChoice = false;
        if (initialResult.default_view_id) apply(initialResult.default_view_id);
    }
    const onLoaded = () => { loaded = true; render(); tryDefault(); };
    window.addEventListener('elements:loaded', onLoaded);
    cy.on('viewport', updateChangedBadge);
    render();
    function loadLayers() {
        readyLayers().then(() => { layersLoaded = true; render(); tryDefault(); }).catch(error);
    }
    loadLayers();
    refresh().catch(error);
    return () => {
        disposed = true; ++refreshing; ++choiceVersion; initialChoice = false;
        session.dispose(); dialog?.close();
        root.removeEventListener('click', onClick);
        cy.off('viewport', updateChangedBadge);
        changedBadge = null;
        window.removeEventListener('elements:loaded', onLoaded);
        window.socket?.off('views_updated', onRefresh); window.socket?.off('connect', reconnect);
    };
}
