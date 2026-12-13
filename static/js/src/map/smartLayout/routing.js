import { boxIndex, rectangle, throughRectangle } from './packing.js';

const length = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const boundsOf = (a, b, pad = 0.01) => ({
    x1: Math.min(a.x, b.x) - pad, x2: Math.max(a.x, b.x) + pad,
    y1: Math.min(a.y, b.y) - pad, y2: Math.max(a.y, b.y) + pad,
});
const idOf = (edge, index) => String(edge.id ?? index);

function simplify(points) {
    const result = [];
    for (const point of points) {
        const last = result.at(-1), previous = result.at(-2);
        if (last && !length(last, point)) continue;
        if (previous && (previous.x === last.x && last.x === point.x
            || previous.y === last.y && last.y === point.y) && length(previous, point) === length(previous, last) + length(last, point)) {
            result.pop();
        }
        result.push(point);
    }
    return result;
}

function orthogonalConflict(a, b, c, d) {
    if ((a.x === b.x) === (c.x === d.x)) {
        const vertical = a.x === b.x;
        if (vertical ? a.x !== c.x : a.y !== c.y) return 0;
        const axis = vertical ? 'y' : 'x';
        return Math.max(Math.min(a[axis], b[axis]), Math.min(c[axis], d[axis]))
            < Math.min(Math.max(a[axis], b[axis]), Math.max(c[axis], d[axis])) ? 2 : 0;
    }
    const [v, w, h, k] = a.x === b.x ? [a, b, c, d] : [c, d, a, b];
    return v.x > Math.min(h.x, k.x) && v.x < Math.max(h.x, k.x)
        && h.y > Math.min(v.y, w.y) && h.y < Math.max(v.y, w.y) ? 1 : 0;
}

export function routeDiagram(topology, graph, positions, frames, roles, { local = false } = {}) {
    const obstacles = boxIndex(), occupied = boxIndex(), routes = Object.create(null);
    const points = new Map(), parents = new Map(), connectionSets = new Map(), usedPaths = new Set();
    const metrics = { routed: 0, manual: 0, fallback: 0, crossings: 0, sharedSections: 0, totalLength: 0, bends: 0 };
    const failures = [];
    for (const item of graph.postorder.slice().reverse()) {
        parents.set(item.id, new Set(item.parent == null ? [] : [...parents.get(item.parent), item.parent]));
        if (item.visible === false) continue;
        const p = (item.group ? frames : positions).get(item.id) || item;
        if (!item.group) points.set(item.id, p);
        obstacles.insert({ ...rectangle(item.group ? p : item, p, 6), id: item.id, frame: item.group });
        if (item.label) {
            const { x, y, w, h } = item.label;
            obstacles.insert({ ...rectangle({ w, h }, { x: p.x + x, y: p.y + y }, 4), id: item.id });
        }
    }
    const edges = (topology.edges || []).map((edge, index) => ({
        ...edge, id: idOf(edge, index), source: String(edge.source), target: String(edge.target),
    })).filter(edge => edge.visible !== false && !edge.service && points.has(edge.source) && points.has(edge.target)
        && (!local || positions.has(edge.source) || positions.has(edge.target)));
    const priority = id => ['Core', 'Spine', 'Transit', 'Gateway'].includes(roles[id]?.role) ? 2 : 0;
    const importance = edge => priority(edge.source) + priority(edge.target)
        + Number(graph.nodes.get(edge.source).parent !== graph.nodes.get(edge.target).parent);
    edges.sort((a, b) => importance(b) - importance(a) || a.id.localeCompare(b.id, 'en'));
    for (const edge of edges) {
        const { id, source, target } = edge;
        if (edge.manual) { metrics.manual++; continue; }
        if (source === target) continue;
        const a = points.get(source), b = points.get(target);
        const allowed = new Set([...parents.get(source), ...parents.get(target), source, target]);
        const forbidden = box => !allowed.has(box.id);
        const pair = JSON.stringify([source, target].sort());
        const parallel = connectionSets.get(pair) || 0;
        connectionSets.set(pair, parallel + 1);
        const offset = (parallel % 2 ? 1 : -1) * Math.ceil(parallel / 2) * 12;
        const x = (a.x + b.x) / 2 + offset, y = (a.y + b.y) / 2 + offset;
        const near = obstacles.overlaps(boundsOf(a, b, Math.min(120, length(a, b) / 4 + 30)))
            .filter(forbidden).slice(0, 20);
        const xs = new Set([a.x, b.x, x]), ys = new Set([a.y, b.y, y]);
        for (const box of near) {
            xs.add(box.x1 - 4); xs.add(box.x2 + 4);
            ys.add(box.y1 - 4); ys.add(box.y2 + 4);
        }
        let best, bestCost = Infinity;
        function tryRoute(raw) {
            const path = simplify(raw);
            const key = JSON.stringify(source < target ? path : [...path].reverse());
            if (usedPaths.has(key)) return;
            let cost = Math.max(0, path.length - 2) * 18, crossings = 0, shared = 0, distance = 0;
            for (let i = 1; i < path.length; i++) {
                const p = path[i - 1], q = path[i], box = boundsOf(p, q);
                if (obstacles.overlaps(box).some(item => forbidden(item) && throughRectangle(p, q, item))) return;
                distance += length(p, q);
                if (cost + distance >= bestCost) return;
                for (const other of occupied.overlaps(box)) {
                    if (other.source === source && other.target === target || other.source === target && other.target === source) {
                        if (i === 1 || i === path.length - 1) continue;
                    }
                    const conflict = orthogonalConflict(p, q, other.p, other.q);
                    crossings += Number(conflict === 1);
                    shared += Number(conflict === 2);
                }
            }
            cost += distance + crossings * 34 + shared * 75;
            if (cost < bestCost) { best = { path, key, crossings, shared, distance }; bestCost = cost; }
        }
        for (const rail of xs) tryRoute([a, { x: rail, y: a.y }, { x: rail, y: b.y }, b]);
        for (const rail of ys) tryRoute([a, { x: a.x, y: rail }, { x: b.x, y: rail }, b]);
        const railLimit = best ? 6 : 11;
        if (!best || best.crossings || best.shared) {
            for (const mx of [...xs].slice(0, railLimit)) for (const my of [...ys].slice(0, railLimit)) {
                tryRoute([a, { x: mx, y: a.y }, { x: mx, y: my }, { x: b.x, y: my }, b]);
                tryRoute([a, { x: a.x, y: my }, { x: mx, y: my }, { x: mx, y: b.y }, b]);
            }
        }
        if (!best || (parallel && best.path.length === 2)) {
            metrics.fallback++;
            failures.push({ id, reason: best ? 'parallel-clearance' : 'no-clear-corridor' });
            continue;
        }
        routes[id] = best.path.map(({ x, y }) => ({ x, y }));
        usedPaths.add(best.key);
        metrics.routed++;
        metrics.crossings += best.crossings;
        metrics.sharedSections += best.shared;
        metrics.totalLength += best.distance;
        metrics.bends += best.path.length - 2;
        for (let i = 1; i < best.path.length; i++) {
            const p = best.path[i - 1], q = best.path[i];
            occupied.insert({ ...boundsOf(p, q), p, q, source, target });
        }
    }
    return { routes, metrics, failures };
}
