const validSpeed = n => Number.isFinite(n) && n > 0 && n !== 4294967295;
const down = new Set(['down','administratively_down','lower_layer_down','not_present']);
const up = new Set(['up','degraded']);

export function device(node) {
    const d = node.data();
    if (d.isGroup || d.isShape || d.target_map_id != null) return null;
    const enabled = d.monitoring_enabled;
    const status = [false,'false'].includes(enabled) ? 'disabled'
        : [true,'true'].includes(enabled) ? d.status || 'unknown' : 'unknown';
    return {id:node.id(), name:d.name || d.hostname || node.id(), ip:d.ip || d.primary_ip,

        ips:Array.isArray(d.ips) ? d.ips.map(item=>typeof item==='string' ? item : item?.ip_address).filter(Boolean) : [], type:d.type, groups:node.ancestors().map(g=>g.id()), enabled, status,
        problem:['partial','down'].includes(status)};
}

export function physical(edge, read) {
    const d = edge.data();
    if (d.isCollapseProxy || d.source === d.target) return null;
    const {sides = [], bindings = {}} = read?.(edge.id()) || {};
    function port(side, name) {
        const binding = bindings[side];
        const sample = sides.find(item=>item.side === side);
        const state = d.enabled===false || binding?.enabled===false ? 'disabled' : sample?.state || 'unknown';
        const live = up.has(state);
        return {
            name:binding?.name || name || null, id:binding?.interface_id, state,
            enabled:binding?.enabled,
            observed:live ? sample.observed_at : null, speed:live && validSpeed(sample.speed_bps) ? sample.speed_bps : null,
            tx:live && Number.isFinite(sample.tx_bps) && sample.tx_bps>=0 ? sample.tx_bps : null,
            rx:live && Number.isFinite(sample.rx_bps) && sample.rx_bps>=0 ? sample.rx_bps : null,
            lag:sample?.lag?.members?.map(member=>member.id),
            degraded:live && sample.lag?.degraded === true
        };
    }
    const a = port('source', d.noSourcePort ? null : d.srcIface);
    const b = port('target', d.noTargetPort ? null : d.tgtIface);
    const speeds = [a.speed,b.speed].filter(validSpeed);
    const nominal = d.layout_speed_bps;
    return {id:edge.id(), source:d.source, target:d.target, a,b, enabled:d.enabled, nominal,
        speed:speeds.length ? Math.min(...speeds) : validSpeed(nominal) ? nominal : null,
        origin:speeds.length ? 'SNMP' : validSpeed(nominal) ? 'map' : null};
}

export function snapshot(cy, read, version, options) {
    const nodes = cy.nodes().map(device).filter(Boolean);
    const ids = new Set(nodes.map(n=>n.id));
    const edges = cy.edges().map(edge=>physical(edge,read))
        .filter(e=>e && ids.has(e.source) && ids.has(e.target));
    return {nodes,edges,version,options,at:Date.now()};
}

export function direction(edge, from) {
    const forward = from === edge.source;
    const {id,speed,a,b} = edge;
    const [out,into,to] = forward ? [a,b,edge.target] : [b,a,edge.source];
    const failed = down.has(a.state) || down.has(b.state);
    const stale = a.state === 'stale' || b.state === 'stale';
    const rates = [out.tx, into.rx].filter(n=>Number.isFinite(n) && n>=0);
    // TX and the peer's RX observe the same stream. Never add them.
    const traffic = !failed && rates.length ? Math.max(...rates) : null;
    const measured = validSpeed(speed) && traffic != null;
    const times = [a,b].filter(p=>up.has(p.state)).map(p=>p.observed).filter(Number.isFinite);
    return {id,from,to,forward,out,into,speed,origin:edge.origin,traffic,failed,stale,
        problem:failed || a.degraded || b.degraded || [a,b].some(p=>p.state==='degraded'),
        unknown:!measured || !up.has(a.state) || !up.has(b.state),
        observed:times.length ? Math.min(...times) : null,
        free:measured ? Math.max(0,speed-traffic) : null,
        load:measured ? traffic/speed*100 : null,
        weight:edge.weight};
}

export function describe(steps, nodes) {
    const devices = [steps[0].from,...steps.map(s=>s.to)].map(id=>nodes.get(id));
    const result = {steps, devices, hops:steps.length, bottlenecks:{},
        issues:steps.filter(s=>s.problem).length, problems:devices.filter(n=>n.problem).length,
        unknown:steps.filter(s=>s.unknown).length, staleCount:steps.filter(s=>s.stale).length};
    for (const key of ['speed','free','load','observed']) {
        const values = steps.map(s=>s[key]);
        const value = values.some(v=>!Number.isFinite(v)) ? null : key==='load' ? Math.max(...values) : Math.min(...values);
        result[key] = value;
        if (key==='observed') continue;
        const measured = values.filter(Number.isFinite);
        const extreme = key==='load' ? Math.max(...measured) : Math.min(...measured);
        result.bottlenecks[key] = steps.filter(s=>s[key]===extreme).map(s=>s.id);
    }
    return result;
}

export function overlap(path, others) {
    const transit = p=>p.devices.slice(1,-1).map(n=>n.id);
    const links = p=>p.steps.map(s=>s.id);
    const shared = ids=>{
        const used = new Set(others.flatMap(ids));
        return ids(path).filter(id=>used.has(id));
    };
    return {nodes:shared(transit),edges:shared(links)};
}
