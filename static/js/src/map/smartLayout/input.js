export const layoutDefaults = Object.freeze({
    profile: 'auto', orientation: 'vertical', gap: 28, levelGap: 75, groupGap: 95, padding: 24,
    grid: false, allowGroupGrowth: false, fixCore: false, avoidShapes: false, respectTiers: true, routing: 'preserve',
});

export function layoutSettings(overrides = {}) {
    return { ...layoutDefaults, ...overrides };
}

/** Layout dimensions at model scale, independent of the viewport and card displacement. */
export function layoutDevice({ id, name, hostname, primaryIp, ips, type, role, icon, width, height, fontSize, ...rest }, cards = true) {
    const w = Number(width) || 54, h = Number(height) || 54;
    const font = Math.max(12, Math.round((Number(fontSize) || 11) * 11) / 10);
    const text = String(name || '');
    const ip = String(primaryIp || '');
    const textWidth = Math.max(text.length * font * 0.62, ip.length * font * 0.55);
    const labelW = Math.max(20, Math.min(24 * font, textWidth + 1.6 * font + 2));
    const lines = Math.max(1, Math.ceil(text.length * font * 0.62 / Math.max(1, labelW - 1.6 * font - 2)));
    const labelH = (0.82 + 1.25 * lines + (ip ? 1.27 : 0)) * font + 2;
    return { ...rest, id: String(id), name: text, hostname: hostname || text, primaryIp: ip,
        ips: [...new Set(ips || [])].sort(), coordinateTrusted: rest.coordinateTrusted ?? (!rest.unplaced && Number.isFinite(rest.x) && Number.isFinite(rest.y)), type: type || 'Unknown', role, icon, w, h, iconW: w, iconH: h,
        ...(cards && { label: { x: 0, y: icon ? h / 2 + 4 + labelH / 2 : 0, w: labelW, h: labelH }, labelW }) };
}

/** Stable ordering across temporary import IDs and permanent map IDs. */
export function canonicalRequest(request) {
    const topology = request.topology;
    const originals = new Map(), ids = new Map();
    const key = item => JSON.stringify([item.primaryIp || '', item.name || '', item.hostname || '', item.type || '', item.role || '']);
    const items = [...topology.nodes, ...(topology.groups || [])];
    if (items.some(item => item.id == null || String(item.id) === '') || new Set(items.map(item => String(item.id))).size !== items.length)
        throw new Error('invalid-topology');
    const byId = new Map(items.map(item => [String(item.id), item]));
    const incident = new Map(items.map(item => [String(item.id), []]));
    for (const edge of topology.edges || []) {
        const source = String(edge.source), target = String(edge.target);
        if (!byId.has(source) || !byId.has(target)) continue;
        incident.get(source).push(JSON.stringify([key(byId.get(target)), edge.sourceInterface || '', edge.targetInterface || '']));
        incident.get(target).push(JSON.stringify([key(byId.get(source)), edge.targetInterface || '', edge.sourceInterface || '']));
    }
    const signature = new Map([...incident].map(([id, peers]) => [id, peers.sort().join('|')]));
    function order(items, prefix) {
        return [...items].sort((a, b) => key(a).localeCompare(key(b), 'en')
            || signature.get(String(a.id)).localeCompare(signature.get(String(b.id)), 'en') || String(a.id).localeCompare(String(b.id), 'en'))
            .map((item, i) => {
                const id = prefix + String(i).padStart(8, '0');
                originals.set(id, String(item.id));
                ids.set(String(item.id), id);
                return { ...item, id };
            });
    }
    let nodes = order(topology.nodes, 'ule-device-'), groups = order(topology.groups || [], 'ule-group-');
    const remapParent = item => ({ ...item, parent: item.parent == null ? null : ids.get(String(item.parent)) ?? item.parent });
    nodes = nodes.map(remapParent); groups = groups.map(remapParent);
    const edges = (topology.edges || []).map((edge, i) => ({ ...edge, id: String(edge.id ?? i),
        source: ids.get(String(edge.source)) ?? String(edge.source), target: ids.get(String(edge.target)) ?? String(edge.target) }));
    const edgeKey = edge => JSON.stringify([[edge.source, edge.sourceInterface || ''], [edge.target, edge.targetInterface || '']].sort());
    const seen = new Set(), deviceIds = new Set(nodes.map(node => node.id));
    const allIds = new Set([...nodes, ...groups].map(item => item.id));
    const uniqueEdges = edges.filter(edge => {
        // Reject an ambiguous physical topology rather than silently dropping
        // a link. Distinct parallel physical links keep their own IDs.
        const endpoints = edge.collapsedProxy || edge.service ? allIds : deviceIds;
        if (seen.has(edge.id) || !endpoints.has(edge.source) || !endpoints.has(edge.target))
            throw new Error('invalid-topology');
        seen.add(edge.id);
        return true;
    });
    const canonicalEdges = uniqueEdges.sort((a, b) => edgeKey(a).localeCompare(edgeKey(b), 'en') || a.id.localeCompare(b.id, 'en'))
        .map((edge, i) => {
            const id = 'ule-link-' + String(i).padStart(8, '0');
            originals.set(id, edge.id);
            return { ...edge, id };
        });
    const mapIds = values => values?.map(id => ids.get(String(id)) ?? String(id));
    const canonical = { ...request, topology: { ...topology, nodes, groups, edges: canonicalEdges },
        ...(request.scope?.ids && { scope: { ...request.scope, ids: mapIds(request.scope.ids) } }),
        ...(request.constraints?.pinned && { constraints: { ...request.constraints, pinned: mapIds(request.constraints.pinned) } }) };
    const restore = value => {
        if (typeof value === 'string') return originals.get(value) ?? value;
        if (Array.isArray(value)) return value.map(restore);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [originals.get(k) ?? k, restore(v)]));
        return value;
    };
    return { request: canonical, restore };
}

/** A replayable diagnostic containing geometry and role hints, without addresses or names. */
export function layoutDiagnostic(request, result) {
    const hints = value => String(value || '').match(/(?:^|[^a-zа-я])(core|spine|ядро|border|gateway|router|leaf|distribution|dist|aggregation|management|mgmt|oob|access)(?=[^a-zа-я]|$)/gi)
        ?.map(token => token.replace(/^[^a-zа-я]+/i, '').toLowerCase()).join(' ') || '';
    const node = item => {
        const { id, parent, x, y, w, h, iconW, iconH, visible, fixed, shape, portal, collapsed, unplaced, coordinateTrusted, group, label, labelW, titleWidth, role } = item;
        return { id, parent, x, y, w, h, iconW, iconH, visible, fixed, shape, portal, collapsed, unplaced, coordinateTrusted, group,
            label, labelW, titleWidth, role, name: id, hostname: hints([item.name, item.hostname, item.type].join(' ')),
            primaryIp: id, type: 'Unknown' };
    };
    const edge = item => {
        const { id, source, target, speed, manual, curve, visible, enabled, service, collapsedProxy } = item;
        return { id, source, target, speed, manual, curve, visible, enabled, service, collapsedProxy };
    };
    return { version: 'spatial-experimental', request: { topology: { nodes: request.topology.nodes.map(node),
        groups: (request.topology.groups || []).map(node), edges: request.topology.edges.map(edge) },
        mode: request.mode, source: request.source, scope: request.scope, constraints: request.constraints,
        settings: request.settings, seed: request.seed ?? 42, alternatives: request.alternatives }, result };
}

export function downloadLayoutReport(report) {
    if (!report) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'linkvision-layout-diagnostics.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
