// Quick device overview, drawn over the map without resizing Cytoscape.
import { isLinkMode } from './modes.js';
import { renderQualityPreview } from '../modal/quality.js';
import { t, getLocale, publicErrorMessage } from '../i18n/i18n.js';
import { http } from '../utils/http.js';
import { showToast } from '../utils/toast.js';
import { canAcknowledge, toggleAcknowledgment } from './deviceAck.js';
import { QUALITY_MEASUREMENTS_EVENT } from './qualityMeasurements.js';

export function initDeviceInspector(cy) {
    const panel = document.getElementById('mapDeviceInspector');
    if (!panel) return () => {};
    const field = id => document.getElementById(id);
    const close = field('inspectorClose');
    const copyIp = field('inspectorCopyIp');
    const ackButton = field('inspectorAcknowledge');
    const settingsForm = field('inspectorSettingsForm');
    const ipFields = field('inspectorEditIps');
    const addIp = field('inspectorAddIp');
    const historyBox = field('inspectorHistory');
    const historyPagination = field('inspectorHistoryPagination');
    const historyPrevious = field('inspectorHistoryPrev');
    const historyNext = field('inspectorHistoryNext');
    const historyPage = field('inspectorHistoryPage');
    const tabs = [...panel.querySelectorAll('[data-inspector-tab]')];
    const selectTab = name => {
        panel.dataset.inspectorTab = name;
        tabs.forEach(tab => {
            const active = tab.dataset.inspectorTab === name;
            tab.classList.toggle('active', active);
            tab.setAttribute('aria-selected', String(active));
        });
    };
    const onTabClick = event => {
        const name=event.currentTarget.dataset.inspectorTab;
        selectTab(name);
        if(name==='history')loadHistory(1);
    };
    tabs.forEach(tab => tab.addEventListener('click', onTabClick));
    let currentNode = null;
    let request = null;
    let requestId = 0;
    let copyFeedbackTimer = null;
    let linksRefreshTimer = null;
    let historyRefreshTimer = null;
    let lastAvailability = null;
    let linksRequestId = 0;
    let settingsReady = false;
    let saving = false;
    let historyRequestId = 0;
    let historyState = { page: 1, pages: 1 };
    const copyLabel = copyIp.getAttribute('aria-label') || copyIp.getAttribute('title') || '';
    const setSettingsEnabled = canEdit => {
        settingsForm?.querySelectorAll('input, textarea, select, button').forEach(control => {
            control.disabled = !canEdit;
        });
    };

    const showCopySuccess = () => {
        clearTimeout(copyFeedbackTimer);
        copyIp.classList.add('is-copied');
        copyIp.title = t('contextMenu.copied');
        copyIp.setAttribute('aria-label', t('contextMenu.copied'));
        const icon = copyIp.querySelector('i');
        if (icon) icon.className = 'fas fa-check';
        copyFeedbackTimer = setTimeout(() => {
            copyIp.classList.remove('is-copied');
            copyIp.title = copyLabel;
            copyIp.setAttribute('aria-label', copyLabel);
            if (icon) icon.className = 'fas fa-copy';
        }, 1500);
    };

    const formatMetric = (value, unit) => {
        const number = Number(value);
        if (value == null || value === '' || !Number.isFinite(number)) return '—';
        return `${new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(number)}${unit === '%' ? '' : ' '}${unit}`;
    };
    const timeUnit = () => getLocale().startsWith('en') ? 'ms' : 'мс';
    const qualitySummary = field('inspectorQualitySummary');
    const qualityMetrics = [
        ['latency', field('inspectorLatency'), 'quality_latency_ms', timeUnit()],
        ['loss', field('inspectorLoss'), 'quality_loss_percent', '%'],
        ['jitter', field('inspectorJitter'), 'quality_jitter_ms', timeUnit()],
    ];
    let qualityThresholds = null;
    const qualityReading = node => [
        node.data('quality_status'),
        ...qualityMetrics.map(([, , key]) => node.data(key)),
    ];
    let lastQualityReading = [];
    const qualityList = new Intl.ListFormat(getLocale(), { type: 'conjunction' });
    const renderQualityMetrics = (read, statuses = {}, overall = 'unknown') => {
        const problems = [];
        for (const [metric, value, key, unit] of qualityMetrics) {
            const status = statuses[metric] || 'unknown';
            value.textContent = formatMetric(read(key), unit);
            value.parentElement.dataset.quality = status;
            if (status === 'bad' || status === 'degraded') {
                problems.push(t(`modal.quality.inspectorSummary.${metric}.${status}`));
            }
        }
        const status = ['good', 'degraded', 'bad'].includes(overall) ? overall : 'unknown';
        const key = problems.length
            ? (status === 'bad' || status === 'degraded' ? `${status}WithIssues` : 'issues')
            : status;
        qualitySummary.hidden = key === 'unknown';
        qualitySummary.textContent = qualitySummary.hidden ? '' : t(`modal.quality.inspectorSummary.${key}`, {
            issues: qualityList.format(problems),
        });
    };
    const statusLabel = status => status === 'up' ? panel.dataset.upLabel : status === 'down' ? panel.dataset.downLabel : status === 'partial' ? panel.dataset.partialLabel : panel.dataset.unknownLabel;
    const formatDate = value => {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(date);
    };
    const setOptions = (select, items, selected, placeholder, skipDefault = false) => {
        if (!select) return;
        select.replaceChildren();
        const empty = document.createElement('option');
        empty.value = '';
        empty.textContent = placeholder;
        select.append(empty);
        items.filter(item => !(skipDefault && item.is_default === true)).forEach(item => {
            const option = document.createElement('option');
            option.value = item.id;
            option.textContent = item.name;
            select.append(option);
        });
        select.value = selected == null ? '' : String(selected);
    };
    const addIpField = (value = '') => {
        if (!ipFields) return;
        const row = document.createElement('div');
        row.className = 'map-inspector-ip-row';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'inspector-edit-ip';
        input.value = value;
        input.placeholder = t('modal.ip.placeholder');
        input.autocomplete = 'off';
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'map-inspector-remove-ip';
        remove.setAttribute('aria-label', t('modal.ip.removeIp'));
        remove.innerHTML = '<i class="fas fa-times" aria-hidden="true"></i>';
        remove.addEventListener('click', () => {
            if (ipFields.children.length > 1) row.remove();
            else input.value = '';
            syncPrimaryIp();
        });
        input.addEventListener('input', syncPrimaryIp);
        row.append(input, remove);
        ipFields.append(row);
        syncPrimaryIp();
    };
    const syncPrimaryIp = () => {
        const select = field('inspectorEditPrimaryIp');
        if (!select) return;
        const current = select.value;
        const ips = [...new Set([...ipFields.querySelectorAll('.inspector-edit-ip')].map(input => input.value.trim()).filter(Boolean))];
        select.replaceChildren(...ips.map(ip => new Option(ip, ip)));
        select.value = ips.includes(current) ? current : (ips[0] || '');
        const monitoring = field('inspectorEditMonitoringIp');
        const target = monitoring.value;
        const automatic = getLocale() === 'en' ? 'Automatic' : 'Автоматически';
        monitoring.replaceChildren(new Option(automatic, ''), ...ips.map(ip => new Option(ip, ip)));
        monitoring.value = ips.includes(target) ? target : '';
    };
    const renderRecentEvents = history => {
        const events = field('inspectorEvents');
        events.replaceChildren();
        field('inspectorEventsSection').hidden = history.length === 0;
        history.forEach(item => {
            const row = document.createElement('div');
            const status = document.createElement('span');
            status.className = 'map-inspector-event-status';
            status.dataset.status = item.new_status || 'unknown';
            status.textContent = statusLabel(item.new_status === 'true' ? 'up' : item.new_status === 'false' ? 'down' : item.new_status);
            const time = document.createElement('time');
            time.textContent = formatDate(item.timestamp);
            row.append(status, time);
            events.appendChild(row);
        });
    };
    const renderHistory = (items, page, pages) => {
        if (!historyBox) return;
        historyBox.replaceChildren();
        if (!items.length) {
            historyBox.textContent = t('modal.history.noRecords');
        } else {
            items.forEach(item => {
                const row = document.createElement('div');
                const change = document.createElement('span');
                const oldStatus = item.old_status === 'true' ? 'up' : item.old_status === 'false' ? 'down' : item.old_status;
                const newStatus = item.new_status === 'true' ? 'up' : item.new_status === 'false' ? 'down' : item.new_status;
                change.textContent = `${statusLabel(oldStatus)} → ${statusLabel(newStatus)}`;
                const time = document.createElement('time');
                time.textContent = formatDate(item.timestamp);
                row.append(change, time);
                historyBox.append(row);
            });
        }
        historyState = { page, pages };
        if (historyPagination) historyPagination.hidden = pages <= 1;
        if (historyPage) historyPage.textContent = `${page} / ${pages}`;
        if (historyPrevious) historyPrevious.disabled = page <= 1;
        if (historyNext) historyNext.disabled = page >= pages;
    };
    const loadHistory = async (page = 1, node = currentNode) => {
        if (!node || !historyBox) return;
        const historyId = ++historyRequestId;
        historyBox.textContent = '…';
        try {
            const response = await fetch(`/api/device/${encodeURIComponent(node.id())}/history?page=${page}&per_page=10`);
            if (!response.ok) throw new Error('history');
            const data = await response.json();
            if (historyId !== historyRequestId || currentNode !== node || panel.hidden) return;
            const items = Array.isArray(data) ? data.slice((page - 1) * 10, page * 10) : (data.items || []);
            const pages = Array.isArray(data) ? Math.max(1, Math.ceil(data.length / 10)) : (data.pages || 1);
            if(page===1)renderRecentEvents(items.slice(0,3));
            renderHistory(items, Array.isArray(data) ? page : (data.page || page), pages);
        } catch (_) {
            if (historyId === historyRequestId && currentNode === node && !panel.hidden) historyBox.textContent = t('common.loadError');
        }
    };
    const populateSettings = async (details, node, id) => {
        if (!settingsForm) return;
        const snmp = document.querySelector('.snmp-settings');
        if (snmp && snmp.dataset.deviceId !== node.id()) {
            snmp.dataset.deviceId = node.id();
            snmp.dispatchEvent(new Event('snmp-device-changed'));
        }
        field('inspectorEditName').value = details.name || currentNode?.data('name') || '';
        ipFields?.replaceChildren();
        const ips = Array.isArray(details.ips) && details.ips.length ? details.ips : [''];
        ips.forEach(addIpField);
        const primary = field('inspectorEditPrimaryIp');
        if (primary && ips.includes(details.primary_ip)) primary.value = details.primary_ip;
        field('inspectorEditMonitoringIp').value = details.monitoring_ip || '';
        field('inspectorEditMonitoring').checked = details.monitoring_enabled !== false;
        field('inspectorEditFontSize').value = currentNode?.data('fontSize') || '';
        try {
            const [typesResponse, groupsResponse, profilesResponse] = await Promise.all([
                fetch('/api/types'),
                fetch(`/api/map/${encodeURIComponent(window.currentMapId)}/groups`),
                fetch('/api/quality-profiles')
            ]);
            if (!typesResponse.ok || !groupsResponse.ok || !profilesResponse.ok) throw new Error('settings');
            const [types, groups, profiles] = await Promise.all([
                typesResponse.ok ? typesResponse.json() : [], groupsResponse.ok ? groupsResponse.json() : [], profilesResponse.ok ? profilesResponse.json() : []
            ]);
            if (id !== requestId || currentNode !== node || panel.hidden) return;
            setOptions(field('inspectorEditType'), types, details.type_id, t('modal.device.selectTypeOpt'));
            setOptions(field('inspectorEditGroup'), groups, details.group_id, t('modal.device.noGroupOpt'));
            setOptions(field('inspectorEditQualityProfile'), profiles, details.quality_profile_id, t('modal.device.defaultQualityProfileOpt'), true);
            settingsReady = true;
            setSettingsEnabled(window.canEditMap === true && !saving);
        } catch (_) {
            if (id === requestId && currentNode === node && !panel.hidden) showToast(t('toast.errorTitle'), t('common.loadError'), 'error');
        }
    };
    const renderNode = node => {
        field('inspectorName').textContent = node.data('name') || node.id();
        field('inspectorIp').textContent = node.data('ip') || '';
        const status = node.data('status');
        const monitoringOff = node.data('monitoring_enabled') === false || node.data('monitoring_enabled') === 'false';
        const acknowledged = node.data('acknowledged') === true;
        const displayedStatus = monitoringOff ? 'monitoring-off' : acknowledged ? 'acknowledged' : (status || 'unknown');
        field('inspectorStatus').textContent = monitoringOff ? panel.dataset.monitoringOffLabel : acknowledged ? panel.dataset.acknowledgedLabel : statusLabel(status);
        field('inspectorStatus').dataset.status = displayedStatus;
        ackButton.hidden = window.canEditMap !== true || !canAcknowledge(node);
        ackButton.textContent = t(acknowledged ? 'contextMenu.clearAcknowledgment' : 'contextMenu.acknowledgeDevice');
        panel.hidden = false;
    };
    const renderNeighbors = (node,links) => {
        const neighbors = field('inspectorNeighbors');
        neighbors.replaceChildren();
        field('inspectorNeighborCount').textContent = `(${links.length})`;
        if (!links.length) neighbors.textContent = t('modal.device.noLinks');
        links.forEach(link => {
            const row = document.createElement('button');
            row.type = 'button';
            const name = document.createElement('strong');
            const ports = document.createElement('span');
            name.textContent = link.device_name || String(link.device_id);
            ports.className='snmp-port-pair';
            for(const [deviceName,port] of [[node.data('name'),link.interface],[link.device_name,link.neighbor_interface]]){
                const endpoint=document.createElement('span');endpoint.textContent=`${deviceName || '—'} · ${port || '—'}`;ports.append(endpoint);
            }
            row.append(name, ports);
            if(link.snmp_interfaces_bound){
                const snmpState=document.createElement('span');snmpState.className='snmp-binding-badge';
                const english=document.documentElement.lang.startsWith('en');
                snmpState.textContent=link.snmp_monitoring_enabled
                    ? (english?'SNMP monitoring enabled':'Контроль SNMP включён')
                    : (english?'SNMP interfaces assigned · monitoring disabled':'Интерфейсы SNMP привязаны · контроль выключен');
                row.append(snmpState);
            }

            row.addEventListener('click', () => {
                const neighbor = cy.getElementById(String(link.device_id));
                if (neighbor.nonempty()) show({ target: neighbor }, 'links');
            });
            const card = document.createElement('div');
            card.className = 'snmp-neighbor-row';
            card.dataset.linkId=String(link.link_id || '');
            card.dataset.localPort=link.interface || '';
            card.dataset.remotePort=link.neighbor_interface || '';
            card.dataset.neighborId=String(link.device_id);
            row.className = 'snmp-neighbor-open';
            card.appendChild(row);
            neighbors.appendChild(card);
            if (link.link_id) {
                const snmpButton = document.createElement('button');
                snmpButton.type = 'button';
                const editable=window.canEditMap === true && !window.dragLocked;
                const english=document.documentElement.lang.startsWith('en');
                const caption=editable
                    ? (english?'Edit link and monitoring':'Редактировать связь и мониторинг')
                    : (english?'View link statistics':'Посмотреть статистику связи');
                snmpButton.title=caption;
                snmpButton.setAttribute('aria-label',caption);
                const icon=document.createElement('i');
                icon.className=editable?'fas fa-pen':'fas fa-chart-line';
                icon.setAttribute('aria-hidden','true');
                snmpButton.append(icon);
                snmpButton.className = 'btn btn-outline-secondary btn-sm';
                snmpButton.addEventListener('click', () => {
                    const edge = cy.getElementById(`link_${link.link_id}`);
                    if (edge.nonempty()) {
                        if (window.canEditMap === true && !window.dragLocked) window.openLinkModalForEdit?.(edge);
                        else window.openLinkSnmpStatistics?.(edge);
                    }
                });
                card.appendChild(snmpButton);
            }
        });
        document.dispatchEvent(new CustomEvent('linkvision:inspector-links-rendered'));
    };
    const loadDetails = async node => {
        request?.abort();
        request = new AbortController();
        const id = ++requestId;
        const linksToken=++linksRequestId;
        const chart = field('inspectorQualityChart');
        chart.textContent = '…';
        field('inspectorType').textContent = '—';
        field('inspectorGroupRow').hidden = true;
        field('inspectorLastCheck').textContent = '—';
        const discoveryAddress = field('inspectorDiscoverySnmpIp');
        discoveryAddress.hidden = true;
        discoveryAddress.textContent = '';
        field('inspectorNeighbors').textContent = '…';
        field('inspectorNeighborCount').textContent = '';
        field('inspectorEventsSection').hidden = true;
        try {
            const response = await fetch(`/api/device/${encodeURIComponent(node.id())}/details`, { signal: request.signal });
            if (!response.ok) throw new Error(`Device details: ${response.status}`);
            const details = await response.json();
            if (id !== requestId || currentNode !== node || panel.hidden) return;
            if (Object.prototype.hasOwnProperty.call(details, 'monitoring_enabled')) {
                node.data('monitoring_enabled', details.monitoring_enabled ? 'true' : 'false');
            }
            field('inspectorType').textContent = details.type_name || '—';
            field('inspectorGroupRow').hidden = !details.group_name;
            field('inspectorGroup').textContent = details.group_name || '—';
            const checkedAt = details.last_check ? new Date(details.last_check) : null;
            field('inspectorLastCheck').textContent = checkedAt && !Number.isNaN(checkedAt.getTime())
                ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(checkedAt) : '—';
            if (Array.isArray(details.ips)) field('inspectorIp').textContent = details.ips.join(', ');
            discoveryAddress.hidden = !details.discovery_snmp_ip;
            discoveryAddress.textContent = (getLocale() === 'en' ? 'SNMP during Discovery · ' : 'SNMP при обнаружении · ') + (details.discovery_snmp_ip || '');
            qualityThresholds = details.quality_history?.thresholds;
            renderQualityMetrics(key => details[key], details.quality_metric_status || {}, details.quality_status);
            renderQualityPreview(chart, details.quality_history, details);
            document.dispatchEvent(new CustomEvent('linkvision:inspector-device', {detail:{id:node.id()}}));
            populateSettings(details, node, id);
            renderRecentEvents(Array.isArray(details.history?.items)?details.history.items.slice(0,3):[]);
            if(linksToken===linksRequestId)renderNeighbors(node,Array.isArray(details.neighbors)?details.neighbors:[]);
        } catch (error) {
            if (error.name === 'AbortError' || id !== requestId) return;
            chart.textContent = t('common.loadError');
            field('inspectorNeighbors').textContent = t('common.loadError');
        }
    };
    const show = (event, tab = 'overview', explicit = false) => {
        if (!explicit && cy.scratch('_pathPicking')) return;
        const node = event.target;
        const pointer = event.originalEvent;
        if (
            (!explicit && window.currentMode !== 'pan') || isLinkMode() || node.data('isGroup') || node.data('isShape')
            || pointer?.ctrlKey || pointer?.metaKey || pointer?.shiftKey
        ) return;
        currentNode = node;
        lastAvailability=node.data('status');
        clearTimeout(historyRefreshTimer);
        selectTab(tab);
        settingsReady = false;
        setSettingsEnabled(false);
        renderNode(node);
        qualityThresholds = null;
        lastQualityReading = qualityReading(node);
        renderQualityMetrics(key => node.data(key));
        loadDetails(node);
        loadHistory(1);
    };
    const hide = () => {
        requestId++;
        historyRequestId++;
        clearTimeout(historyRefreshTimer);
        lastAvailability=null;
        settingsReady = false;
        request?.abort();
        panel.hidden = true;
        currentNode = null;
    };
    const saveSettings = async event => {
        event.preventDefault();
        if (!currentNode || window.canEditMap !== true || !settingsReady || saving) return;
        const node = currentNode;
        const name = field('inspectorEditName').value.trim();
        const typeId = field('inspectorEditType').value;
        const ips = [...ipFields.querySelectorAll('.inspector-edit-ip')].map(input => input.value.trim()).filter(Boolean);
        if (!name || !typeId) {
            showToast(t('toast.errorTitle'), t('modal.device.nameTypeRequired'), 'error');
            return;
        }
        const fontSizeText = field('inspectorEditFontSize').value;
        const data = {
            name, ips, primary_ip: field('inspectorEditPrimaryIp').value, type_id: Number(typeId),
            monitoring_ip: field('inspectorEditMonitoringIp').value || null,
            group_id: field('inspectorEditGroup').value ? Number(field('inspectorEditGroup').value) : null,
            monitoring_enabled: field('inspectorEditMonitoring').checked,
            quality_profile_id: field('inspectorEditQualityProfile').value ? Number(field('inspectorEditQualityProfile').value) : null,
            font_size: fontSizeText === '' ? null : Number(fontSizeText)
        };
        const save = field('inspectorSave');
        saving = true;
        save.disabled = true;
        try {
            await http.put(`/api/device/${encodeURIComponent(node.id())}`, data);
            if (!node.removed() && typeof window.updateDevice === 'function') window.updateDevice({ id: node.id(), ...data });
            if (!node.removed()) node.data('fontSize', data.font_size);
            if (currentNode === node && !panel.hidden) {
                renderNode(node);
                loadDetails(node);
            }
            showToast(t('toast.successTitle'), t('modal.device.updated'), 'success');
        } catch (error) {
            showToast(t('toast.errorTitle'), publicErrorMessage(error, t('modal.device.saveFail')), 'error');
        } finally {
            saving = false;
            setSettingsEnabled(window.canEditMap === true && settingsReady);
        }
    };
    const copyAddress = async () => {
        // The details response may contain several IPs while the graph node has
        // only its short label. Copy exactly what the operator sees in the pane.
        const ip = field('inspectorIp').textContent.trim() || String(currentNode?.data('ip') || '').trim();
        if (!ip) return;

        const fallbackCopy = () => {
            const textarea = document.createElement('textarea');
            textarea.value = ip;
            textarea.setAttribute('readonly', '');
            textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
            document.body.appendChild(textarea);
            textarea.select();
            const copied = document.execCommand('copy');
            textarea.remove();
            return copied;
        };

        try {
            if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(ip);
            else if (!fallbackCopy()) throw new Error('Clipboard unavailable');
            showCopySuccess();
        } catch (error) {
            if (fallbackCopy()) {
                showCopySuccess();
            } else {
                console.warn('Unable to copy device IP:', error);
            }
        }
    };
    const onKey = event => {
        if (event.key === 'Escape' && !panel.hidden && !document.querySelector('.modal.show, .dropdown-menu.show')) hide();
    };
    const onRemove = event => { if (currentNode === event.target) hide(); };
    const onQualityMeasurements = event => {
        if (currentNode !== event.target) return;
        const reading = qualityReading(currentNode);
        if (reading.every((value, index) => value === lastQualityReading[index])) return;
        lastQualityReading = reading;
        const statuses = {};
        if (qualityThresholds) {
            for (const [metric, , key, unit] of qualityMetrics) {
                const value = currentNode.data(key);
                if (value == null) continue;
                const suffix = unit === '%' ? 'percent' : 'ms';
                const bad = qualityThresholds[`${metric}_bad_${suffix}`];
                const degraded = qualityThresholds[`${metric}_degraded_${suffix}`];
                if (bad == null || degraded == null) continue;
                statuses[metric] = value >= bad ? 'bad' : value >= degraded ? 'degraded' : 'good';
            }
        }
        renderQualityMetrics(key => currentNode.data(key), statuses, reading[0]);
    };
    const onData = event => {
        if (currentNode !== event.target) return;
        renderNode(currentNode);
        const availability=currentNode.data('status');
        if(availability!==lastAvailability){
            lastAvailability=availability;
            clearTimeout(historyRefreshTimer);
            historyRefreshTimer=setTimeout(()=>{if(currentNode && !panel.hidden)loadHistory(historyState.page);},100);
        }
        onQualityMeasurements(event);
    };
    const onModeChange = event => { if (event.detail.mode !== 'pan') hide(); };
    const onLinkModeChange = event => { if (event.detail?.active) hide(); };
    const onEditPermissionChange = event => {
        setSettingsEnabled(event.detail?.canEdit === true && settingsReady && !saving);
        if (currentNode) renderNode(currentNode);
    };
    const onAcknowledge = () => {
        if (currentNode) toggleAcknowledgment(cy, currentNode);
    };
    const onInspectRequest = event => {
        const node = event.detail?.node;
        if (!node?.nonempty?.()) return;
        show({ target: node }, event.detail?.tab === 'settings' && !settingsForm ? 'overview' : (event.detail?.tab || 'overview'), true);
    };
    const onEdgeChanged = event => {
        if(!currentNode || panel.hidden)return;
        const edge=event.target;
        const id=edge.id().replace(/^link_/,'');
        const card=field('inspectorNeighbors').querySelector(`[data-link-id="${id}"]`);
        const source=String(edge.data('source')),target=String(edge.data('target'));
        const nodeId=String(currentNode.id());
        if(source!==nodeId && target!==nodeId && !card)return;
        const forward=source===nodeId;
        if(event.type==='data' && card && card.dataset.neighborId===(forward?target:source)
            && card.dataset.localPort===(edge.data(forward?'srcIface':'tgtIface') || '')
            && card.dataset.remotePort===(edge.data(forward?'tgtIface':'srcIface') || ''))return;
        clearTimeout(linksRefreshTimer);
        linksRefreshTimer=setTimeout(async()=>{
            if(!currentNode || panel.hidden)return;
            const node=currentNode,token=++linksRequestId;
            try{
                const response=await fetch(`/api/device/${encodeURIComponent(node.id())}/details`);
                if(!response.ok)throw new Error('Device links refresh failed');
                const details=await response.json();
                if(token!==linksRequestId || currentNode!==node || panel.hidden)return;
                renderNeighbors(node,Array.isArray(details.neighbors)?details.neighbors:[]);
                document.dispatchEvent(new CustomEvent('linkvision:inspector-topology-changed',{detail:{id:node.id()}}));
            }catch(error){
                if(token===linksRequestId && currentNode===node && !panel.hidden)showToast(t('toast.errorTitle'),t('common.loadError'),'error');
            }
        },100);
    };
    const onSnmpBindings = payload => {
        if(currentNode && !panel.hidden && Number(payload.map_id)===Number(window.currentMapId))loadDetails(currentNode);
    };
    window.socket?.on('snmp_bindings_updated',onSnmpBindings);
    const onAddIp = () => addIpField();
    const onCanvasTap = event => {
        if (event.target === cy && !panel.hidden && window.currentMode === 'pan' && !isLinkMode()) hide();
    };
    cy.on('tap', 'node', show);
    cy.on('tap', onCanvasTap);
    cy.on('data', 'node', onData);
    cy.on('data add remove','edge',onEdgeChanged);
    cy.on(QUALITY_MEASUREMENTS_EVENT, 'node', onQualityMeasurements);
    cy.on('remove', 'node', onRemove);
    const routing = field('inspectorRouting');
    const exploreRoutes = () => {
        if (currentNode) cy.scratch('_routingExplorer')?.(currentNode);
    };
    routing?.addEventListener('click', exploreRoutes);
    close.addEventListener('click', hide);
    settingsForm?.addEventListener('submit', saveSettings);
    addIp?.addEventListener('click', onAddIp);
    historyPrevious?.addEventListener('click', () => loadHistory(historyState.page - 1));
    historyNext?.addEventListener('click', () => loadHistory(historyState.page + 1));
    copyIp.addEventListener('click', copyAddress);
    ackButton.addEventListener('click', onAcknowledge);
    document.addEventListener('keydown', onKey);
    window.addEventListener('linkvision:mode-changed', onModeChange);
    window.addEventListener('linkvision:link-mode-changed', onLinkModeChange);
    window.addEventListener('linkvision:edit-permission-changed', onEditPermissionChange);
    window.addEventListener('linkvision:inspect-device', onInspectRequest);
    return () => {
        cy.off('tap', 'node', show);
        cy.off('tap', onCanvasTap);
        cy.off('data', 'node', onData);
        cy.off('data add remove','edge',onEdgeChanged);
        clearTimeout(linksRefreshTimer);
        cy.off(QUALITY_MEASUREMENTS_EVENT, 'node', onQualityMeasurements);
        cy.off('remove', 'node', onRemove);
        routing?.removeEventListener('click', exploreRoutes);
        close.removeEventListener('click', hide);
        settingsForm?.removeEventListener('submit', saveSettings);
        addIp?.removeEventListener('click', onAddIp);
        copyIp.removeEventListener('click', copyAddress);
        ackButton.removeEventListener('click', onAcknowledge);
        tabs.forEach(tab => tab.removeEventListener('click', onTabClick));
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('linkvision:mode-changed', onModeChange);
        window.removeEventListener('linkvision:link-mode-changed', onLinkModeChange);
        window.removeEventListener('linkvision:edit-permission-changed', onEditPermissionChange);
        window.removeEventListener('linkvision:inspect-device', onInspectRequest);
        window.socket?.off('snmp_bindings_updated',onSnmpBindings);
        clearTimeout(copyFeedbackTimer);
        hide();
    };
}
