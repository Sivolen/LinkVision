import { libraryModes, libraryParameters } from './smartLayout/libraryOptions.js';
import { controlPosition, relativeControl } from './linkGeometry.js';
import { getBgDimensions } from './background.js';
import { isDragLocked } from './lock.js';
import { enqueuePositionWrite, flushPendingDragSaves, putPosition } from './interactions.js';
import { beginSelfUpdate, endSelfUpdate, rememberLocalOperation } from '../utils/state.js';
import { registerCleanup } from './moduleRegistry.js';
import { updateGroupsForNodes } from './groupResize.js';
import { updateEdgeLabelsForNodes } from './edgeLabels.js';
import { updateEdgeCurves } from './edgeBundling.js';
import { downloadLayoutReport, layoutSettings } from './smartLayout/input.js';
import { captureTopology, topologyBounds } from './smartLayout/snapshot.js';
import { createPreview } from './smartLayout/preview.js';
import { getLayoutLayerMembership } from './layers.js';
import { isLinkMode, resetLinkMode, setMode } from './modes.js';
import { publicErrorMessage } from '../i18n/i18n.js';

let closeLayout;

export function initLayout(cy, prepareState) {
    cleanup();
    const dialog = document.getElementById('smartLayoutDialog');
    const opener = document.getElementById('smartLayoutOpen');
    const picker = document.getElementById('smartLayoutPicker');
    if (!dialog || !opener || !picker) return;
    const field = name => dialog.querySelector(`[data-layout="${name}"]`);
    const pickField = name => picker.querySelector(`[data-pick="${name}"]`);
    const mapId = String(window.currentMapId);
    const allowed = () => !cy.destroyed() && mapId === String(window.currentMapId) && window.canEditMap === true && !isDragLocked();
    const number = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 2 });
    const key = `linkvision:layout-pins:${window.currentUserId}:${mapId}`;
    let pins;
    try { pins = new Set(JSON.parse(localStorage.getItem(key)) || []); }
    catch { pins = new Set(); }
    let state, job, preview, picking, pickFrame = 0, applying = false, launching = false, active = true;
    let selectionBeforePicking;
    function restoreSelection() {
        if (selectionBeforePicking && !cy.destroyed()) cy.batch(() => {
            const disabled = cy.autounselectify();
            cy.autounselectify(false);
            cy.elements(':selected').unselect();
            selectionBeforePicking.filter(item => !item.removed()).select();
            cy.autounselectify(disabled);
        });
        selectionBeforePicking = null;
    }
    const events = new AbortController();
    const { signal } = events;
    const strings = dialog.dataset;
    const optionLabel = (name, value) => Array.from(field(name).options)
        .find(option => option.value === value)?.textContent;
    const labelKey = value => value.replace(/[ -]([a-z])/g, (_, c) => c.toUpperCase());
    const layoutLabel = (value, fallback = strings.layoutStrategy) => {
        if (!value) return '';
        const key = labelKey(value);
        const variant = strings['variant' + key[0].toUpperCase() + key.slice(1)];
        return strings[key] || optionLabel('profile', value) || optionLabel('mode', value) || variant
            || (['fCoSE', 'ELK Layered', 'ELK Stress', 'CiSE', 'CoSE-Bilkent', 'CoSE'].includes(value) ? value : fallback);
    };
    const message = (text, error = false) => {
        field('status').textContent = text;
        field('status').classList.toggle('text-danger', error);
    };
    const selected = () => cy.nodes(':selected').filter(node => node.visible() && !node.data('isShape')).map(node => node.id());
    const countText = count => count ? `${strings.selectionCount} ${number.format(count)}` : strings.selectionEmpty;
    const toggleBusy = busy => {
        const partial = field('scope').value === 'selected';
        const count = partial && allowed() ? selected().length : 0;
        const hasResult = Boolean(state?.result);
        field('selection').hidden = !partial;
        field('selection-count').textContent = countText(count);
        field('mode-hint').textContent = field(`hint-${field('mode').value}`)?.textContent || strings.libraryHint;
        field('calculate').disabled = busy || applying || !allowed() || partial && !count;
        field('calculate').classList.toggle('btn-primary', !hasResult);
        field('calculate').classList.toggle('btn-outline-secondary', hasResult);
        field('apply').hidden = !hasResult;
        field('apply').disabled = busy || applying || !allowed() || field('before').checked
            || !state?.result?.applicable || !(state.result.metrics.moved || Object.keys(state.result.routes || {}).length || state.result.clearRoutes?.length);
        field('cancel-job').hidden = !busy;
        field('close').disabled = applying;
        field('settings').disabled = busy || applying;
        field('compare').disabled = busy || applying || !hasResult;
        field('compare').hidden = !hasResult;
        field('preview-hint').hidden = hasResult;
    };
    function showParameters() {
        const mode = field('mode').value;
        const routingOnly = mode === 'routing';
        field('blockedOnly').closest('label').hidden = !routingOnly && !field('orthogonal').checked;
        field('pin').parentElement.hidden = routingOnly;
        const library = libraryModes.includes(mode);
        const supported = libraryParameters[mode] || [];
        const hasGroups = library && cy.nodes('[?isGroup]').length > 0;
        for (const name of ['profile', 'orientation', 'gap', 'levelGap', 'groupGap', 'padding',
            'respectTiers', 'fixCore', 'allowGroupGrowth', 'avoidShapes', 'grid', 'orthogonal',
            'edgeLength', 'repulsion', 'gravity', 'componentGap']) {
            field(name).closest('label').hidden = routingOnly || (library ? name !== 'orthogonal'
                && (!supported.includes(name) || name === 'groupGap' && !hasGroups)
                : ['edgeLength', 'repulsion', 'gravity', 'componentGap'].includes(name));
        }
    }
    field('mode').addEventListener('change', showParameters, { signal });
    field('orthogonal').addEventListener('change', showParameters, { signal });
    showParameters();
    const resetResult = () => {
        if (state) { state.result = null; state.candidates = null; }
        field('variants').replaceChildren();
        field('summary').replaceChildren();
        field('metrics').replaceChildren();
        field('quality').hidden = true;
        field('quality').open = false;
        field('diagnostics').hidden = true;
        field('segments').replaceChildren();
        field('before').checked = false;
        if (state && preview) preview.present(state.topology, null, topologyBounds(state.topology), false);
        toggleBusy(Boolean(job));
    };
    function stopJob() {
        if (!job) return;
        clearTimeout(job.timer);
        job.worker.terminate();
        job = null;
        toggleBusy(false);
    }
    function disposePreview() {
        stopJob();
        preview?.destroy(); preview = null;
        state = null;
    }
    function pinSelected(remove) {
        const ids = selected();
        if (!ids.length) { message(strings.selectionEmpty); return; }
        if (remove) for (const id of ids) pins.delete(id);
        else for (const id of ids) pins.add(id);
        try { localStorage.setItem(key, JSON.stringify([...pins])); } catch { /* Optional storage. */ }
        resetResult();
        message(`${strings.pins} ${number.format(pins.size)}`);
    }
    function capture(includeCards, engineering = false) {
        return captureTopology(cy, pins, includeCards, getLayoutLayerMembership(), engineering);
    }
    function placementBounds() {
        const { width, height } = getBgDimensions();
        return width && height ? { x1: 0, y1: 0, x2: width, y2: height } : undefined;
    }
    function showCandidate(refit = false) {
        const result = state?.candidates?.[Number(field('variants').value)];
        if (!result) return;
        state.result = result;
        const before = field('before').checked;
        const scene = before ? null : { ...result, highlight: field('highlight').checked };
        const scope = result.metrics.scoped?.ids;
        preview.present(state.topology, scene, topologyBounds(state.topology, scene, scope), refit);
        const metrics = { ...result.metrics, ...result.metrics.scoped, ...result.metrics.geometry };
        const summary = field('summary'), details = field('metrics');
        summary.replaceChildren();
        details.replaceChildren();
        const add = (title, value, target = details) => {
            const item = document.createElement('li');
            const label = document.createElement('span'), text = document.createElement('strong');
            label.textContent = title;
            text.textContent = value;
            item.append(label, text);
            target.append(item);
        };
        for (const metric of ['moved', 'fixed', 'groups']) add(strings[metric], number.format(metrics[metric]), summary);
        add(strings.overlaps, `${metrics.before.overlaps} → ${metrics.after.overlaps}`);
        add(strings.pins, number.format(metrics.pinned || 0));
        const clusters = result.diagnostics.virtualTopology?.clusters || result.diagnostics.clusters;
        add(strings.virtualClusters, number.format(clusters?.length || 0));
        for (const metric of ['labelOverlaps', 'deviceLabelOverlaps', 'groupOverlaps', 'boundary', 'edgeNode', 'edgeLabel', 'edgeForeignGroup', 'externalLength', 'externalAverage', 'gatewayDepth', 'displacement']) {
            add(strings[metric], `${number.format(metrics.before[metric])} → ${number.format(metrics.after[metric])}`);
        }
        add(metrics.after.exact ? strings.crossings : strings.crossingRate, metrics.after.exact
            ? `${metrics.before.crossings} → ${metrics.after.crossings}`
            : `${number.format(metrics.before.crossingRate * 100)}% → ${number.format(metrics.after.crossingRate * 100)}%`);
        const external = metric => metric.exact ? number.format(metric.externalCrossings)
            : `${number.format(100 * metric.externalCrossings / Math.max(1, metric.externalTested))}%`;
        add(strings.externalCrossings, `${external(metrics.before)} → ${external(metrics.after)}`);
        const engineering = result.metrics.engineering;
        if (engineering?.after.measuredDevices) {
            for (const [key, label] of [['alignment', 'engineeringAlignment'], ['symmetry', 'engineeringSymmetry'],
                ['intervalIrregularity', 'engineeringIntervals']]) {
                add(strings[label], number.format(engineering.before[key]) + ' → ' + number.format(engineering.after[key]));
            }
        }
        for (const metric of ['maxLength', 'p95Length', 'physicalLength', 'bends', 'connectedAspect', 'emptySpace']) {
            if (Number.isFinite(metrics.after[metric])) add(strings[metric], number.format(metrics.before[metric]) + ' → ' + number.format(metrics.after[metric]));
        }
        const dimensions = part => `${number.format(part.width)} × ${number.format(part.height)}`;
        add(strings.area, `${dimensions(metrics.before)} → ${dimensions(metrics.after)}`);
        if (state.engineDiagnostics) {
            const d = state.engineDiagnostics;
            const source = d.source || 'api';
            add('ULE', d.engineVersion);
            add(strings.engineSource, strings['source' + source[0].toUpperCase() + source.slice(1)] || strings.sourceApi);
            add(strings.engineMode, layoutLabel(d.mode));
            add(strings.engineComponents, number.format(d.connectedComponents));
            add(strings.engineIsolated, number.format(d.isolated));
            add(strings.enginePhysicalLinks, number.format(d.physicalLinks));
        }
        add(strings.elapsed, `${number.format(result.diagnostics.totalMs)} ms`);
        add(strings.profiles, result.detectedTopology.map(profile =>
            field('profile').querySelector(`option[value="${profile}"]`)?.textContent || strings[profile] || strings.incremental).join(', ') || '—');
        for (const warning of result.warnings) {
            const code = warning.code.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            const group = state.topology.groups.find(item => item.id === warning.group)?.name;
            add(strings[code] || strings.failed, group || warning.count || '', summary);
        }
        field('quality').hidden = false;
        field('diagnostics').hidden = result.variant === 'original';
        renderSegments();
        let status = '';
        if (!result.applicable) status = result.warnings.some(w => w.code === 'library-constraints') ? strings.libraryConstraints : result.warnings.some(w => w.code === 'library-group-conflict') ? strings.libraryGroupConflict : strings.conflict;
        else if (before && (result.metrics.moved || result.diagnostics.routing?.routed)) status = strings.showingOriginal;
        else if (state.mode === 'incremental' && state.candidates.some(item => item.warnings.some(warning => warning.code === 'no-incremental-targets')))
            status = strings.noIncrementalTargets;
        else if (result.variant === 'original' && state.noApplicable) status = strings.conflict;
        else if (!result.metrics.moved && !result.diagnostics.routing?.routed) status = strings.noMovement;
        else if (state.mode === 'incremental') status = strings.incrementalRecommendation;
        else if (metrics.after.edgeForeignGroup > metrics.before.edgeForeignGroup)
            status = `${strings.tradeoff} ${strings.edgeForeignGroup} ${metrics.before.edgeForeignGroup} → ${metrics.after.edgeForeignGroup}.`;
        else if (result.gain < 0 || metrics.after.crossingRate > metrics.before.crossingRate
            || metrics.after.edgeNode > metrics.before.edgeNode || metrics.after.edgeLabel > metrics.before.edgeLabel
            || metrics.after.labelOverlaps > metrics.before.labelOverlaps) status = strings.tradeoff;
        const routing = result.diagnostics.routing;
        if (routing && !before && result.applicable) {
            const retained = routing.fallback + (routing.preserved || 0) + routing.manual;
            const summary = `${strings.routingPreview} ${strings.routingCreated} ${routing.routed} · ${strings.routingFallback} ${retained}`;
            status = [status, summary].filter(Boolean).join(' · ');
        }
        message(status, !result.applicable);
        toggleBusy(false);
    }
    function renderSegments() {
        const list = field('segments');
        list.replaceChildren();
        if (!field('diagnostics').open || !state?.result) return;
        const diagnostics = state.result.diagnostics;
        const display = layoutLabel;
        const timing = document.createElement('p');
        timing.textContent = [
            [strings.snapshotTime, state.snapshotMs], [strings.workerTime, state.workerMs],
            [strings.localTime, diagnostics.localMs], [strings.packingTime, diagnostics.packingMs],
            [strings.qualityTime, diagnostics.assessmentMs], [strings.backboneTime, diagnostics.backboneMs],
            [strings.orientationTime, diagnostics.orientationMs], [strings.analysisTime, diagnostics.analysisMs],
            [strings.clusteringTime, diagnostics.clusteringMs],
        ].filter(([, value]) => Number.isFinite(value)).map(([label, value]) => `${label} ${number.format(value)} ms`).join(' · ');
        list.append(timing);
        const groups = new Map(state.topology.groups.map(group => [group.id, group.name]));
        const entries = [...state.result.strategies].sort((a, b) => Number(Boolean(b.fallback)) - Number(Boolean(a.fallback))
            || Number(Boolean(b.adaptation)) - Number(Boolean(a.adaptation)));
        const overview = document.createElement('p');
        overview.textContent = [
            `${strings.segmentsCount} ${entries.filter(entry => !entry.backbone).length}`,
            `${strings.engineFailures} ${entries.filter(entry => entry.fallback).length}`,
            `${strings.strategyAdaptations} ${entries.filter(entry => entry.adaptation).length}`,
        ].join(' · ');
        list.append(overview);
        if (diagnostics.orientation?.trials) {
            const orientation = document.createElement('p');
            orientation.textContent = `${strings.orientationTime} ${strings.layoutTrials} ${diagnostics.orientation.trials} · ${strings.layoutAccepted} ${diagnostics.orientation.accepted}`;
            list.append(orientation);
        }
        const names = new Map(state.topology.nodes.map(node => [node.id, node.name]));
        for (const region of (diagnostics.gateways || []).slice(0, 20)) {
            const line = document.createElement('p');
            line.textContent = [groups.get(region.group) || region.group, strings.boundaryNodes,
                region.ports.slice().sort((a, b) => b.weight - a.weight).slice(0, 5)
                    .map(port => names.get(port.id) || port.id).join(', ')].join(' ');
            list.append(line);
        }
        for (const region of [...diagnostics.global || []].reverse().slice(0, 20)) {
            const line = document.createElement('p');
            const backbone = region.backbone.map(item => `${names.get(item.id) || item.id} (${number.format(item.confidence * 100)}%)`);
            line.textContent = [strings.globalLayout, groups.get(region.scope) || strings.rootSegment,
                display(region.strategy), display(region.method),
                `${strings.layoutTrials} ${region.trials}`, `${strings.layoutAccepted} ${region.accepted}`,
                `${strings.boundaryNodes} ${region.ports.length}`,
                backbone.length && `${strings.backboneNodes} ${backbone.slice(0, 12).join(', ')}`].filter(Boolean).join(' · ');
            list.append(line);
        }
        for (const [index, segment] of entries.slice(0, 100).entries()) {
            const line = document.createElement('li');
            const id = groups.get(segment.scope) || segment.scope || strings.rootSegment;
            const profile = layoutLabel(segment.profile);
            line.textContent = [`${id} #${index + 1}`, profile,
                segment.confidence == null ? '' : `${number.format(segment.confidence * 100)}%`,
                `${strings.movedObjects} ${segment.nodes || 0} / ${strings.groups} ${segment.groups || 0}`,
                segment.actual && `${display(segment.planned)} → ${display(segment.actual)}`,
                Number.isFinite(segment.elapsedMs) && `${number.format(segment.elapsedMs)} ms`,
                segment.width && `${number.format(segment.width)} × ${number.format(segment.height)}`,
                display(segment.reason, strings.engineError)
            ].filter(Boolean).join(' · ');
            list.append(line);
        }
        if (entries.length > 100) list.append(document.createTextNode(`… ${number.format(entries.length - 100)}`));
    }
    function calculate() {
        if (!allowed() || job || applying) return;
        const mode = field('mode').value;
        const ids = field('scope').value === 'selected' ? selected() : null;
        if (ids && !ids.length) return;
        const settings = layoutSettings({ profile: field('profile').value, orientation: field('orientation').value });
        if (mode === 'routing' || field('orthogonal').checked) {
            settings.routing = 'orthogonal';
            settings.blockedOnly = field('blockedOnly').checked;
        }
        for (const name of ['gap', 'levelGap', 'groupGap', 'padding', 'edgeLength', 'repulsion', 'gravity', 'componentGap']) settings[name] = Number(field(name).value);
        for (const name of ['allowGroupGrowth', 'fixCore', 'avoidShapes', 'grid', 'respectTiers']) settings[name] = field(name).checked;
        resetResult();
        const snapshotStarted = performance.now();
        const snapshot = capture(field('cards').checked, mode !== 'incremental' && mode !== 'routing');
        state = { ...snapshot, mode, background: placementBounds(), snapshotMs: performance.now() - snapshotStarted };
        state.area = topologyBounds(state.topology);
        preview.present(state.topology, null, state.area);
        let worker;
        try { worker = new Worker(dialog.dataset.worker); }
        catch { message(strings.failed, true); return; }
        const workerStarted = performance.now();
        job = { worker, timer: setTimeout(() => { stopJob(); message(strings.timeout, true); }, 60000) };
        toggleBusy(true);
        message(strings.working);
        worker.onmessage = ({ data }) => {
            if (job?.worker !== worker) return;
            if (Number.isFinite(data.progress)) {
                message(strings.working + ' ' + number.format(data.progress) + '%');
                return;
            }
            stopJob();
            if (data.error || !data.candidates?.length) { message(strings.failed, true); return; }
            state.candidates = data.candidates;
            state.preferred = data.preferred;
            state.noApplicable = data.noApplicable;
            state.engineDiagnostics = data.diagnostics;
            state.report = data.report;
            state.workerMs = performance.now() - workerStarted;
            for (const [index, result] of data.candidates.entries()) {
                const title = dialog.getAttribute('data-variant-' + result.variant) || layoutLabel(result.variant);
                const option = new Option(title, String(index));
                option.dataset.applicable = String(result.applicable && (result.metrics.moved > 0 || result.diagnostics.routing?.routed > 0));
                field('variants').append(option);
            }
            const local = ids && data.preferred === 0 && data.candidates[0].variant === 'original'
                ? data.candidates.findIndex(candidate => candidate.applicable && candidate.metrics.moved > 0) : -1;
            field('variants').value = String(local >= 0 ? local : data.preferred);
            showCandidate(true);
        };
        worker.onerror = () => {
            if (job?.worker !== worker) return;
            stopJob(); message(strings.failed, true);
        };
        worker.postMessage({ topology: snapshot.topology, scope: ids ? { ids } : null, source: 'map', diagnostic: true, mode, settings, alternatives: false, reportProgress: true,
            constraints: { bounds: state.background } });
    }
    async function apply() {
        const plan = state;
        if (applying || field('before').checked || !plan?.result?.applicable || !allowed()) return;
        applying = true;
        toggleBusy(false);
        message(strings.applying);
        try {
            await enqueuePositionWrite(async () => {
                if (!active || !allowed() || capture(false).signature !== plan.signature
                    || JSON.stringify(placementBounds()) !== JSON.stringify(plan.background)) throw new Error(strings.stale);
                const original = new Map(plan.topology.nodes.map(item => [item.id, item]));
                const movement = [];
                for (const [id, after] of Object.entries(plan.result.positions)) {
                    const item = original.get(id), node = cy.getElementById(id);
                    if (!item || item.fixed || item.shape || !item.visible || !node.length || node.locked()
                        || ![after.x, after.y].every(value => Number.isFinite(value) && Math.abs(value) <= 1e7)) throw new Error(strings.conflict);
                    movement.push({ id, before: { x: item.x, y: item.y, unplaced: item.unplaced },
                        after: { ...after, unplaced: false } });
                }
                if (!movement.length && !Object.keys(plan.result.routes || {}).length && !plan.result.clearRoutes?.length) return;
                const operationId = window.crypto?.randomUUID?.() || `layout-${Date.now()}-${Math.random().toString(36).slice(2)}`;
                const routes = [];
                for (const [id, path] of Object.entries(plan.result.routes || {})) {
                    const edge = cy.getElementById(id);
                    if (!/^link_\d+$/.test(id) || !edge.length || edge.data('isCollapseProxy')
                        || edge.data('manual_route') && edge.data('manual_route').origin !== 'layout' || path.length < 3 || path.length > 18) throw new Error(strings.conflict);
                    const [source] = path, target = path.at(-1);
                    const points = path.slice(1, -1).map(point => {
                        const control = relativeControl(source, target, point);
                        const restored = controlPosition(source, target, control);
                        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)
                            || Math.hypot(restored.x - point.x, restored.y - point.y) > 1e-4) throw new Error(strings.conflict);
                        return control;
                    });
                    routes.push({ id: Number(id.slice(5)), before: edge.data('manual_route') || null, after: { mode: 'segments', origin: 'layout', points } });
                }
                for (const id of plan.result.clearRoutes || []) {
                    const edge = cy.getElementById(id);
                    const previous = edge.data('manual_route');
                    if (!/^link_\d+$/.test(id) || !edge.length || previous?.origin !== 'layout') throw new Error(strings.conflict);
                    routes.push({ id: Number(id.slice(5)), before: previous, after: null });
                }
                const record = prepareState(strings.title, movement, routes);
                rememberLocalOperation(operationId);
                beginSelfUpdate();
                try {
                    await putPosition('/api/devices/positions', { operation: 'layout', operation_id: operationId,
                        positions: movement.map(({ id, after }) => ({ id, ...after })), routes });
                    if (!active || cy.destroyed()) return;
                    cy.batch(() => {
                        for (const route of routes) {
                            const edge = cy.getElementById(`link_${route.id}`);
                            edge.removeStyle('curve-style control-point-distances control-point-weights');
                            edge.data('manual_route', route.after);
                        }
                        for (const { id, after: { x, y } } of movement) {
                            const node = cy.getElementById(id);
                            node.position({ x, y });
                            node.data('unplaced', false);
                        }
                    });
                    const moved = cy.collection(movement.map(({ id }) => cy.getElementById(id)));
                    updateGroupsForNodes(moved);
                    updateEdgeLabelsForNodes(moved);
                    updateEdgeCurves();
                    record();
                } finally { endSelfUpdate(); }
            });
            if (active && dialog.open) dialog.close();
        } catch (error) {
            if (active) message(publicErrorMessage(error, strings.failed), true);
        } finally {
            applying = false;
            if (active) toggleBusy(false);
        }
    }
    function showDialog() {
        dialog.showModal();
        preview = createPreview(field('canvas'));
        const { topology } = capture(field('cards').checked);
        preview.present(topology, null);
        resetResult();
        message('');
    }
    function updatePicker() {
        if (!picking || pickFrame) return;
        pickFrame = requestAnimationFrame(() => {
            pickFrame = 0;
            if (!picking) return;
            const count = selected().length;
            pickField('count').textContent = countText(count);
            pickField('done').disabled = !count;
        });
    }
    function endPicker(accept, reopen = true) {
        if (!picking) return;
        const previous = picking;
        if (accept && !selected().length) return;
        picking = null;
        cancelAnimationFrame(pickFrame);
        pickFrame = 0;
        picker.hidden = true;
        cy.off('select unselect add remove', 'node', updatePicker);
        if (!cy.destroyed()) {
            cy.autoungrabify(previous.autoungrabify);
            if (!accept) {
                cy.batch(() => {
                    cy.elements(':selected').unselect();
                    previous.selection.select();
                });
            }
            if (window.currentMode === 'select') setMode(previous.mode);
        }
        if (reopen && active && allowed()) {
            field('scope').value = 'selected';
            showDialog();
            field('pick').focus();
        }
    }
    function startPicker() {
        if (picking || !allowed() || job || applying) return;
        if (isLinkMode()) resetLinkMode();
        picking = { mode: window.currentMode || 'pan', selection: cy.elements(':selected'), autoungrabify: cy.autoungrabify() };
        selectionBeforePicking ??= picking.selection;
        dialog.close();
        disposePreview();
        setMode('select');
        cy.autoungrabify(true);
        picker.hidden = false;
        cy.on('select unselect add remove', 'node', updatePicker);
        updatePicker();
        pickField('cancel').focus();
    }
    async function open() {
        if (!allowed() || launching || dialog.open || applying || picking) return;
        launching = true;
        try {
            await flushPendingDragSaves();
            if (!active || !allowed()) return;
            field('scope').value = selected().length ? 'selected' : 'map';
            field('mode').value = 'full';
            showParameters();
            showDialog();
        } finally { launching = false; }
    }
    opener.addEventListener('click', open, { signal });
    field('calculate').addEventListener('click', calculate, { signal });
    field('export-diagnostics')?.addEventListener('click', () => downloadLayoutReport(state?.report), { signal });
    field('apply').addEventListener('click', apply, { signal });
    field('settings').addEventListener('change', () => { resetResult(); message(''); }, { signal });
    field('pick').addEventListener('click', startPicker, { signal });
    pickField('done').addEventListener('click', () => endPicker(true), { signal });
    pickField('cancel').addEventListener('click', () => endPicker(false), { signal });
    window.addEventListener('keydown', event => {
        if (!picking || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        endPicker(false);
    }, { capture: true, signal });
    window.addEventListener('linkvision:mode-changed', event => {
        if (picking && event.detail.mode !== 'select') endPicker(false);
    }, { signal });
    field('cancel-job').addEventListener('click', () => { stopJob(); message(strings.cancelled); }, { signal });
    field('variants').addEventListener('change', () => showCandidate(), { signal });
    field('before').addEventListener('change', () => showCandidate(), { signal });
    field('highlight').addEventListener('change', () => showCandidate(), { signal });
    field('diagnostics').addEventListener('toggle', renderSegments, { signal });
    field('fit').addEventListener('click', () => preview?.fit(), { signal });
    field('pin').addEventListener('click', () => pinSelected(false), { signal });
    field('unpin').addEventListener('click', () => pinSelected(true), { signal });
    field('close').addEventListener('click', () => dialog.close(), { signal });
    dialog.addEventListener('cancel', event => { if (applying) event.preventDefault(); }, { signal });
    dialog.addEventListener('close', () => {
        if (!dialog.open) {
            disposePreview();
            if (!picking) restoreSelection();
        }
    }, { signal });
    const permissions = () => {
        if (allowed()) return;
        endPicker(false, false);
        if (!applying && dialog.open) dialog.close();
    };
    window.addEventListener('linkvision:drag-lock-changed', permissions, { signal });
    window.addEventListener('linkvision:edit-permission-changed', permissions, { signal });
    closeLayout = () => {
        active = false;
        events.abort();
        endPicker(false, false);
        if (dialog.open) dialog.close();
        restoreSelection();
        disposePreview();
    };
}

export function cleanup() {
    closeLayout?.();
    closeLayout = null;
}

registerCleanup(cleanup);
