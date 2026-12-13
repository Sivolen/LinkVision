import { communities, components, networkRoles, normalize, structuralStats } from './topology.js';
import { arrange, detectProfile } from './strategies.js';
import { bodyRectangle, bounds, boxIndex, contains, pack, rectangle, score } from './packing.js';
import { extractBackbone, orientGroups, placeBackbone } from './backbone.js';
import { refineCrossings } from './refinement.js';

const profiles = ['auto', 'leaf-spine', 'hierarchy', 'ring', 'hub', 'mesh', 'cluster', 'grid', 'circle'];
const modes = ['preserve', 'hybrid', 'full', 'incremental'];

function optionsFrom(settings, seed) {
    const distance = (key, fallback) => Math.min(300, Math.max(12, Number(settings[key]) || fallback));
    return {
        profile: profiles.includes(settings.profile) ? settings.profile : 'auto',
        orientation: settings.orientation === 'horizontal' ? 'horizontal' : 'vertical',
        gap: distance('gap', 28), levelGap: distance('levelGap', 75),
        groupGap: distance('groupGap', 95), padding: distance('padding', 24),
        seed: Number.isInteger(seed) && seed > 0 ? seed : 42,
        grid: settings.grid ? 25 : 0, allowGroupGrowth: Boolean(settings.allowGroupGrowth),
        fixCore: Boolean(settings.fixCore), avoidShapes: Boolean(settings.avoidShapes),
        respectTiers: settings.respectTiers !== false,
        intent: settings.intent || 'balanced',
    };
}

function quotient(graph) {
    const byParent = new Map(), owner = id => graph.nodes.get(id) || graph.groups.get(id);
    for (const edge of graph.pairs) {
        const path = new Map();
        let a = owner(edge.source), b = owner(edge.target);
        while (a) {
            path.set(a.parent, a.id);
            a = graph.groups.get(a.parent);
        }
        while (b && !path.has(b.parent)) b = graph.groups.get(b.parent);
        if (!b || path.get(b.parent) === b.id) continue;
        if (!byParent.has(b.parent)) byParent.set(b.parent, []);
        byParent.get(b.parent).push({ ...edge, source: path.get(b.parent), target: b.id,
            sourcePort: edge.source, targetPort: edge.target });
    }
    return byParent;
}

function connect(items, edges) {
    const adjacency = new Map(items.map(item => [item.id, new Map()]));
    for (const edge of edges) {
        const a = adjacency.get(edge.source), b = adjacency.get(edge.target);
        if (!a || !b || a === b) continue;
        let link = a.get(edge.target);
        if (!link) {
            link = { ...edge, physical: 0 };
            a.set(edge.target, link); b.set(edge.source, link);
        }
        link.physical += edge.physical;
        link.speed = Math.max(link.speed, edge.speed);
    }
    return adjacency;
}

const average = points => ({
    x: points.reduce((sum, item) => sum + item.x, 0) / points.length,
    y: points.reduce((sum, item) => sum + item.y, 0) / points.length,
});

async function proposedPositions(items, edges, graph, roles, options, mode, parent, engines, strategies, plans, limit) {
    const byId = new Map(items.map(item => [item.id, item]));
    const adjacency = connect(items, edges);
    if (mode === 'incremental') {
        const proposed = new Map();
        for (const item of items) {
            if (item.fixed) continue;
            const peers = [...graph.adjacency.get(item.id)?.keys() || []]
                .map(id => graph.nodes.get(id) || byId.get(id)).filter(peer => peer?.fixed && peer.visible !== false);
            const center = peers.length ? average(peers) : parent || item;
            proposed.set(item.id, { x: center.x, y: center.y + (peers.length ? item.h + options.levelGap : 0) });
        }
        strategies.push({ scope: parent?.id ?? null, profile: 'incremental', nodes: items.length });
        return proposed;
    }
    const eligible = items.filter(item => !item.shape && item.visible !== false);
    const ids = eligible.map(item => item.id);
    const parts = ['grid', 'circle'].includes(options.profile) && ids.length ? [ids] : components(ids, connect(eligible, edges));
    if (mode === 'preserve' && options.profile === 'auto') {
        for (const part of parts) {
            const members = part.map(id => byId.get(id));
            const local = connect(members, [...new Set(members.flatMap(item => [...adjacency.get(item.id).values()]))]);
            strategies.push({ id: JSON.stringify([parent?.id ?? null, part[0]]), scope: parent?.id ?? null,
                profile: detectProfile(members, local, roles), actual: 'preserve coordinates', planned: 'preserve coordinates',
                confidence: 0.6, nodes: members.filter(item => !item.group).length,
                groups: members.filter(item => item.group).length, elapsedMs: 0 });
        }
        return new Map(eligible.map(item => [item.id, item]));
    }
    const blocks = [], relations = [], owners = new Map();
    for (const part of parts) {
        const members = part.map(id => byId.get(id));
        const local = connect(members, [...new Set(members.flatMap(item => [...adjacency.get(item.id).values()]))]);
        const profile = options.profile === 'auto' || options.profile === 'cluster' ? detectProfile(members, local, roles) : options.profile;
        const cluster = (options.profile === 'cluster' || options.profile === 'auto' && mode !== 'preserve'
            || options.profile === 'mesh' && members.length > 110)
            && members.length > 24 && ['mesh', 'hierarchy'].includes(profile);
        const communityIds = members.filter(item => !item.group).map(item => item.id);
        const clusteringStarted = performance.now();
        let communitiesInPart = [];
        if (part.length >= 6 && ['auto', 'ring'].includes(options.profile)) {
            const ringAdjacency = connect(members, [...new Set(members.flatMap(item => [...local.get(item.id).values()]))]);
            for (const [a, b] of structuralStats(part, local).bridges) {
                ringAdjacency.get(a).delete(b); ringAdjacency.get(b).delete(a);
            }
            const rings = components(part, ringAdjacency).filter(ids =>
                ids.length >= 3 && ids.every(id => ringAdjacency.get(id).size === 2));
            if (rings.length > 1) communitiesInPart = rings;
        }
        if (!communitiesInPart.length && cluster) {
            communitiesInPart = communities(communityIds, local, roles).filter(group => group.length >= 3);
        }
        options.timings.clusteringMs += performance.now() - clusteringStarted;
        const claimed = new Set(communitiesInPart.flat());
        let units = communitiesInPart.length
            ? [...communitiesInPart, ...part.filter(id => !claimed.has(id)).map(id => [id])] : [part];
        if (mode !== 'preserve' && !['grid', 'circle'].includes(options.profile) && members.some(item => item.group)) {
            // User groups and known transit objects stay separate vertices
            // of the regional backbone, regardless of component density.
            const trunk = members.filter(item => item.group || item.fixed || ['Core', 'Border', 'Spine', 'Transit'].includes(roles[item.id]?.role)
                && roles[item.id].confidence >= 0.65);
            const ids = new Set(trunk.map(item => item.id));
            const loose = members.filter(item => !ids.has(item.id));
            units = [...trunk.map(item => [item.id]), ...components(loose.map(item => item.id),
                connect(loose, edges))];
        }
        for (const unit of units) {
            const group = unit.map(id => byId.get(id));
            const subgraph = connect(group, [...new Set(group.flatMap(item => [...local.get(item.id).values()]))]);
            const strategy = units.length > 1 && options.profile !== 'mesh' ? detectProfile(group, subgraph, roles) : profile;
            const localStarted = performance.now();
            const engineRun = { id: JSON.stringify([parent?.id ?? null, unit[0]]), scope: parent?.id ?? null,
                profile: strategy, confidence: options.profile === 'auto' ? (['ring', 'hub', 'leaf-spine'].includes(strategy) ? 0.85 : 0.6) : 1,
                planned: strategy, nodes: group.filter(item => !item.group).length, groups: group.filter(item => item.group).length };
            const footprint = group.map(item => {
                if (!item.label) return item;
                const { x, y, w, h } = item.label;
                return { ...item, w: Math.max(item.w, 2 * Math.abs(x) + w), h: Math.max(item.h, 2 * Math.abs(y) + h) };
            });
            let points = await arrange(footprint, subgraph, strategy, roles, { ...options, engineRun }, engines);
            options.timings.localMs += performance.now() - localStarted;
            const anchored = group.filter(item => item.fixed);
            if (anchored.length) {
                const center = average(anchored);
                const solverCenter = average(anchored.map(item => points.get(item.id) || item));
                const aligned = new Map([...points].map(([id, point]) => [id, {
                    x: point.x + center.x - solverCenter.x, y: point.y + center.y - solverCenter.y,
                }]));
                points = pack(group, aligned, limit, options.gap, options.grid) || new Map(group.map(item => [item.id, item]));
            }
            const geometry = bounds(group.map(item => rectangle(item, points.get(item.id) || item)));
            strategies.push({ ...engineRun, elapsedMs: performance.now() - localStarted, width: geometry.w, height: geometry.h });
            const center = anchored.length ? geometry : average(group);
            const block = { ...geometry, ...center, id: `block:${blocks.length}`, points, geometry, group, fixed: !!anchored.length,
                backbone: group.some(item => ['Core', 'Spine', 'Border'].includes(roles[item.id]?.role)
                    && roles[item.id].confidence >= 0.65) };
            blocks.push(block);
            for (const item of group) owners.set(item.id, block.id);
        }
    }
    const byBlock = new Map(blocks.map(block => [block.id, block]));
    const portOffset = (block, memberId, portId) => {
        const member = block.points.get(memberId);
        let x = member.x - block.geometry.x, y = member.y - block.geometry.y;
        let child = graph.nodes.get(portId) || plans.get(portId);
        while (child && child.id !== memberId) {
            const parent = plans.get(child.parent);
            if (!parent) break;
            const point = parent.positions?.get(child.id) || child;
            x += point.x - parent.x;
            y += point.y - parent.y;
            child = parent;
        }
        return { x, y };
    };
    for (const edge of edges) {
        const source = owners.get(edge.source), target = owners.get(edge.target);
        if (source && target && source !== target) {
            relations.push({ ...edge, source, target,
                from: portOffset(byBlock.get(source), edge.source, edge.sourcePort),
                to: portOffset(byBlock.get(target), edge.target, edge.targetPort) });
        }
    }
    const blockGraph = connect(blocks, relations);
    const rank = extractBackbone(blocks, blockGraph);
    const proposed = new Map();
    const blockPositions = new Map();
    if (blocks.length > 1 && mode !== 'preserve') {
        const connected = blocks.filter(item => blockGraph.get(item.id).size);
        const backboneParts = components(connected.map(item => item.id), blockGraph);
        for (const part of backboneParts) {
            const items = part.map(id => byBlock.get(id));
            const globalRoles = Object.fromEntries(items.filter(item => item.backbone)
                .map(item => [item.id, { role: 'Core', confidence: rank.get(item.id).confidence }]));
            const use = detectProfile(items, blockGraph, globalRoles);
            const backboneStarted = performance.now();
            const engineRun = { id: JSON.stringify([parent?.id ?? null, 'backbone', part[0]]), scope: parent?.id ?? null,
                profile: use, planned: use, confidence: 0.65, backbone: true,
                nodes: items.flatMap(block => block.group).filter(item => !item.group).length,
                groups: items.flatMap(block => block.group).filter(item => item.group).length };
            const coordinates = await arrange(items, blockGraph, use, globalRoles, {
                ...options, respectTiers: false, gap: options.groupGap, engineRun,
            }, engines);
            options.timings.backboneMs += performance.now() - backboneStarted;
            const geometry = bounds(items.map(item => rectangle(item, coordinates.get(item.id))));
            const center = average(items);
            for (const [id, point] of coordinates) blockPositions.set(id, { x: point.x + center.x - geometry.x, y: point.y + center.y - geometry.y });
            strategies.push({ ...engineRun, elapsedMs: performance.now() - backboneStarted,
                width: geometry.w, height: geometry.h });
        }
    }
    if (mode === 'full' && blocks.length > 1) {
        const fixed = blocks.filter(block => block.fixed || blockPositions.has(block.id));
        const singletons = blocks.filter(block => !block.fixed && !blockPositions.has(block.id));
        const outline = bounds(fixed.map(block => rectangle(block, blockPositions.get(block.id) || block)));
        const hub = fixed.length ? { x: outline.x, y: outline.y } : average(blocks);
        const area = singletons.reduce((sum, block) => sum + (block.w + options.groupGap) * (block.h + options.groupGap), 0);
        const width = Math.max(Math.sqrt(area * 1.5), 1);
        const left = hub.x - width / 2;
        let x = left, y = hub.y + (fixed.length ? outline.h / 2 + options.groupGap : -width / 3), rowHeight = 0;
        for (const block of singletons.sort((a, b) => b.h - a.h || a.id.localeCompare(b.id))) {
            if (x > left && x + block.w > left + width) {
                x = left; y += rowHeight + options.groupGap; rowHeight = 0;
            }
            blockPositions.set(block.id, { x: x + block.w / 2, y: y + block.h / 2 });
            x += block.w + options.groupGap;
            rowHeight = Math.max(rowHeight, block.h);
        }
    }
    const packStarted = performance.now();
    const obstacles = items.filter(item => item.shape && item.fixed);
    const placement = mode === 'preserve' ? null
        : placeBackbone(blocks, blockPositions, relations, rank, options, mode, limit, obstacles);
    if (placement && relations.length) {
        const ports = new Set(relations.flatMap(edge => [edge.sourcePort, edge.targetPort]));
        const backbone = blocks.filter(block => rank.get(block.id).core).flatMap(block => block.group
            .filter(item => !item.group && (ports.has(item.id) || block.backbone))
            .map(item => ({ id: item.id, confidence: rank.get(block.id).confidence })));
        options.global.push({ scope: parent?.id ?? null, blocks: blocks.length, links: relations.length,
            ports: [...ports], backbone, method: placement.method, trials: placement.trials, accepted: placement.accepted,
            metrics: placement.metrics, elapsedMs: performance.now() - packStarted });
    }
    options.timings.packingMs += performance.now() - packStarted;
    for (const block of blocks) {
        const center = placement?.points.get(block.id) || block;
        for (const item of block.group) {
            const point = block.points.get(item.id) || item;
            proposed.set(item.id, {
                x: center.x + point.x - block.geometry.x,
                y: center.y + point.y - block.geometry.y,
            });
        }
    }
    return proposed;
}

export async function calculateLayout({ topology, mode = 'preserve', scope, constraints = {}, settings = {}, seed }, engines) {
    const started = performance.now(), options = optionsFrom(settings, seed);
    options.timings = { clusteringMs: 0, localMs: 0, backboneMs: 0, packingMs: 0 };
    options.global = [];
    if (!modes.includes(mode)) throw new Error('invalid-mode');
    const graph = normalize(topology);
    const selected = scope?.ids ? new Set(scope.ids.map(String)) : null;
    const pins = new Set((constraints.pinned || []).map(String));
    const frozenGroups = new Set(), selectedGroups = new Set();
    for (const item of graph.postorder.slice().reverse()) {
        if (item.group) {
            if (item.fixed || item.collapsed || item.visible === false || pins.has(item.id) || frozenGroups.has(item.parent)) frozenGroups.add(item.id);
            if (selected?.has(item.id) || selectedGroups.has(item.parent)) selectedGroups.add(item.id);
        } else {
            const inScope = !selected || selected.has(item.id) || selectedGroups.has(item.parent);
            const candidate = mode !== 'incremental' || (selected ? inScope : item.unplaced);
            item.fixed = Boolean(item.fixed || item.shape || item.visible === false || pins.has(item.id)
                || frozenGroups.has(item.parent) || !inScope || !candidate);
        }
    }
    const roles = networkRoles(graph);
    for (const item of graph.nodes.values()) if (options.fixCore && ['Core', 'Spine', 'Border'].includes(roles[item.id].role)) item.fixed = true;
    const preservedInteriors = new Map();
    if (mode === 'preserve' && !options.allowGroupGrowth) {
        for (const group of graph.groups.values()) {
            const visible = graph.children.get(group.id).filter(item => item.visible !== false && !item.shape)
                .map(item => ({ item, box: rectangle({ w: item.iconW || item.w, h: item.iconH || item.h }, item) }));
            if (!visible.length) continue;
            const perimeter = [
                visible.reduce((a, b) => a.box.x1 <= b.box.x1 ? a : b),
                visible.reduce((a, b) => a.box.x2 >= b.box.x2 ? a : b),
                visible.reduce((a, b) => a.box.y1 <= b.box.y1 ? a : b),
                visible.reduce((a, b) => a.box.y2 >= b.box.y2 ? a : b),
            ];
            for (const { item } of perimeter) if (!item.group) item.fixed = true;
            preservedInteriors.set(group.id, {
                x1: perimeter[0].box.x1, x2: perimeter[1].box.x2,
                y1: perimeter[2].box.y1, y2: perimeter[3].box.y2,
            });
        }
    }
    const diagnostics = structuralStats([...graph.adjacency.keys()], graph.adjacency);
    const sections = quotient(graph);
    const analysisMs = performance.now() - started;
    const plans = new Map(), strategies = [], warnings = [];
    async function section(parent, anchored = false) {
        const children = graph.children.get(parent?.id ?? null);
        const items = children.map(item => item.group ? plans.get(item.id) : item)
            .filter(item => item.visible !== false && (!item.shape || item.portal || options.avoidShapes));
        if (!items.length || items.every(item => item.fixed)) return new Map(items.map(item => [item.id, item]));
        const scopeBoundary = selected && parent && !selectedGroups.has(parent.id);
        const limit = parent && ((mode === 'preserve' || mode === 'incremental' || anchored) && !options.allowGroupGrowth || scopeBoundary)
            ? preservedInteriors.get(parent.id) || rectangle(parent) : !parent ? constraints.bounds : null;
        const proposed = await proposedPositions(items, sections.get(parent?.id ?? null) || [], graph, roles, options,
            mode, parent, engines, strategies, plans, limit);
        const packStarted = performance.now();
        const placed = pack(items, proposed, limit, mode === 'preserve' && options.profile === 'auto' ? 0 : options.gap, options.grid);
        options.timings.packingMs += performance.now() - packStarted;
        if (!placed) {
            warnings.push({ code: 'no-space', group: parent?.id ?? null });
            return null;
        }
        return placed;
    }
    for (const group of graph.postorder.filter(item => item.group)) {
        const frozen = frozenGroups.has(group.id);
        const children = graph.children.get(group.id);
        const hasFixed = children.some(item => item.group ? plans.get(item.id).fixed : item.fixed);
        const positions = frozen ? null : await section(group, hasFixed);
        const fixed = frozen || !positions || hasFixed || mode === 'preserve' || (selected && !selectedGroups.has(group.id));
        const area = positions?.size ? bounds(children.filter(item => positions.has(item.id)).map(item =>
            rectangle(item.group ? plans.get(item.id) : item, positions.get(item.id))), options.padding) : group;
        const frame = (mode === 'preserve' || hasFixed) && !options.allowGroupGrowth || frozen || !positions ? group : area;
        plans.set(group.id, { ...group, x: frame.x, y: frame.y, w: Math.max(frame.w, group.titleWidth || 1),
            h: frame.h, fixed, positions });
    }
    const root = await section(null);
    const positions = new Map(), groupBounds = new Map();
    if (root) {
        const stack = [...root].map(([id, point]) => ({ id, point, dx: 0, dy: 0 }));
        while (stack.length) {
            const { id, point, dx, dy } = stack.pop();
            const node = graph.nodes.get(id);
            const at = { x: point.x + dx, y: point.y + dy };
            if (node) {
                if (!node.fixed && Math.hypot(at.x - node.x, at.y - node.y) > 1e-6) positions.set(id, at);
                continue;
            }
            const group = plans.get(id);
            groupBounds.set(id, { ...at, w: group.w, h: group.h });
            if (group.positions) for (const [child, pos] of group.positions) stack.push({ id: child, point: pos, dx: at.x - group.x, dy: at.y - group.y });
        }
    }
    // Compare identity of collisions involving changed devices, even when the
    // new layout reduces the overall overlap count.
    const assessmentStarted = performance.now();
    const orientationStarted = performance.now();
    const orientation = options.profile === 'auto' && ['hybrid', 'full'].includes(mode)
        ? orientGroups(graph, plans, positions, groupBounds, constraints.bounds, options.intent) : null;
    const orientationMs = performance.now() - orientationStarted;
    function conflicts() {
        const occupied = boxIndex(), result = new Set();
        for (const item of graph.nodes.values()) {
            if (item.visible === false || item.shape && !item.portal && !options.avoidShapes) continue;
            const box = bodyRectangle(item, positions.get(item.id));
            for (const hit of occupied.overlaps(box)) {
                if (!positions.has(item.id) && !positions.has(hit.item.id)) continue;
                if (boxIndexIntersects(bodyRectangle(item), bodyRectangle(hit.item))) continue;
                if (positions.has(item.id)) result.add(item.id);
                if (positions.has(hit.item.id)) result.add(hit.item.id);
            }
            occupied.insert({ ...box, item });
        }
        return result;
    }
    let conflicting = conflicts();
    if (mode === 'preserve' && !options.allowGroupGrowth) {
        let kept = 0;
        for (let pass = 0; conflicting.size && pass < 10; pass++) {
            for (const id of conflicting) { positions.delete(id); kept++; }
            conflicting = conflicts();
        }
        if (conflicting.size) { kept += positions.size; positions.clear(); conflicting.clear(); }
        if (kept) warnings.push({ code: 'kept-conflicts', count: kept });
    }
    const originalViolations = new Set(), candidateViolations = new Set();
    const old = score(graph, new Map(), undefined, originalViolations);
    if (options.profile === 'auto' && mode !== 'incremental' && !conflicting.size) {
        refineCrossings(graph, positions, groupBounds, constraints.bounds, options);
    }
    const next = score(graph, positions, groupBounds, candidateViolations);
    const invalid = [...positions].some(([id, point]) => ![point.x, point.y].every(value => Number.isFinite(value) && Math.abs(value) <= 1e7)
        || !contains(constraints.bounds, rectangle(graph.nodes.get(id), point)));
    const introducesOverlap = conflicting.size > 0;
    const newBoundary = [...candidateViolations].some(violation => !originalViolations.has(violation));
    const applicable = !invalid && !introducesOverlap && !newBoundary;
    if (!applicable) warnings.push({ code: invalid ? 'invalid-position' : newBoundary ? 'group-boundary' : 'new-overlap' });
    if (old.fixedOverlaps) warnings.push({ code: 'fixed-overlap', count: old.fixedOverlaps });
    const fallbacks = strategies.filter(entry => entry.fallback);
    if (fallbacks.length) warnings.push({ code: 'engine-fallback', count: fallbacks.length });
    if (graph.pairs.some(edge => edge.manual && (positions.has(edge.source) || positions.has(edge.target)))) warnings.push({ code: 'manual-routes' });
    return {
        positions: Object.fromEntries(positions), groupBounds: Object.fromEntries(groupBounds), roles, applicable,
        metrics: { before: old, after: next, moved: positions.size, fixed: graph.nodes.size - positions.size, groups: groupBounds.size },
        detectedTopology: [...new Set(strategies.map(item => item.profile))], strategies, warnings,
        diagnostics: { ...diagnostics, fallbacks, global: options.global, orientation, orientationMs,
            ...options.timings, analysisMs, assessmentMs: performance.now() - assessmentStarted,
            totalMs: performance.now() - started },
    };
}

function boxIndexIntersects(a, b) {
    return a.x1 < b.x2 - 1e-7 && a.x2 > b.x1 + 1e-7 && a.y1 < b.y2 - 1e-7 && a.y2 > b.y1 + 1e-7;
}
