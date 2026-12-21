import { getSnmpEdgeView } from '../snmpEdgeView.js';
import { relativeControl } from '../linkGeometry.js';
import { bounds, rectangle } from './packing.js';
import { layoutDevice } from './input.js';

export function captureTopology(cy, pins, includeCards, membership = {}, engineering = false) {
    const groups = [], nodes = [], signature = [];
    const container = cy.container(), viewport = container.getBoundingClientRect();
    const cards = new Map(includeCards ? [...container.querySelectorAll('.lv-dev-label[data-node-id]:not([hidden])')]
        .map(card => [card.dataset.nodeId, card]) : []);
    const zoom = cy.zoom();
    for (const node of cy.nodes().sort((a, b) => a.id().localeCompare(b.id(), 'en'))) {
        const id = node.id(), data = node.data(), pos = node.position();
        const group = Boolean(data.isGroup), visible = node.visible(), shape = Boolean(data.isShape);
        const box = node.boundingBox({ includeLabels: shape, includeOverlays: false, includeUnderlays: false });
        const iconW = Math.max(box.w || Number(data.width) || 30, 2 * Math.abs(box.x1 - pos.x) || 0, 2 * Math.abs(box.x2 - pos.x) || 0);
        const iconH = Math.max(box.h || Number(data.height) || 30, 2 * Math.abs(box.y1 - pos.y) || 0, 2 * Math.abs(box.y2 - pos.y) || 0);
        const locked = node.locked(), fixed = locked || pins.has(id);
        const item = { id, ...pos, w: iconW, h: iconH, iconW, iconH, group, shape, visible, fixed,
            collapsed: Boolean(data.collapsed), portal: data.shape_type === 'map_link',
            parent: node.parent()[0]?.id() ?? null, name: String(data.name || data.label || ''), type: data.type,
            role: data.role, hostname: data.hostname || data.name, primaryIp: data.primary_ip || data.ip, ips: data.ips || [], icon: data.iconUrl, color: data.color, layers: membership.nodes?.get(Number(id)) || [],
            unplaced: data.unplaced === true, coordinateTrusted: data.unplaced !== true && Number.isFinite(pos.x) && Number.isFinite(pos.y) };
        if (group) {
            item.titleWidth = Math.max(1, item.name.length * 6 + 24);
            groups.push(item);
        } else {
            if (engineering && !shape) {
                Object.assign(item, layoutDevice({ ...item, width: data.width, height: data.height, fontSize: data.fontSize }, includeCards));
            } else if (includeCards && !shape && visible) {
                const card = cards.get(id);
                const rect = card && !card.closest('[hidden], .lv-labels--off') && card.getBoundingClientRect();
                if (rect?.width > 0 && rect.height > 0 && getComputedStyle(card).visibility === 'visible') {
                    const rendered = node.renderedPosition();
                    const x = (rect.left - viewport.left + rect.width / 2 - rendered.x) / zoom;
                    const y = (rect.top - viewport.top + rect.height / 2 - rendered.y) / zoom;
                    item.label = { x, y, w: rect.width / zoom, h: rect.height / zoom };
                    item.labelW = item.label.w;
                }
            }
            nodes.push(item);
        }
        signature.push([id, item.parent, pos.x, pos.y, iconW, iconH, visible, fixed, item.collapsed, item.unplaced, data.name || data.label || '', data.role, data.type, data.hostname, data.primary_ip, item.layers]);
    }
    const edges = cy.edges().sort((a, b) => a.id().localeCompare(b.id(), 'en')).map(edge => {
        const d = edge.data(), snmp = getSnmpEdgeView(edge);
        const source = edge.source().position(), target = edge.target().position();
        const controls = edge.visible() && !edge.isLoop() && Math.hypot(source.x - target.x, source.y - target.y) >= 0.001
            ? edge.controlPoints() : null;
        const details = {
            id: edge.id(), source: edge.source().id(), target: edge.target().id(),
            visible: edge.visible(), collapsedProxy: Boolean(d.isCollapseProxy), manual: d.manual_route || null,
            curve: controls?.map(point => relativeControl(source, target, point)),
            sourceInterface: d.source_interface || d.srcIface || '', targetInterface: d.target_interface || d.tgtIface || '',
            speed: d.layout_speed_bps || d.speed_bps || Math.max(0, ...(snmp?.sides?.map(side => Number(side.speed_bps) || 0) || [])),
            enabled: d.enabled !== false, style: d.style, color: d.color, width: d.width,
            label: d.label, layers: membership.edges?.get(Number(edge.id().replace(/^link_/, ''))) || [],
        };
        signature.push([details.id, details.source, details.target, details.visible, details.manual, details.enabled, details.sourceInterface, details.targetInterface, d.layout_speed_bps, details.layers]);
        return details;
    }).filter(edge => edge.visible);
    return { topology: { groups, nodes, edges, labelScale: zoom }, signature: JSON.stringify(signature) };
}

export function topologyBounds(topology, result, scope) {
    const included = scope && new Set(scope);
    const groups = topology.groups.filter(item => item.visible && (!included || included.has(item.id)))
        .map(item => rectangle(result?.groupBounds?.[item.id] || item));
    const devices = topology.nodes.filter(item => item.visible && (!included || included.has(item.id))).flatMap(item => {
        const point = result?.positions?.[item.id] || item;
        const w = item.iconW || item.w, h = item.iconH || item.h;
        const body = rectangle({ w, h }, point);
        const labelW = item.label?.w || item.labelW;
        if (!labelW || (item.shape && !item.portal)) return [body];
        return [body, rectangle({ w: labelW, h: item.label?.h || 16 }, {
            x: point.x + (item.label?.x || 0), y: point.y + (item.label?.y ?? h / 2 + 12),
        })];
    });
    const routePoints = (included ? topology.edges.filter(edge => included.has(edge.source) && included.has(edge.target))
        .flatMap(edge => result?.routes?.[edge.id] || []) : Object.values(result?.routes || {}).flat())
        .map(point => rectangle({ w: 0, h: 0 }, point));
    return bounds([...groups, ...devices, ...routePoints], 36);
}
