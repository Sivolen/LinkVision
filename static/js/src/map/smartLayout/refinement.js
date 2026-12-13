import { bodyRectangle, boxIndex, contains, crosses, rectangle, score, throughRectangle } from './packing.js';

export function refineCorridors(graph, plans, positions, groupBounds, limit, options) {
    const diagnostics = { trials: 0, accepted: 0 };
    // On larger graphs the contracted search remains responsible for corridors.
    if (graph.pairs.length > 700) return diagnostics;
    const roots = graph.children.get(null).filter(item => item.visible !== false && (!item.shape || item.portal || options.avoidShapes));
    const regions = new Map(), owners = new Map();
    for (const root of roots) {
        const members = [root], groups = [], nodes = [];
        for (let i = 0; i < members.length; i++) {
            const item = members[i];
            if (item.group) {
                groups.push(item);
                members.push(...graph.children.get(item.id).filter(child => child.visible !== false));
            } else {
                nodes.push(item);
                owners.set(item.id, root.id);
            }
        }
        regions.set(root.id, { root, nodes, groups });
    }
    const edges = graph.pairs.filter(edge => owners.has(edge.source) && owners.has(edge.target)
        && owners.get(edge.source) !== owners.get(edge.target));
    if (!edges.length) return diagnostics;
    const current = item => (item.group ? groupBounds : positions).get(item.id) || item;
    const center = id => current(graph.nodes.get(id));
    const cost = result => result.edgeForeignGroup * 65 + result.externalCrossings * 5 + result.crossings * 2
        + result.edgeNode * 3 + result.edgeLabel * 2 + result.externalLength / 230 + result.externalDiagonal / 600
        + result.balance * 90 + Math.sqrt(result.area) / 170
        + (options.strategy === 'structure' ? result.displacement / 3600 : 0);
    let violations = new Set(), baseline = score(graph, positions, groupBounds, violations);
    const hits = region => {
        const box = rectangle(current(region.root));
        return edges.filter(edge => owners.get(edge.source) !== region.root.id && owners.get(edge.target) !== region.root.id
            && throughRectangle(center(edge.source), center(edge.target), box));
    };
    const movable = [...regions.values()].filter(region => !plans.get(region.root.id)?.fixed
        && region.nodes.length && !region.nodes.some(node => node.fixed));
    const movableIds = new Set(movable.map(region => region.root.id));
    for (let round = 0; round < 2; round++) {
        const before = diagnostics.accepted;
        const blocked = [...regions.values()].filter(region => region.root.group)
            .map(region => ({ region, edges: hits(region) })).filter(item => item.edges.length)
            .sort((a, b) => b.edges.length - a.edges.length).slice(0, 8);
        const alternatives = new Map();
        const add = (id, x, y) => {
            if (!movableIds.has(id)) return;
            if (!alternatives.has(id)) alternatives.set(id, []);
            alternatives.get(id).push({ x, y });
        };
        for (const { region, edges: blockedEdges } of blocked) {
            const boundsNow = current(region.root);
            for (const edge of blockedEdges.slice(0, 5)) {
                const p = center(edge.source), q = center(edge.target), dx = q.x - p.x, dy = q.y - p.y;
                const length = Math.hypot(dx, dy);
                if (!length) continue;
                const nx = dy / length, ny = -dx / length;
                const reach = Math.abs(nx) * boundsNow.w / 2 + Math.abs(ny) * boundsNow.h / 2 + options.groupGap / 4;
                const currentOffset = (boundsNow.x - p.x) * nx + (boundsNow.y - p.y) * ny;
                const projection = Math.max(0.18, Math.min(0.82,
                    ((boundsNow.x - p.x) * dx + (boundsNow.y - p.y) * dy) / (length * length)));
                for (const side of [-1, 1]) {
                    const distance = side * reach - currentOffset;
                    add(region.root.id, distance * nx, distance * ny);
                    add(owners.get(edge.source), -distance * nx / (1 - projection), -distance * ny / (1 - projection));
                    add(owners.get(edge.target), -distance * nx / projection, -distance * ny / projection);
                }
            }
        }
        for (const [id, candidates] of alternatives) {
            const region = regions.get(id), occupied = boxIndex();
            const frame = item => item.group ? current(item) : { ...item, ...current(item) };
            for (const other of roots) if (other !== region.root) occupied.insert(rectangle(frame(other), frame(other), options.gap / 4));
            const seen = new Set();
            for (const delta of candidates.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y)).slice(0, 8)) {
                if (options.grid) {
                    delta.x = Math.round(delta.x / options.grid) * options.grid;
                    delta.y = Math.round(delta.y / options.grid) * options.grid;
                }
                const key = `${Math.round(delta.x)}:${Math.round(delta.y)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const shifted = item => ({ ...current(item), x: current(item).x + delta.x, y: current(item).y + delta.y });
                const at = { ...frame(region.root), ...shifted(region.root) };
                const box = rectangle(at);
                if (!contains(limit, box) || occupied.overlaps(rectangle(at, at, options.gap / 4), true)) continue;
                const trialNodes = new Map(positions), trialGroups = new Map(groupBounds);
                for (const node of region.nodes) {
                    const { x, y } = shifted(node);
                    if (node.coordinateMissing || Math.hypot(x - node.x, y - node.y) > 1e-6) trialNodes.set(node.id, { x, y });
                    else trialNodes.delete(node.id);
                }
                for (const group of region.groups) trialGroups.set(group.id, shifted(group));
                if (diagnostics.trials >= 28) return diagnostics;
                const broken = new Set(), result = score(graph, trialNodes, trialGroups, broken);
                diagnostics.trials++;
                if (result.overlaps > baseline.overlaps || result.labelOverlaps > baseline.labelOverlaps
                    || result.deviceLabelOverlaps > baseline.deviceLabelOverlaps || [...broken].some(key => !violations.has(key))
                    || cost(result) >= cost(baseline) - 1e-6) continue;
                for (const node of region.nodes) {
                    if (trialNodes.has(node.id)) positions.set(node.id, trialNodes.get(node.id));
                    else positions.delete(node.id);
                }
                for (const group of region.groups) groupBounds.set(group.id, trialGroups.get(group.id));
                baseline = result;
                violations = broken;
                diagnostics.accepted++;
                break;
            }
            if (diagnostics.trials >= 28) return diagnostics;
        }
        if (diagnostics.accepted === before) break;
    }
    return diagnostics;
}

export function refineCrossings(graph, positions, groupBounds, limit, options) {
    // Exact local comparison is inexpensive for the same graph sizes for
    // which the reported crossing metric is exact.
    if (!graph.pairs.length || graph.pairs.length > 700) return;
    const visible = [...graph.nodes.values()].filter(item => item.visible !== false && (!item.shape || item.portal || options.avoidShapes));
    const nodes = new Map(visible.map(item => [item.id, item]));
    const lines = graph.pairs.filter(edge => nodes.has(edge.source) && nodes.has(edge.target));
    const incident = new Map(visible.map(item => [item.id, []]));
    const checkCorridors = options.corridorLocal === true;
    const ancestry = new Map();
    for (const item of graph.postorder.slice().reverse()) {
        ancestry.set(item.id, new Set(item.parent == null ? [] : [...ancestry.get(item.parent), item.parent]));
    }
    const frames = checkCorridors ? [...graph.groups.values()].filter(group => group.visible !== false)
        .map(group => ({ id: group.id, ...rectangle(groupBounds.get(group.id) || group) })) : [];
    for (const edge of lines) {
        incident.get(edge.source).push(edge);
        incident.get(edge.target).push(edge);
    }
    const current = item => positions.get(item.id) || item;
    const measure = (item, at) => {
        let intersections = 0, length = 0, corridors = 0;
        for (const edge of incident.get(item.id)) {
            const peerId = edge.source === item.id ? edge.target : edge.source;
            const peer = nodes.get(peerId), p = current(peer);
            length += Math.hypot(at.x - p.x, at.y - p.y) * (item.parent === peer.parent ? 1 : 2);
            for (const frame of frames) {
                if (!ancestry.get(item.id).has(frame.id) && !ancestry.get(peer.id).has(frame.id)
                    && throughRectangle(at, p, frame)) corridors++;
            }
            for (const other of lines) {
                if (other.source === item.id || other.target === item.id || other.source === peerId || other.target === peerId) continue;
                if (crosses(at, p, current(nodes.get(other.source)), current(nodes.get(other.target)))) intersections++;
            }
        }
        return { intersections, length, corridors };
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
                const delta = value.intersections - best.intersections + (value.corridors - best.corridors) * 5;
                if (delta >= 0 || value.corridors > best.corridors || value.length > best.length * 1.03) continue;
                best = value;
                chosen = at;
            }
        }
        if (chosen !== original) positions.set(item.id, chosen);
    }
}
