import { bodyRectangle, contains, crosses, rectangle } from './packing.js';

export function refineCrossings(graph, positions, groupBounds, limit, options) {
    // Exact local comparison is inexpensive for the same graph sizes for
    // which the reported crossing metric is exact.
    if (!graph.pairs.length || graph.pairs.length > 700) return;
    const visible = [...graph.nodes.values()].filter(item => item.visible !== false && (!item.shape || item.portal || options.avoidShapes));
    const nodes = new Map(visible.map(item => [item.id, item]));
    const lines = graph.pairs.filter(edge => nodes.has(edge.source) && nodes.has(edge.target));
    const incident = new Map(visible.map(item => [item.id, []]));
    for (const edge of lines) {
        incident.get(edge.source).push(edge);
        incident.get(edge.target).push(edge);
    }
    const current = item => positions.get(item.id) || item;
    const measure = (item, at) => {
        let intersections = 0, length = 0;
        for (const edge of incident.get(item.id)) {
            const peerId = edge.source === item.id ? edge.target : edge.source;
            const peer = nodes.get(peerId), p = current(peer);
            length += Math.hypot(at.x - p.x, at.y - p.y) * (item.parent === peer.parent ? 1 : 2);
            for (const other of lines) {
                if (other.source === item.id || other.target === item.id || other.source === peerId || other.target === peerId) continue;
                if (crosses(at, p, current(nodes.get(other.source)), current(nodes.get(other.target)))) intersections++;
            }
        }
        return { intersections, length };
    };
    const nearby = visible.filter(item => !item.fixed && !item.shape && incident.get(item.id).length > 1)
        .map(item => ({ item, count: measure(item, current(item)).intersections }))
        .filter(entry => entry.count > 0).sort((a, b) => b.count - a.count || a.item.id.localeCompare(b.item.id))
        .slice(0, 40);
    const inside = (a, b) => a.x1 < b.x2 - 1e-7 && a.x2 > b.x1 + 1e-7 && a.y1 < b.y2 - 1e-7 && a.y2 > b.y1 + 1e-7;
    for (const { item } of nearby) {
        const original = current(item);
        let chosen = original, best = measure(item, original);
        const parent = graph.groups.get(item.parent);
        const frame = parent && rectangle(groupBounds.get(parent.id) || parent);
        const ancestors = new Set();
        for (let group = parent; group; group = graph.groups.get(group.parent)) ancestors.add(group.id);
        const foreign = [...graph.groups.values()].filter(group => group.visible !== false && !ancestors.has(group.id))
            .map(group => rectangle(groupBounds.get(group.id) || group));
        const oldBox = bodyRectangle(item, original);
        const step = options.grid || Math.max(12, Math.min(42, Math.max(item.w, item.h) * 0.62));
        const free = at => {
            const box = bodyRectangle(item, at);
            return contains(frame, box) && contains(limit, box)
                && foreign.every(group => !inside(box, group) || inside(oldBox, group))
                && visible.every(peer => peer.id === item.id || !inside(box, bodyRectangle(peer, current(peer))));
        };
        for (const distance of [step, 2 * step]) {
            for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
                let x = original.x + dx * distance, y = original.y + dy * distance;
                if (options.grid) {
                    x = Math.round(x / options.grid) * options.grid;
                    y = Math.round(y / options.grid) * options.grid;
                }
                const at = { x, y };
                if (!free(at)) continue;
                const value = measure(item, at);
                if (value.intersections >= best.intersections || value.length > best.length * 1.03) continue;
                best = value;
                chosen = at;
            }
        }
        if (chosen !== original) positions.set(item.id, chosen);
    }
}
