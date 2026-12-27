import { boxIndex, crosses, rectangle, routeSegments, throughRectangle, score } from './packing.js';

export function routeGeometry(topology, graph, positions, frames, routes, scope) {
    const edges = (topology.edges || []).flatMap((edge, index) => {
        const source = String(edge.source), target = String(edge.target);
        if (edge.visible === false || edge.service || edge.collapsedProxy || source === target) return [];
        const route = edge.manual?.points?.length ? edge.manual
            : edge.curve?.length ? { mode: 'bezier', points: edge.curve } : undefined;
        return [{ id: idOf(edge, index), source, target, route }];
    });
    return {
        before: score(graph, new Map(), undefined, undefined, scope, { edges }),
        after: score(graph, positions, frames, undefined, scope, { edges, routes }),
    };
}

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

function searchRails(a, b, xRails, yRails, segmentCost) {
    // Coordinates come from obstacle boundaries and candidate lanes. Build
    // neighbours lazily and retain the incoming axis to price each bend.
    const xs = [...xRails].sort((a, b) => a - b);
    const ys = [...yRails].sort((a, b) => a - b);
    const start = { x: xs.indexOf(a.x), y: ys.indexOf(a.y), axis: '', cost: 0, priority: length(a, b) };
    const open = [start], visited = new Map();
    const key = ({ x, y, axis }) => (y * xs.length + x) * 3 + (axis === 'x' ? 1 : axis === 'y' ? 2 : 0);
    visited.set(key(start), 0);
    for (let expanded = 0; open.length && expanded < 300; expanded++) {
        let index = 0;
        for (let i = 1; i < open.length; i++) if (open[i].priority < open[index].priority) index = i;
        const [step] = open.splice(index, 1);
        if (step.cost !== visited.get(key(step))) continue;
        const p = { x: xs[step.x], y: ys[step.y] };
        if (p.x === b.x && p.y === b.y) {
            const path = [];
            for (let entry = step; entry; entry = entry.previous) path.push({ x: xs[entry.x], y: ys[entry.y] });
            return path.reverse();
        }
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
            const x = step.x + dx, y = step.y + dy, axis = dx ? 'x' : 'y';
            if (x < 0 || y < 0 || x >= xs.length || y >= ys.length) continue;
            const q = { x: xs[x], y: ys[y] };
            const cost = step.cost + segmentCost(p, q) + (step.axis && step.axis !== axis ? 18 : 0);
            const next = { x, y, axis, cost, priority: cost + length(q, b), previous: step };
            const id = key(next);
            if (cost >= (visited.get(id) ?? Infinity)) continue;
            visited.set(id, cost);
            open.push(next);
        }
    }
    return null;
}

export function routeDiagram(topology, graph, positions, frames, roles, { local = false, reroute = false, selected, segmentBounds = [], blockedOnly = false } = {}) {
    const obstacles = boxIndex(), occupied = boxIndex(), routes = Object.create(null);
    const points = new Map(), parents = new Map(), connectionSets = new Map(), usedPaths = new Set();
    const metrics = { routed: 0, manual: 0, fallback: 0, preserved: 0, crossings: 0, sharedSections: 0, totalLength: 0, bends: 0 };
    const failures = [], preserved = [];
    let railSearches = 0;
    for (const item of graph.postorder.slice().reverse()) {
        parents.set(item.id, new Set(item.parent == null ? [] : [...parents.get(item.parent), item.parent]));
        if (item.visible === false) continue;
        const p = (item.group ? frames : positions).get(item.id) || item;
        if (!item.group) points.set(item.id, p);
        obstacles.insert({ ...rectangle(item.group ? p : item, p, 6), id: item.id, frame: item.group });
        if (item.label) {
            const { x, y, w, h } = item.label;
            const label = rectangle({ w, h }, { x: p.x + x, y: p.y + y }, 4);
            // A separate card under the icon also blocks the first and last
            // leg of its own links. A centred label must allow the link out.
            const detached = p.x < label.x1 || p.x > label.x2 || p.y < label.y1 || p.y > label.y2;
            obstacles.insert({ ...label, id: item.id, detached });
        }
    }
    for (const region of segmentBounds) obstacles.insert({ ...region.box, members: new Set(region.members), segment: true });
    const edges = (topology.edges || []).map((edge, index) => ({
        ...edge, id: idOf(edge, index), source: String(edge.source), target: String(edge.target),
    })).filter(edge => edge.visible !== false && !edge.service && !edge.collapsedProxy && points.has(edge.source) && points.has(edge.target)
        && (!local || edge.manual || positions.has(edge.source) || positions.has(edge.target)));
    const editable = edge => (!edge.manual || reroute && edge.manual.origin === 'layout')
        && (!selected || selected.has(edge.source) || selected.has(edge.target));
    const existingRoute = edge => edge.manual || (edge.curve?.length ? { mode: 'bezier', points: edge.curve } : null);
    const priority = id => ['Core', 'Spine', 'Transit', 'Gateway'].includes(roles[id]?.role) ? 2 : 0;
    const importance = edge => priority(edge.source) + priority(edge.target)
        + Number(graph.nodes.get(edge.source).parent !== graph.nodes.get(edge.target).parent);
    edges.sort((a, b) => importance(b) - importance(a) || a.id.localeCompare(b.id, 'en'));
    for (const edge of edges) {
        const { source, target } = edge;
        if (editable(edge) || source === target) continue;
        if (edge.manual) metrics.manual++;
        else metrics.preserved++;
        for (const [p, q] of routeSegments(points.get(source), points.get(target), existingRoute(edge))) {
            occupied.insert({ ...boundsOf(p, q), p, q, source, target });
        }
    }
    // Unprocessed links still have geometry. Include them in the acceptance
    // test; otherwise a route can improve on the links processed so far
    // while cutting through a clear local fanout later in the sequence.
    const pending = new Map(), pendingSegments = boxIndex();
    for (const edge of edges) {
        if (!editable(edge) || edge.source === edge.target) continue;
        const path = routeSegments(points.get(edge.source), points.get(edge.target), existingRoute(edge));
        pending.set(edge.id, path);
        for (const [p, q] of path) pendingSegments.insert({ ...boundsOf(p, q), p, q, id: edge.id });
    }
    function pendingConflicts(path) {
        const conflicts = new Set();
        for (const [p, q] of path) {
            for (const other of pendingSegments.overlaps(boundsOf(p, q))) {
                if (!pending.has(other.id)) continue;
                if (crosses(p, q, other.p, other.q)
                    || (p.x === q.x || p.y === q.y) && (other.p.x === other.q.x || other.p.y === other.q.y)
                        && orthogonalConflict(p, q, other.p, other.q) === 2) conflicts.add(other.id);
            }
        }
        return conflicts.size;
    }
    for (const edge of edges) {
        const { id, source, target } = edge;
        if (!editable(edge) || source === target) continue;
        const existing = pending.get(id);
        pending.delete(id);
        const a = points.get(source), b = points.get(target);
        const allowed = new Set([...parents.get(source), ...parents.get(target), source, target]);
        const forbidden = box => box.segment ? !box.members.has(source) && !box.members.has(target)
            : box.detached || !allowed.has(box.id);
        const reserveExisting = () => {
            for (const [p, q] of existing) occupied.insert({ ...boundsOf(p, q), p, q, source, target });
        };
        const existingBlocked = existing.some(([p, q]) => obstacles.overlaps(boundsOf(p, q))
            .some(item => forbidden(item) && throughRectangle(p, q, item)));
        if (blockedOnly && !existingBlocked) {
            metrics.preserved++;
            reserveExisting();
            continue;
        }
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
            const dx = b.x - a.x, dy = b.y - a.y, span = Math.hypot(dx, dy);
            if (path.length > 18 || path.length > 2 && (!span || path.slice(1, -1).some(point =>
                Math.abs(((point.x - a.x) * dx + (point.y - a.y) * dy) / (span * span)) > 5
                || Math.abs(((point.y - a.y) * dx - (point.x - a.x) * dy) / span) > 100000))) return;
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
                    const conflict = other.p.x !== other.q.x && other.p.y !== other.q.y
                        ? Number(crosses(p, q, other.p, other.q)) : orthogonalConflict(p, q, other.p, other.q);
                    crossings += Number(conflict === 1);
                    shared += Number(conflict === 2);
                }
            }
            cost += distance + crossings * 34 + shared * 75;
            if (blockedOnly && cost < bestCost) {
                const legs = path.slice(1).map((point, index) => [path[index], point]);
                cost += pendingConflicts(legs) * 34;
            }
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
        if (!best && railSearches < 64) {
            railSearches++;
            const path = searchRails(a, b, xs, ys, (p, q) => {
                const box = boundsOf(p, q);
                if (obstacles.overlaps(box).some(item => forbidden(item) && throughRectangle(p, q, item))) return Infinity;
                const sharing = occupied.overlaps(box).filter(other =>
                    orthogonalConflict(p, q, other.p, other.q) === 2
                    && (other.p.x === other.q.x || other.p.y === other.q.y)).length;
                return length(p, q) + 75 * sharing;
            });
            if (path) tryRoute(path);
        }
        if (!best || (parallel && best.path.length === 2)) {
            metrics.fallback++;
            failures.push({ id, reason: best ? 'parallel-clearance' : 'no-clear-corridor' });
            reserveExisting();
            continue;
        }
        let existingLength = 0, existingConflicts = 0;
        for (const [p, q] of existing) {
            const box = boundsOf(p, q);
            existingLength += Math.hypot(p.x - q.x, p.y - q.y);
            existingConflicts += occupied.overlaps(box).filter(other =>
                (p.x === q.x || p.y === q.y) && (other.p.x === other.q.x || other.p.y === other.q.y)
                    ? orthogonalConflict(p, q, other.p, other.q)
                    : crosses(p, q, other.p, other.q)).length;
        }
        // Include pending links in the comparison. For obstacle-only routing
        // accept at most one additional conflict to clear a blocked path.
        const extraConflicts = () => best.crossings + best.shared
            + pendingConflicts(best.path.slice(1).map((point, index) => [best.path[index], point]))
            - existingConflicts - pendingConflicts(existing);
        const degraded = best.path.length > 2 && (existingBlocked
            ? blockedOnly && extraConflicts() > 1
            : best.distance > existingLength * 1.65 + 40 || extraConflicts() > 0);
        if (best.path.length === 2 || degraded) {
            metrics.preserved++;
            if (degraded) preserved.push({ id, reason: 'existing-route-clearer' });
            reserveExisting();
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
    return { routes, metrics, failures, preserved };
}
