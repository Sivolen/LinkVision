import { visibleLinkName } from './linkLabelText.js';
import { rateLabel } from '../modal/snmpPresentation.js';
import { getSnmpEdgeView, setSnmpEdgeView } from './snmpEdgeView.js';

// Temporary metrics stay outside saved element data.
const colors = {
    normal: {light:'#15803d',dark:'#4ade80'},
    warning: {light:'#a16207',dark:'#facc15'},
    critical: {light:'#dc2626',dark:'#fb7185'},
    down: {light:'#9f1239',dark:'#fda4af'},
    unknown: {light:'#89919c',dark:'#8993a2'},
};
const downStates = new Set(['down','administratively_down','lower_layer_down','not_present']);
const unavailable = new Set(['stale','snmp_unreachable','monitoring_disabled','unsupported','initializing','unknown','no_data']);

export function utilizationView(endpoints, metrics, thresholds, now = Date.now()/1000) {
    const sides = Object.entries(endpoints || {}).filter(([,side]) => side.enabled).map(([name,side]) => {
        const value = {...(metrics.get(side.interface_id) || {state:'initializing'})};
        if (!Number.isFinite(value.observed_at)) value.state = 'initializing';
        else if (now-value.observed_at > thresholds.stale_seconds) value.state='stale';
        if (unavailable.has(value.state)) {
            value.rx_bps = null; value.tx_bps = null; value.utilization = null;
        }
        return {...value,side:name,interface_name:side.name};
    });
    if (!sides.length) return null;
    const down = sides.find(side => downStates.has(side.state));
    const live = sides.filter(side => !unavailable.has(side.state));
    const ranked = live.slice().sort((a,b) => (b.utilization ?? -1)-(a.utilization ?? -1));
    const chosen = down || ranked[0] || sides[0];
    const degraded = live.some(side => side.state === 'degraded' || side.lag?.degraded === true);
    const valid = !unavailable.has(chosen.state);
    // Keep traffic on one stable endpoint; color still reflects the worst side.
    const traffic = live.find(side=>side.side==='source') || live[0] || sides[0];
    const trafficValid=!unavailable.has(traffic.state) && !down;
    const utilization = valid && Number.isFinite(chosen.utilization) ? chosen.utilization : null;
    const level = down ? 'down' : utilization !== null && utilization >= thresholds.critical_percent ? 'critical'
        : degraded ? 'warning' : utilization === null ? 'unknown'
        : utilization >= thresholds.warning_percent ? 'warning' : 'normal';
    return {state:down ? chosen.state : degraded ? 'degraded' : chosen.state,level,color:colors[level],utilization,
        rx_bps:trafficValid ? (traffic.side==='target' ? traffic.tx_bps : traffic.rx_bps) : null,
        tx_bps:trafficValid ? (traffic.side==='target' ? traffic.rx_bps : traffic.tx_bps) : null,
        statistics_side:traffic.side,statistics_interface:traffic.interface_name,
        sides};
}

export function initLinkUtilization(cy,mapId,analysis) {
    const toggle = document.getElementById('linkUtilizationToggle');
    const labels = document.getElementById('linkUtilizationLabels');
    const status = document.getElementById('linkUtilizationStatus');
    if (!toggle || !labels || !status) return () => {};
    let enabled = false;
    let analyzing = false;
    const listening = () => enabled || analyzing;
    let disposed = false;
    let requestId = 0;
    let refreshTimer = null;
    let drawFrame = null;
    let staleTimer = null;
    const metrics = new Map();
    const expirations = new Map();
    const links = new Map();
    const byInterface = new Map();
    const dirty = new Set();
    let thresholds = {warning_percent:60,critical_percent:85,stale_seconds:180};
    const en = document.documentElement.lang.startsWith('en');
    const text = (ru,english) => en ? english : ru;
    const storageKey=`linkvision:link-utilization:${window.currentUserId ?? 'anonymous'}:${mapId}`;
    const labelModes=new Set(['traffic','percent','state','none']);
    let saved={};
    try {saved=JSON.parse(localStorage.getItem(storageKey) || '{}') || {};} catch { /* Optional display preference. */ }
    if(labelModes.has(saved.labels))labels.value=saved.labels;
    const fitLabelControl=()=>{
        const captions={traffic:'TX / RX',percent:'%',state:text('Состояние','State'),none:text('Без подписей','No labels')};
        const caption=labels.selectedOptions?.[0]?.textContent || captions[labels.value] || '';
        labels.style.width=`calc(${Array.from(caption.trim()).length}ch + 34px)`;
    };
    fitLabelControl();
    const remember=()=>{
        try {localStorage.setItem(storageKey,JSON.stringify({enabled,labels:labels.value}));} catch { /* Keep controls usable without storage. */ }
    };
    const setStatus=message=>{
        status.textContent=message;
        toggle.title=text('Загрузка соединений','Link utilization')+(message?'\n'+message:'');
    };
    const updateStatus=()=>{
        if(!enabled)return;
        let count=0;
        for(const endpoints of links.values())if(Object.values(endpoints).some(side=>side.enabled))count++;
        setStatus(count?`${text('Связей с мониторингом','Monitored links')}: ${count}`:text('Нет связей с включённым SNMP-мониторингом. Включите его в карточке связи.','No links have SNMP monitoring enabled. Enable it in the link editor.'));
    };
    const numberFormatter = new Intl.NumberFormat(undefined,{maximumFractionDigits:1});
    const number = value => numberFormatter.format(value);
    const rate = value => rateLabel(value,text);
    const stateLabel = state => ({up:'UP',down:'DOWN',degraded:text('LAG деградировал','LAG degraded'),administratively_down:text('Выключен','Admin down'),
        lower_layer_down:text('Нижний уровень DOWN','Lower layer down'),stale:text('Устарело','Stale'),
        initializing:text('Ожидание','Initializing'),snmp_unreachable:text('SNMP недоступен','SNMP unreachable'),
        monitoring_disabled:text('Отключено','Disabled'),unsupported:'N/A',unknown:'N/A',dormant:'Dormant'})[state] || state;
    const tooltip = document.createElement('div');
    tooltip.className = 'snmp-map-tooltip';
    tooltip.id = `${cy.container().id || 'cy'}-link-tooltip`;
    tooltip.hidden = true;
    tooltip.setAttribute('role','tooltip');
    cy.container().append(tooltip);
    let tooltipAnchor = null;
    const edgeView = edge => {
        const ids = edge.data('isCollapseProxy') ? edge.data('originalEdgeIds') || [] : [edge.id()];
        const views = ids.filter(id => cy.getElementById(id).data('enabled') !== false).map(id => {const view=utilizationView(links.get(String(id).replace(/^link_/,'')),metrics,thresholds);return view?{...view,statistics_edge_id:id}:null;}).filter(Boolean);
        const severity = {normal:0,unknown:1,warning:2,critical:3,down:4};
        return views.sort((a,b) => severity[b.level]-severity[a.level] || (b.utilization ?? -1)-(a.utilization ?? -1))[0] || null;
    };
    const draw = edge => {
        const view = enabled && edge.data('enabled') !== false ? edgeView(edge) : null;
        const previous = getSnmpEdgeView(edge);
        if (!view) {
            if (!previous) return;
            setSnmpEdgeView(edge, null);
            edge.updateStyle();
            return {edge, previous};
        }
        const label = nativeLabel(visibleLinkName(edge), view);
        const native = !edge.hasClass('lv-html-link-label');
        if (previous?.color === view.color && previous.label === label
            && previous.statistics_interface === view.statistics_interface
            && previous.state === view.state
            && previous.rx_bps === view.rx_bps && previous.tx_bps === view.tx_bps
            && previous.utilization === view.utilization) return;
        setSnmpEdgeView(edge, { ...view, label });
        if (previous?.color !== view.color || (native && previous.label !== label)) edge.updateStyle();
        return {edge, previous};
    };
    function nativeLabel(base, view) {
        const mode = labels.value;
        let detail;
        if (mode === 'state' || (['traffic','percent'].includes(mode) && downStates.has(view.state))) {
            detail = stateLabel(view.state);
        } else if (mode === 'percent') {
            const value = view.utilization;
            detail = value === null ? 'N/A' : value > 0 && value < 0.1 ? '<0.1 %' : `${number(value)} %`;
        } else if (mode === 'traffic') {
            detail = view.rx_bps == null && view.tx_bps == null
                ? text('Нет данных','No data') : `TX ${rate(view.tx_bps)} · RX ${rate(view.rx_bps)}`;
        } else return base;
        return base ? `${base}${mode === 'traffic' ? '\n' : ' · '}${detail}` : detail;
    }
    const drawDirty = () => {
        drawFrame = null;
        if (!listening() || disposed || cy.destroyed()) return;
        if (analyzing) analysis.changed?.(dirty);
        if (!enabled) {
            dirty.clear();
            return;
        }
        const changes = [];
        const update = edge => {
            const change = draw(edge);
            if (change) changes.push(change);
        };
        cy.batch(() => {
            for (const id of dirty) {
                const edge = cy.getElementById(id);
                if (edge.isEdge()) update(edge);
            }
            // Proxies represent multiple links; compute their worst current state.
            cy.edges('[?isCollapseProxy]').forEach(update);
        });
        dirty.clear();
        if (changes.length) cy.emit('snmp:display-changed', [changes]);
    };
    const schedule = ids => {
        for (const id of ids) dirty.add(id);
        if (listening() && dirty.size && drawFrame === null) drawFrame = requestAnimationFrame(drawDirty);
    };
    const redrawAll = () => schedule(cy.edges().map(edge=>edge.id()));
    const expireMetrics = () => {
        const now = Date.now() / 1000;
        const affected = new Set();
        for (const [id, expires] of expirations) {
            if (expires >= now) continue;
            expirations.delete(id);
            for (const edgeId of byInterface.get(id) || []) affected.add(edgeId);
        }
        if (affected.size) schedule(affected);
    };
    const trackExpiration = (id, value) => {
        if (byInterface.has(id) && Number.isFinite(value.observed_at)) {
            expirations.set(id, value.observed_at + thresholds.stale_seconds);
        }
    };
    const refresh = async () => {
        if (!listening() || disposed) return;
        const token = ++requestId;
        try {
            setStatus(text('Загрузка показаний…','Loading metrics…'));
            const response = await fetch(`/api/map/${mapId}/snmp`);
            if (!response.ok) throw new Error();
            const snapshot = await response.json();
            if (disposed || !listening() || token!==requestId) return;
            links.clear(); byInterface.clear();
            for (const link of snapshot.links) {
                links.set(String(link.id),link.endpoints);
                for (const side of Object.values(link.endpoints)) {
                    if (!byInterface.has(side.interface_id)) byInterface.set(side.interface_id,new Set());
                    byInterface.get(side.interface_id).add(`link_${link.id}`);
                }
            }
            for (const item of snapshot.interfaces) {
                const old = metrics.get(item.interface_id);
                if (!old || (item.metrics.observed_at || 0)>=(old.observed_at || 0)) metrics.set(item.interface_id,item.metrics);
            }
            for (const id of metrics.keys()) if (!byInterface.has(id)) metrics.delete(id);
            thresholds = {warning_percent:snapshot.warning_percent,critical_percent:snapshot.critical_percent,stale_seconds:snapshot.stale_seconds};
            expirations.clear();
            for (const [id, value] of metrics) trackExpiration(id, value);
            updateStatus();
            redrawAll();
        } catch(error) {
            if (!disposed && enabled && token===requestId) setStatus(text('Не удалось получить SNMP-метрики','Could not load SNMP metrics'));
        }
    };
    const update = payload => {
        if (!listening() || Number(payload.map_id)!==Number(mapId)) return;
        const affected = new Set();
        for (const item of payload.interfaces || []) {
            const old = metrics.get(item.interface_id);
            if (old && (old.observed_at || 0)>(item.metrics.observed_at || 0)) continue;
            metrics.set(item.interface_id,item.metrics);
            trackExpiration(item.interface_id, item.metrics);
            for (const id of byInterface.get(item.interface_id) || []) affected.add(id);
        }
        schedule(affected);
    };
    const queueRefresh = () => {
        clearTimeout(refreshTimer);
        if (listening()) refreshTimer=setTimeout(refresh,100);
    };
    const onBindings = payload => { if (Number(payload.map_id) === Number(mapId)) queueRefresh(); };
    const monitor = () => {
        if (listening()) {
            staleTimer=setInterval(expireMetrics,5000);
            return refresh();
        }
        ++requestId;
        clearInterval(staleTimer);
        clearTimeout(refreshTimer);
        metrics.clear();
        expirations.clear();
        links.clear();
        byInterface.clear();
        dirty.clear();
    };
    if (analysis) {
        analysis.open = () => {
            analyzing = true;
            if (!enabled) return monitor();
        };
        analysis.close = () => {
            analyzing = false;
            if (!enabled) monitor();
        };
        analysis.read = id => {
            const bindings = links.get(id.replace(/^link_/, ''));
            return {bindings, sides:utilizationView(bindings,metrics,thresholds)?.sides};
        };
    }
    const setEnabled = (value,persist=true) => {
        const changed=enabled!==value;
        enabled=value;
        toggle.classList.toggle('active',enabled);
        toggle.setAttribute('aria-pressed',String(enabled));
        labels.hidden=true;
        if(persist)remember();
        if(!changed)return;
        setStatus('');
        if (!analyzing) monitor();
        if (enabled && analyzing) redrawAll();
        if (!enabled) {
            hideTooltip();
            cy.batch(()=>cy.edges().forEach(draw));
            cy.emit('snmp:display-changed');
        }
    };
    const onToggle=()=>setEnabled(!enabled);
    const onLabels=()=>{fitLabelControl();remember();redrawAll();};
    const onEdge = event => {
        if (!enabled || !event.target.isEdge?.()) return;
        schedule([event.target.id()]);
    };
    const hideTooltip = () => {
        tooltipAnchor?.removeAttribute('aria-describedby');
        tooltipAnchor = null;
        tooltip.hidden = true;
    };
    const showTooltip = (edge, pointer, position, anchor = null) => {
        const view = enabled ? edgeView(edge) : null;
        if (!view && !anchor) return;

        const original = view ? cy.getElementById(view.statistics_edge_id) : edge;
        const source = original.source(), target = original.target();
        const deviceName = node => node.data('name') || node.id();
        const endpoint = (node, port) => [deviceName(node), port].filter(Boolean).join(' · ');
        const endpoints = `${endpoint(source, original.data('srcIface'))}\n↔ ${endpoint(target, original.data('tgtIface'))}`;
        if (tooltipAnchor && tooltipAnchor !== anchor) tooltipAnchor.removeAttribute('aria-describedby');
        tooltipAnchor = anchor;
        const caption = anchor && visibleLinkName(edge);
        tooltip.textContent = caption && (edge.data('display_name') || edge.data('source_display_name') || edge.data('target_display_name'))
            ? `${caption}\n${endpoints}` : endpoints;
        if (view) {
            const origin = view.statistics_side === 'target' ? target : source;
            const heading = `${text('TX / RX относительно','TX / RX relative to')}: ${deviceName(source)}\n${text('Источник данных','Statistics source')}: ${deviceName(origin)} · ${view.statistics_interface || 'N/A'}`;
            const sides = view.sides.map(side => `${side.interface_name || side.side} · ${stateLabel(side.state)}\nRX ${rate(side.rx_bps)} · TX ${rate(side.tx_bps)} · ${Number.isFinite(side.utilization)?number(side.utilization)+' %':'N/A'}\n${side.last_success?new Date(side.last_success*1000).toLocaleString():text('Нет успешных опросов','No successful polls')}`);
            tooltip.textContent += `\n\n${heading}\n\n${sides.join('\n\n')}`;
        }

        const rect = cy.container().getBoundingClientRect();
        const anchorRect = anchor?.getBoundingClientRect();
        const x = (pointer?.clientX ?? anchorRect?.left ?? (rect.left + (position?.x ?? 20))) - rect.left;
        const y = (pointer?.clientY ?? anchorRect?.bottom ?? (rect.top + (position?.y ?? 20))) - rect.top;
        tooltip.hidden = false;
        const width = tooltip.offsetWidth, height = tooltip.offsetHeight;
        const top = y + 12 + height <= rect.height - 8 ? y + 12 : (anchorRect ? anchorRect.top - rect.top : y) - height - 12;
        tooltip.style.left = `${Math.max(8, Math.min(x + 12, rect.width - width - 8))}px`;
        tooltip.style.top = `${Math.max(8, top)}px`;
        anchor?.setAttribute('aria-describedby', tooltip.id);
    };
    const onHover = event => {
        if (!tooltipAnchor) showTooltip(event.target, event.originalEvent, event.renderedPosition);
    };
    const onCanvasLeave = () => { if (!tooltipAnchor) hideTooltip(); };
    const onLabelShow = (_event, edge, anchor, pointer) => showTooltip(edge, pointer, null, anchor);
    const onLabelHide = (_event, anchor) => { if (anchor === tooltipAnchor) hideTooltip(); };
    toggle.addEventListener('click',onToggle);
    labels.addEventListener('change',onLabels);
    cy.on('add data','edge',onEdge);
    cy.on('mouseover','edge',onHover);
    cy.on('mouseout',onCanvasLeave);
    cy.on('pan zoom',hideTooltip);
    cy.on('linklabel:show',onLabelShow);
    cy.on('linklabel:hide',onLabelHide);
    cy.on('remove','edge',queueRefresh);
    const socket=window.socket;
    socket?.on('snmp_metrics',update);
    socket?.on('snmp_bindings_updated',onBindings);
    socket?.on('connect',queueRefresh);
    setEnabled(saved.enabled===true,false);
    return () => {
        analyzing=false;
        if (enabled) setEnabled(false,false);
        disposed=true;
        ++requestId;
        clearTimeout(refreshTimer); clearInterval(staleTimer);
        if (drawFrame!==null) cancelAnimationFrame(drawFrame);
        toggle.removeEventListener('click',onToggle);
        labels.removeEventListener('change',onLabels);
        cy.off('add data','edge',onEdge);
        cy.off('mouseover','edge',onHover);
        cy.off('mouseout',onCanvasLeave);
        cy.off('pan zoom',hideTooltip);
        cy.off('linklabel:show',onLabelShow);
        cy.off('linklabel:hide',onLabelHide);
        cy.off('remove','edge',queueRefresh);
        socket?.off('snmp_metrics',update);
        socket?.off('snmp_bindings_updated',onBindings);
        socket?.off('connect',queueRefresh);
        hideTooltip();
        tooltip.remove();
    };
}
