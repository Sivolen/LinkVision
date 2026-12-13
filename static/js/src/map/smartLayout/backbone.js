import { bodyRectangle, bounds, boxIndex, contains, crosses, rectangle, pack, score, spatialBalance, throughRectangle } from './packing.js';
import { transitScores } from './topology.js';

const weight = edge => 1 + Math.log2(Math.max(1, edge.physical || 1)) + (edge.speed >= 1e10 ? 1 : 0);

export function extractBackbone(blocks, adjacency) {
    const flow = transitScores(adjacency), peak = Math.max(1, ...flow.values());
    const byId = new Map(blocks.map(block => [block.id, block]));
    return new Map(blocks.map(block => {
        const connections = adjacency.get(block.id);
        const strength = [...connections.values()].reduce((sum, edge) => sum + weight(edge), 0);
        const transit = (flow.get(block.id) || 0) / peak;
        const regions = [...connections.keys()].filter(id => byId.get(id).group.some(item => item.group)).length;
        const through = connections.size >= 2 && transit > 0.22;
        const core = block.backbone || through && (regions >= 2 || connections.size >= 3);
        return [block.id, { priority: strength + transit * 4 + regions * 2, core,
            confidence: block.backbone ? 0.9 : through ? Math.min(0.85, 0.5 + transit * 0.35) : 0 }];
    }));
}

const translate = (point, offset) => ({ x: point.x + offset.x, y: point.y + offset.y });

export function placeBackbone(blocks, initial, routes, rank, options, mode, limit, obstacles = []) {
    if (!blocks.length) return { points: new Map(), method: 'empty', trials: 0, accepted: 0 };
    const byId = new Map(blocks.map(block => [block.id, block]));
    const ordered = blocks.map(block => ({ ...block,
        priority: Number(rank.get(block.id).core) * 10000 + rank.get(block.id).priority }));
    const current = new Map(blocks.map(block => [block.id, block]));
    const seeded = new Map(blocks.map(block => [block.id, initial.get(block.id) || block]));
    const blend = new Map(blocks.map(block => {
        const target = seeded.get(block.id);
        const retain = mode === 'hybrid' ? options.intent === 'structure' ? 0.93 : 0.55 : 0.06;
        return [block.id, { x: target.x * (1 - retain) + block.x * retain, y: target.y * (1 - retain) + block.y * retain }];
    }));
    const connected = new Map(blocks.map(block => [block.id, []]));
    for (const route of routes) {
        connected.get(route.source).push({ route, self: route.from, peer: route.to, id: route.target });
        connected.get(route.target).push({ route, self: route.to, peer: route.from, id: route.source });
    }
    const weights = options.intent === 'crossings' ? { crossing: 12, corridor: 16, length: 0.65, area: 0.6 }
        : options.intent === 'compact' ? { crossing: 6, corridor: 9, length: 0.9, area: 2 }
            : { crossing: 7, corridor: 16, length: 1.25, area: 0.95 };
    const gap = options.groupGap;
    const pairs = [];
    // Stable pairs shared across all trials. Small contracted graphs get exact
    // coverage. Larger graphs sample at most 12 pairs per source edge.
    for (let i = 0; i < routes.length; i++) {
        const remaining = routes.length - i - 1;
        const step = routes.length <= 160 ? 1 : Math.max(1, Math.ceil(remaining / 12));
        for (let j = i + 1; j < routes.length; j += step) {
            const a = routes[i], b = routes[j];
            if (a.sourcePort !== b.sourcePort && a.sourcePort !== b.targetPort
                && a.targetPort !== b.sourcePort && a.targetPort !== b.targetPort
                && !(a.source === b.source && a.target === b.target || a.source === b.target && a.target === b.source)) pairs.push([i, j]);
        }
    }
    function evaluate(points) {
        const index = boxIndex();
        const boxes = blocks.map(block => ({ ...rectangle(block, points.get(block.id)), id: block.id }));
        for (const box of boxes) index.insert(box);
        for (const obstacle of obstacles) index.insert({ ...rectangle(obstacle), id: obstacle.id });
        const area = bounds(boxes), aspect = Math.max(area.w / area.h, area.h / area.w);
        const density = boxes.reduce((sum, box) => sum + (box.x2 - box.x1) * (box.y2 - box.y1), 0) / (area.w * area.h);
        let length = 0, corridor = 0, crossing = 0, diagonal = 0, displacement = 0;
        const lines = routes.map(route => {
            const p = translate(points.get(route.source), route.from), q = translate(points.get(route.target), route.to);
            const dx = Math.abs(p.x - q.x), dy = Math.abs(p.y - q.y);
            length += Math.hypot(dx, dy) * weight(route);
            diagonal += Math.min(dx, dy) * weight(route);
            const coverage = { x1: Math.min(p.x, q.x) - 0.01, y1: Math.min(p.y, q.y) - 0.01,
                x2: Math.max(p.x, q.x) + 0.01, y2: Math.max(p.y, q.y) + 0.01 };
            for (const box of index.overlaps(coverage)) {
                if (box.id !== route.source && box.id !== route.target && throughRectangle(p, q, box)) corridor++;
            }
            return { p, q };
        });
        for (const [i, j] of pairs) if (crosses(lines[i].p, lines[i].q, lines[j].p, lines[j].q)) crossing++;
        for (const [id, point] of points) {
            const block = byId.get(id);
            if (block) displacement += Math.hypot(point.x - block.x, point.y - block.y) * (rank.get(id).core ? 1 : 0.55);
        }
        const count = Math.max(1, routes.length);
        const scale = Math.max(gap, Math.sqrt(area.w * area.h / blocks.length));
        const balance = spatialBalance(boxes, area);
        const cost = length * weights.length / count + diagonal * 0.17 / count + corridor * weights.corridor * gap / count
            + crossing * weights.crossing * gap / Math.max(1, Math.sqrt(pairs.length))
            + weights.area * scale * (1 + 0.22 * Math.max(0, aspect - 2.3) + 0.65 * balance - 0.22 * density)
            + displacement / blocks.length * (options.intent === 'structure' ? 0.65 : mode === 'hybrid' ? 0.21 : 0.035);
        return { cost, corridor, crossing, length, balance, width: area.w, height: area.h };
    }
    let best, metrics, method, trials = 0, accepted = 0;
    function consider(name, points) {
        const measured = evaluate(points);
        if (metrics && measured.cost >= metrics.cost - 1e-6) return;
        best = points; metrics = measured; method = name; accepted++;
    }
    function propose(name, desired) {
        trials++;
        const packed = pack([...ordered, ...obstacles], desired, limit, gap, options.grid);
        if (!packed) return;
        for (const obstacle of obstacles) packed.delete(obstacle.id);
        consider(name, packed);
    }
    propose('topology', seeded);
    propose('blended', blend);
    if (mode === 'hybrid' || blocks.some(block => block.group.some(item => item.group))) propose('original-centres', current);
    if (!best) return { points: blend, method: 'bounded-section', trials, accepted };
    if (blocks.length > 150 || !routes.length) return { points: best, method, trials, accepted, metrics };
    const order = ordered.filter(block => !block.fixed && connected.get(block.id).length)
        .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    const peripheral = order.filter(block => !rank.get(block.id).core);
    const barycenter = (block, points) => {
        let x = 0, y = 0, total = 0;
        for (const { route, self, peer, id } of connected.get(block.id)) {
            const point = points.get(id), w = weight(route);
            x += (point.x + peer.x - self.x) * w;
            y += (point.y + peer.y - self.y) * w;
            total += w;
        }
        return { x: x / total, y: y / total };
    };
    for (const fraction of [0.35, 0.68]) {
        const desired = new Map(best);
        for (const block of peripheral) {
            const point = best.get(block.id), target = barycenter(block, best);
            desired.set(block.id, { x: point.x + (target.x - point.x) * fraction, y: point.y + (target.y - point.y) * fraction });
        }
        propose('port-barycenter', desired);
    }
    for (const block of order.slice(0, blocks.length <= 55 ? 14 : 6)) {
        const point = best.get(block.id), target = barycenter(block, best);
        const dx = Math.min(block.w + gap, Math.max(-block.w - gap, target.x - point.x));
        const dy = Math.min(block.h + gap, Math.max(-block.h - gap, target.y - point.y));
        const alternatives = [{ x: point.x + dx, y: point.y }, { x: point.x, y: point.y + dy }];
        if (!rank.get(block.id).core) {
            // Different side of the attachment corridor, without imposing a
            // single axis on rings and redundant cores.
            alternatives.push(Math.abs(dx) >= Math.abs(dy)
                ? { x: point.x, y: target.y * 2 - point.y } : { x: target.x * 2 - point.x, y: point.y });
        }
        for (const at of alternatives) {
            if (Math.hypot(at.x - point.x, at.y - point.y) < gap / 4) continue;
            const desired = new Map(best);
            desired.set(block.id, at);
            propose('corridor-search', desired);
        }
    }
    // Test a small set of free, directly addressable positions for the
    // largest compounds. Repacking all other objects here can erase the
    // corridors already selected elsewhere in the component.
    const compounds = peripheral.filter(block => block.group.some(item => item.group))
        .sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 7);
    for (const block of compounds) {
        const point = best.get(block.id), target = barycenter(block, best), occupied = boxIndex();
        for (const other of blocks) {
            if (other !== block) occupied.insert(rectangle(other, best.get(other.id), gap / 4));
        }
        for (const obstacle of obstacles) occupied.insert(rectangle(obstacle, obstacle, gap / 4));
        for (const [x, y] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
            const at = { x: target.x + x * (block.w / 2 + gap * 2), y: target.y + y * (block.h / 2 + gap * 2) };
            if (options.grid) {
                at.x = Math.round(at.x / options.grid) * options.grid;
                at.y = Math.round(at.y / options.grid) * options.grid;
            }
            if (Math.hypot(at.x - point.x, at.y - point.y) < gap / 4 || !contains(limit, rectangle(block, at))
                || occupied.overlaps(rectangle(block, at, gap / 4), true)) continue;
            trials++;
            const desired = new Map(best);
            desired.set(block.id, at);
            consider('free-corridor', desired);
        }
    }
    return { points: best, method, trials, accepted, metrics };
}

export function orientGroups(graph, groupPlans, positions, groupBounds, limit, intent = 'balanced') {
    const diagnostics = { trials: 0, accepted: 0, quarterTurns: 0, skippedManual: 0 };
    if (!groupBounds.size || graph.pairs.length > 2200) return diagnostics;
    const subtrees = new Map(), exits = new Map();
    for (const group of graph.groups.values()) {
        if (groupPlans.get(group.id)?.fixed || !groupBounds.has(group.id)) continue;
        const nodes = [], groups = [group], pending = [...graph.children.get(group.id)];
        for (let i = 0; i < pending.length; i++) {
            const child = pending[i];
            if (child.group) {
                if (groupBounds.has(child.id)) groups.push(child);
                pending.push(...graph.children.get(child.id));
            } else if (child.visible !== false) nodes.push(child);
        }
        if (!nodes.length || nodes.some(item => item.fixed)) continue;
        const ids = new Set(nodes.map(item => item.id));
        if (graph.pairs.some(edge => edge.manual && (ids.has(edge.source) || ids.has(edge.target)))) {
            diagnostics.skippedManual++;
            continue;
        }
        subtrees.set(group.id, { nodes, groups });
        exits.set(group.id, graph.pairs.filter(edge => ids.has(edge.source) !== ids.has(edge.target)
            && graph.nodes.has(edge.source) && graph.nodes.has(edge.target)));
    }
    const quality = metric => 5 * metric.crossings + (intent === 'crossings' ? 16 : 9) * metric.externalCrossings
        + 28 * metric.edgeForeignGroup + 4 * metric.edgeNode + 3 * metric.edgeLabel
        + metric.externalLength / 90 + metric.externalDiagonal / 220 + 150 * metric.balance + Math.sqrt(metric.area) / 140;
    let bestViolations = new Set();
    let bestMetric = score(graph, positions, groupBounds, bestViolations);
    const candidates = [...exits].filter(([, edges]) => edges.length).sort((a, b) => b[1].length - a[1].length
        || a[0].localeCompare(b[0])).slice(0, graph.pairs.length <= 700 ? 12 : 5);
    for (const [id, edges] of candidates) {
        const root = groupBounds.get(id), { nodes, groups } = subtrees.get(id);
        const nodeIds = new Set(nodes.map(item => item.id));
        const baseline = (a, b, c, d) => {
            const transform = point => ({ x: root.x + (point.x - root.x) * a + (point.y - root.y) * b,
                y: root.y + (point.x - root.x) * c + (point.y - root.y) * d });
            let cost = 0;
            for (const edge of edges) {
                const source = positions.get(edge.source) || graph.nodes.get(edge.source);
                const target = positions.get(edge.target) || graph.nodes.get(edge.target);
                const [p, q] = nodeIds.has(edge.source) ? [transform(source), target] : [source, transform(target)];
                cost += weight(edge) * Math.hypot(p.x - q.x, p.y - q.y);
            }
            return { transform, cost, quarter: a === 0 };
        };
        const base = baseline(1, 0, 0, 1);
        const alternatives = [[-1, 0, 0, 1], [1, 0, 0, -1], [-1, 0, 0, -1], [0, -1, 1, 0], [0, 1, -1, 0]]
            .map(matrix => baseline(...matrix)).filter(trial => trial.cost <= base.cost * 1.12)
            .sort((a, b) => a.cost - b.cost).slice(0, graph.pairs.length <= 700 ? 4 : 2);
        for (const { transform, quarter } of alternatives) {
            diagnostics.trials++;
            const trialNodes = new Map(positions), trialGroups = new Map(groupBounds);
            let valid = true;
            for (const node of nodes) {
                const at = transform(positions.get(node.id) || node);
                if (!contains(limit, bodyRectangle(node, at))) { valid = false; break; }
                if (Math.hypot(at.x - node.x, at.y - node.y) <= 1e-6) trialNodes.delete(node.id);
                else trialNodes.set(node.id, at);
            }
            if (!valid) continue;
            for (const group of groups.slice().reverse()) {
                const frame = groupBounds.get(group.id);
                const center = transform(frame);
                const members = graph.children.get(group.id).filter(item => item.visible !== false && (!item.shape || item.portal));
                const boxes = members.map(item => item.group ? rectangle(trialGroups.get(item.id) || item)
                    : bodyRectangle(item, trialNodes.get(item.id) || item));
                const w = Math.max(group.titleWidth || 1, quarter ? frame.h : frame.w,
                    ...boxes.map(box => 2 * Math.max(center.x - box.x1, box.x2 - center.x) + 2));
                const h = Math.max(quarter ? frame.w : frame.h,
                    ...boxes.map(box => 2 * Math.max(center.y - box.y1, box.y2 - center.y) + 2));
                const next = { ...center, w, h };
                if (!contains(limit, rectangle(next))) { valid = false; break; }
                trialGroups.set(group.id, next);
            }
            if (!valid) continue;
            const violations = new Set();
            const metric = score(graph, trialNodes, trialGroups, violations);
            if (metric.overlaps > bestMetric.overlaps || [...violations].some(item => !bestViolations.has(item))
                || metric.labelOverlaps > bestMetric.labelOverlaps || metric.deviceLabelOverlaps > bestMetric.deviceLabelOverlaps
                || quality(metric) >= quality(bestMetric)) continue;
            for (const node of nodes) {
                if (trialNodes.has(node.id)) positions.set(node.id, trialNodes.get(node.id));
                else positions.delete(node.id);
            }
            for (const group of groups) groupBounds.set(group.id, trialGroups.get(group.id));
            bestMetric = metric;
            bestViolations = violations;
            diagnostics.accepted++;
            if (quarter) diagnostics.quarterTurns++;
            break;
        }
    }
    return diagnostics;
}
