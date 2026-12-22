import { bodyRectangle, bounds, boxIndex, contains, crosses, rectangle, pack, score, spatialBalance, throughRectangle, visualRectangle } from './packing.js';
import { components, coreNumbers, structuralStats, transitScores } from './topology.js';
import { arrange, detectProfile } from './strategies.js';
import { arrangeEngineering, compactRedundant, redundantTier } from './engineering.js';

const weight = edge => 1 + Math.log2(Math.max(1, edge.physical || 1)) + (edge.speed >= 1e10 ? 1 : 0);

export function extractBackbone(blocks, adjacency) {
    const flow = transitScores(adjacency), peak = Math.max(1, ...flow.values());
    const cohesion = coreNumbers(adjacency);
    const byId = new Map(blocks.map(block => [block.id, block]));
    const structure = structuralStats([...adjacency.keys()], adjacency);
    const articulations = new Set(structure.articulation);
    const redundant = new Set(structure.biconnected.filter(part => part.length >= 3).flat());
    const bridges = new Set(structure.bridges.flat());
    const organized = blocks.some(block => block.group.some(item => item.group));
    return new Map(blocks.map(block => {
        const connections = adjacency.get(block.id);
        const strength = [...connections.values()].reduce((sum, edge) => sum + 1 + (edge.speed >= 1e10 ? 0.5 : 0), 0);
        const transit = (flow.get(block.id) || 0) / peak;
        const regions = [...connections.keys()].filter(id => byId.get(id).group.some(item => item.group)).length;
        const through = connections.size >= 2 && transit > 0.22;
        const transitLinks = [...connections.keys()].filter(id => byId.get(id).backbone || adjacency.get(id).size > 1).length;
        const resilientTransit = transitLinks >= 2 && (cohesion.get(block.id) >= 2 && redundant.has(block.id) || articulations.has(block.id) && bridges.has(block.id));
        const evidence = regions >= 2 || (organized ? connections.size >= 3 && transitLinks >= 2 : resilientTransit);
        const core = block.backbone || through && evidence;
        const attachmentStrength = organized ? [...connections.values()].reduce((sum, edge) => sum + weight(edge), 0) : strength;
        return [block.id, { priority: attachmentStrength + transit * 4 + regions * 2, core, resilientTransit, kCore: cohesion.get(block.id),
            confidence: block.backbone ? 0.9 : through ? Math.min(0.85, 0.5 + transit * 0.35) : 0 }];
    }));
}

const translate = (point, offset) => ({ x: point.x + offset.x, y: point.y + offset.y });

function induced(items, adjacency) {
    const ids = new Set(items.map(item => item.id));
    return new Map(items.map(item => [item.id, new Map([...adjacency.get(item.id)].filter(([id]) => ids.has(id)))]));
}

function backboneAxis(items, graph, gap, horizontal) {
    if (items.length < 2 || items.some(item => item.fixed || graph.get(item.id).size > 2)) return null;
    const first = items.find(item => graph.get(item.id).size === 1);
    if (!first) return null;
    const line = new Map(), byId = new Map(items.map(item => [item.id, item]));
    let cursor = 0, current = first;
    while (current) {
        const size = horizontal ? current.w : current.h;
        cursor += size / 2;
        line.set(current.id, horizontal ? { x: cursor, y: 0 } : { x: 0, y: cursor });
        cursor += size / 2 + gap;
        current = byId.get([...graph.get(current.id).keys()].find(id => !line.has(id)));
    }
    return line.size === items.length ? line : null;
}

function placeAlongAxis(members, trunk, local, links, occupied, pending, horizontal, gap) {
    const along = horizontal ? 'x' : 'y', across = horizontal ? 'y' : 'x';
    const width = horizontal ? 'w' : 'h', height = horizontal ? 'h' : 'w';
    const trunkIds = new Set(trunk.map(block => block.id));
    const corridor = Math.max(...trunk.map(block => block[height] / 2));
    const attachments = members.filter(block => pending.has(block)).flatMap(block => {
        const ports = links.get(block.id).filter(link => trunkIds.has(link.id)).map(link => ({
            coordinate: local.get(link.id)[along] + link.to[along] - link.from[along],
            strength: link.strength,
        })).sort((a, b) => a.coordinate - b.coordinate);
        if (!ports.length) return [];
        const middle = ports.reduce((sum, port) => sum + port.strength, 0) / 2;
        let weight = 0;
        const preferred = ports.find(port => (weight += port.strength) >= middle).coordinate;
        return [{ block, preferred, span: Math.min(3, ports.length) }];
    }).sort((a, b) => a.preferred - b.preferred || a.block.id.localeCompare(b.block.id));
    const rows = [-1, 1].map(side => ({ side, right: -Infinity, area: 0 }));
    const total = attachments.reduce((sum, { block }) => sum + block.w * block.h, 0);
    for (const { block, preferred, span } of attachments) {
        const candidates = rows.map(row => {
            const position = Math.max(preferred, row.right + gap + block[width] / 2);
            const point = { [along]: position, [across]: row.side * (corridor + gap * span + block[height] / 2) };
            const cost = Math.abs(position - preferred) + gap * (row.area / Math.max(1, total));
            return { row, position, point, cost };
        }).sort((a, b) => a.cost - b.cost);
        const choice = candidates.find(({ point }) => !occupied.overlaps(rectangle(block, point, gap / 3), true));
        if (!choice) continue;
        choice.row.right = choice.position + block[width] / 2;
        choice.row.area += block.w * block.h;
        local.set(block.id, choice.point);
        occupied.insert({ ...rectangle(block, choice.point, gap / 3), id: block.id });
        pending.delete(block);
    }
}

export async function planBackbone(blocks, adjacency, routes, rank, options, engines, limit) {
    const byId = new Map(blocks.map(block => [block.id, block]));
    const points = new Map(), diagnostics = [];
    const direction = options.orientation === 'horizontal';
    const anchor = limit ? { x: (limit.x1 + limit.x2) / 2, y: (limit.y1 + limit.y2) / 2 } : { x: 0, y: 0 };
    const links = new Map(blocks.map(block => [block.id, []]));
    for (const link of routes) {
        links.get(link.source).push({ id: link.target, from: link.from, to: link.to, strength: weight(link) });
        links.get(link.target).push({ id: link.source, from: link.to, to: link.from, strength: weight(link) });
    }
    const groups = components(blocks.map(item => item.id), adjacency).sort((a, b) => b.length - a.length);
    const rowWidth = Math.max(options.groupGap * 8, Math.sqrt(blocks.reduce((sum, block) =>
        sum + (block.w + options.groupGap) * (block.h + options.groupGap), 0)) * 1.6);
    let shelfX = 0, shelfY = 0, shelfHeight = 0;
    for (const part of groups) {
        const members = part.map(id => byId.get(id)), graph = induced(members, adjacency);
        const roles = Object.fromEntries(members.filter(item => item.backbone)
            .map(item => [item.id, { role: 'Core', confidence: rank.get(item.id).confidence }]));
        const profile = detectProfile(members, graph, roles);
        const tier = options.segmented && members.length <= 120 && members.some(item => item.gateway)
            ? redundantTier(members.map(item => ({ ...item, group: false })), graph) : null;
        if (tier) {
            const began = performance.now();
            const local = compactRedundant(members, graph, tier, { ...options, macro: true, gap: options.groupGap });
            if (local) {
                const area = bounds(members.map(block => rectangle(block, local.get(block.id))));
                if (shelfX && shelfX + area.w > rowWidth) { shelfX = 0; shelfY += shelfHeight + options.groupGap * 2; shelfHeight = 0; }
                const shift = { x: anchor.x + shelfX - rowWidth / 2 + area.w / 2 - area.x,
                    y: anchor.y + shelfY + area.h / 2 - area.y };
                for (const [id, point] of local) points.set(id, translate(point, shift));
                shelfX += area.w + options.groupGap * 2; shelfHeight = Math.max(shelfHeight, area.h);
                diagnostics.push({ profile: 'hierarchy', planned: 'segmented redundant tier', actual: 'segmented redundant tier', backbone: true,
                    members: part, skeleton: tier.roots, placement: 'layered-segments', elapsedMs: performance.now() - began });
                continue;
            }
        }
        const core = members.filter(item => rank.get(item.id).core || item.fixed);
        if (profile === 'ring' || profile === 'leaf-spine') core.splice(0, core.length, ...members);
        const skeleton = new Set(core.map(item => item.id));
        if (core.length > 1 && skeleton.size < members.length) {
            // Keep the transit path to each chosen centre, then retain all
            // actual links among those vertices, including redundant paths.
            const predecessor = new Map([[core[0].id, null]]), queue = [core[0].id];
            for (let i = 0; i < queue.length; i++) {
                const id = queue[i];
                for (const next of graph.get(id).keys()) {
                    if (predecessor.has(next)) continue;
                    predecessor.set(next, id); queue.push(next);
                }
            }
            for (const member of core) {
                for (let id = predecessor.get(member.id); id != null && !skeleton.has(id); id = predecessor.get(id)) skeleton.add(id);
            }
        }
        const strategy = options.strategy;
        const groupBlocks = members.filter(block => block.group.some(item => item.group));
        const roots = core.filter(block => !block.fixed && block.group.length === 1 && !block.group[0].group);
        const macroEdges = members.reduce((sum, block) => sum + graph.get(block.id).size, 0) / 2;
        if (options.engineering && strategy === 'backbone-first' && groupBlocks.length >= 2
            && members.length >= 4 && roots.length >= 1 && roots.length <= 4
            && !members.some(block => block.fixed) && ['hierarchy', 'mesh', 'hub'].includes(profile)
            && macroEdges <= members.length * 2) {
            const began = performance.now();
            const local = arrangeEngineering(members, graph, { profile: 'hierarchy', roots: roots.map(block => block.id) },
                { ...options, gap: options.groupGap, levelGap: Math.max(options.levelGap, options.groupGap * 2) });
            const area = bounds(members.map(block => rectangle(block, local.get(block.id))));
            if (shelfX > 0 && shelfX + area.w > rowWidth) {
                shelfX = 0;
                shelfY += shelfHeight + options.groupGap * 2;
                shelfHeight = 0;
            }
            const shift = { x: anchor.x + shelfX - rowWidth / 2 + area.w / 2 - area.x,
                y: anchor.y + shelfY + area.h / 2 - area.y };
            for (const [id, point] of local) points.set(id, translate(point, shift));
            shelfX += area.w + options.groupGap * 2;
            shelfHeight = Math.max(shelfHeight, area.h);
            diagnostics.push({ profile: 'hierarchy', planned: 'network tiers', actual: 'network tiers', backbone: true,
                members: part, skeleton: roots.map(block => block.id), placement: 'layered-segments',
                elapsedMs: performance.now() - began });
            continue;
        }
        const compound = strategy === 'compound-layered' || strategy === 'compound-force' || !skeleton.size;
        const trunk = compound ? members : members.filter(item => skeleton.has(item.id));
        const trunkGraph = induced(trunk, graph);
        const trunkProfile = detectProfile(trunk, trunkGraph, roles);
        const use = strategy === 'compound-layered' ? 'hierarchy' : strategy === 'compound-force'
            || strategy === 'multi-center' && trunk.length >= 4 && ['hierarchy', 'mesh'].includes(trunkProfile)
            ? 'mesh' : trunkProfile;
        const began = performance.now();
        const engine = { profile: use, planned: use, backbone: true };
        // Reserve room on the skeleton for the segments that will attach to it.
        // Shared segments contribute proportionally to their attachment points.
        const reserved = new Map();
        for (const member of compound ? [] : members.filter(item => !skeleton.has(item.id))) {
            const peers = [...graph.get(member.id).keys()].filter(id => skeleton.has(id));
            for (const id of peers) reserved.set(id, (reserved.get(id) || 0) + member.w * member.h / peers.length);
        }
        const footprints = trunk.map(item => {
            const margin = Math.sqrt(reserved.get(item.id) || 0);
            return margin ? { ...item, w: item.w + margin, h: item.h + margin } : item;
        });
        const axis = options.strategy === 'backbone-first' && !compound && use !== 'leaf-spine'
            ? backboneAxis(footprints, trunkGraph, options.groupGap, direction) : null;
        if (axis) engine.actual = 'backbone-axis';
        const local = axis || await arrange(footprints, trunkGraph, use, roles,
            { ...options, gap: options.groupGap, levelGap: Math.max(options.groupGap * 2, options.levelGap), respectTiers: false, engineRun: engine }, engines);
        const fixed = members.filter(block => block.fixed);
        const center = bounds(trunk.map(block => rectangle(block, local.get(block.id))));
        const fixedSeed = fixed.find(block => local.has(block.id));
        const offset = fixedSeed ? { x: fixedSeed.x - local.get(fixedSeed.id).x, y: fixedSeed.y - local.get(fixedSeed.id).y }
            : { x: -center.x, y: -center.y };
        for (const block of trunk) local.set(block.id, block.fixed ? block : translate(local.get(block.id), offset));
        const occupied = boxIndex();
        for (const block of trunk) occupied.insert({ ...rectangle(block, local.get(block.id), options.groupGap / 3), id: block.id });
        const pending = new Set(members.filter(block => !local.has(block.id)));
        if (axis) placeAlongAxis(members, trunk, local, links, occupied, pending, direction, options.groupGap);
        const centerLoad = new Map(trunk.map(block => [block.id, Array(8).fill(0)]));
        const trunkCenter = fixedSeed || { x: 0, y: 0 };
        const radial = strategy === 'multi-center' || ['ring', 'hub', 'mesh'].includes(use);
        const angles = radial ? [0, 4, 2, 6, 1, 5, 3, 7] : direction ? [2, 6, 1, 5, 3, 7, 0, 4] : [0, 4, 1, 5, 3, 7, 2, 6];
        const corridors = boxIndex();
        const edgeBounds = (p, q) => ({
            x1: Math.min(p.x, q.x) - 0.01, y1: Math.min(p.y, q.y) - 0.01,
            x2: Math.max(p.x, q.x) + 0.01, y2: Math.max(p.y, q.y) + 0.01,
        });
        function connect(block, at, peers) {
            for (const link of peers) {
                const p = translate(at, link.from), q = translate(local.get(link.id), link.to);
                corridors.insert({ ...edgeBounds(p, q), p, q, source: block.id, target: link.id });
            }
        }
        if (strategy === 'multi-center') {
            for (const member of members.filter(item => local.has(item.id))) {
                connect(member, local.get(member.id), links.get(member.id).filter(link => local.has(link.id) && link.id < member.id));
            }
        }
        while (pending.size) {
            const attached = block => links.get(block.id).filter(link => local.has(link.id));
            // The strongest available frontier vertex goes first. IDs break ties
            // via stable block order, independently of incoming coordinates.
            const frontier = [...pending].map(block => ({ block, attached: attached(block) }));
            frontier.sort((a, b) => Number(Boolean(b.attached.length)) - Number(Boolean(a.attached.length))
                || b.attached.length - a.attached.length || b.block.w * b.block.h - a.block.w * a.block.h);
            const { block, attached: anchors } = frontier[0];
            const primary = anchors.slice().sort((a, b) => b.strength - a.strength)[0];
            const root = primary ? byId.get(primary.id) : trunk[0], pivot = local.get(root.id);
            const load = centerLoad.get(root.id) || Array(8).fill(0);
            const total = anchors.reduce((sum, link) => sum + link.strength, 0);
            const target = total ? anchors.reduce((point, link) => {
                const peer = local.get(link.id);
                point.x += (peer.x + link.to.x - link.from.x) * link.strength / total;
                point.y += (peer.y + link.to.y - link.from.y) * link.strength / total;
                return point;
            }, { x: 0, y: 0 }) : pivot;
            let best, bestCost = Infinity, chosen = 0;
            for (const sector of angles) {
                const angle = sector * Math.PI / 4, dx = Math.cos(angle), dy = Math.sin(angle);
                const clearance = Math.abs(dx) * (root.w + block.w) / 2 + Math.abs(dy) * (root.h + block.h) / 2;
                for (const lane of [1, 1.5, 2.2, 3.2, 4.5, 6.5]) {
                    const reach = (clearance + options.groupGap) * lane;
                    const at = { x: target.x + dx * reach, y: target.y + dy * reach };
                    const box = rectangle(block, at, options.groupGap / 3);
                    if (occupied.overlaps(box, true)) continue;
                    let cost = reach / 3 + load[sector] * options.groupGap
                        + Math.hypot(at.x - trunkCenter.x, at.y - trunkCenter.y) * 0.09
                        + (!radial ? Math.abs(direction ? dx : dy) * options.groupGap * 0.85 : 0);
                    for (const link of anchors) {
                        const p = translate(at, link.from), q = translate(local.get(link.id), link.to);
                        cost += Math.hypot(p.x - q.x, p.y - q.y) * link.strength;
                        const area = edgeBounds(p, q);
                        if (strategy === 'multi-center') {
                            for (const route of corridors.overlaps(area)) {
                                if (route.source !== link.id && route.target !== link.id && crosses(p, q, route.p, route.q)) {
                                    cost += options.groupGap * 5;
                                }
                            }
                        }
                        for (const other of occupied.overlaps(area)) {
                            if (other.id !== link.id && throughRectangle(p, q, other)) cost += options.groupGap * 13;
                        }
                    }
                    if (strategy === 'multi-center') {
                        for (const route of corridors.overlaps(box)) {
                            if (throughRectangle(route.p, route.q, box)) cost += options.groupGap * 13;
                        }
                    }
                    if (cost < bestCost) { best = at; bestCost = cost; chosen = sector; }
                    if (strategy !== 'multi-center') break;
                }
            }
            const at = best || target;
            local.set(block.id, at);
            if (strategy === 'multi-center') connect(block, at, anchors);
            occupied.insert({ ...rectangle(block, at, options.groupGap / 3), id: block.id });
            centerLoad.set(root.id, load);
            load[chosen] += 1;
            pending.delete(block);
        }
        const area = bounds(members.map(block => rectangle(block, local.get(block.id))));
        if (shelfX > 0 && shelfX + area.w > rowWidth) {
            shelfX = 0; shelfY += shelfHeight + options.groupGap * 2; shelfHeight = 0;
        }
        const shift = fixed.length ? { x: 0, y: 0 } : {
            x: anchor.x + shelfX - rowWidth / 2 + area.w / 2 - area.x,
            y: anchor.y + shelfY + area.h / 2 - area.y,
        };
        for (const [id, point] of local) points.set(id, translate(point, shift));
        if (!fixed.length) {
            shelfX += area.w + options.groupGap * 2;
            shelfHeight = Math.max(shelfHeight, area.h);
        }
        diagnostics.push({ ...engine, members: members.map(block => block.id), skeleton: trunk.map(block => block.id),
            placement: compound ? 'compound' : axis ? 'axis' : radial ? 'sector' : 'bilateral', elapsedMs: performance.now() - began });
    }
    return { points, diagnostics };
}

export function placeBackbone(blocks, initial, routes, rank, options, limit, obstacles = [], skeletons = []) {
    if (!blocks.length) return { points: new Map(), method: 'empty', trials: 0, accepted: 0 };
    const byId = new Map(blocks.map(block => [block.id, block]));
    const ordered = blocks.map(block => ({ ...block,
        priority: Number(rank.get(block.id).core) * 10000 + rank.get(block.id).priority }));
    const preserveStructure = options.strategy === 'structure';
    const current = new Map(blocks.map(block => [block.id, block]));
    const seeded = new Map(blocks.map(block => [block.id, initial.get(block.id) || block]));
    const along = options.orientation === 'horizontal' ? 'x' : 'y';
    const across = along === 'x' ? 'y' : 'x';
    const axes = preserveStructure ? [] : skeletons.filter(run => run.actual === 'backbone-axis').map(run =>
        run.skeleton.slice().sort((a, b) => initial.get(a)[along] - initial.get(b)[along]));
    const followsAxes = points => axes.every(axis => axis.every((id, i) => !i ||
        points.get(id)[along] > points.get(axis[i - 1])[along]
        && Math.abs(points.get(id)[across] - points.get(axis[0])[across]) <= 1e-6));
    const protectedIds = new Set(skeletons.filter(run => run.placement === 'layered-segments').flatMap(run => run.members));
    for (const id of skeletons.filter(run => run.actual === 'backbone-axis'
        || options.strategy === 'backbone-first' && run.placement !== 'compound'
            && run.skeleton.length >= 2 && (run.skeleton.length < run.members.length
                || ['ring', 'leaf-spine'].includes(run.profile))).flatMap(run => run.skeleton)) protectedIds.add(id);
    let requireAxes = axes.length > 0;
    const connected = new Map(blocks.map(block => [block.id, []]));
    for (const route of routes) {
        connected.get(route.source).push({ route, self: route.from, peer: route.to, id: route.target });
        connected.get(route.target).push({ route, self: route.to, peer: route.from, id: route.source });
    }
    const weights = options.intent === 'crossings' ? { crossing: 12, corridor: 24, length: 1.15, area: 0.65 }
        : { crossing: 8, corridor: 24, length: 1.25, area: 1.10 };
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
        const cores = blocks.filter(block => rank.get(block.id).core && connected.get(block.id).length);
        const regions = blocks.filter(block => connected.get(block.id).length && block.group.some(item => item.group));
        const centroid = items => {
            const weight = items.reduce((sum, item) => sum + Math.sqrt(item.w * item.h), 0);
            return items.reduce((point, item) => {
                const p = points.get(item.id), f = Math.sqrt(item.w * item.h) / weight;
                return { x: point.x + p.x * f, y: point.y + p.y * f };
            }, { x: 0, y: 0 });
        };
        const b = centroid(cores), r = centroid(regions);
        const backboneOffset = cores.length && regions.length ? Math.hypot(b.x - r.x, b.y - r.y) / Math.hypot(area.w, area.h) : 0;
        const cost = length * weights.length / count + diagonal * 0.17 / count + corridor * weights.corridor * gap / count
            + crossing * weights.crossing * gap / Math.max(1, Math.sqrt(pairs.length))
            + weights.area * scale * (1 + 0.22 * Math.max(0, aspect - 2.3) + 0.65 * balance - 0.22 * density)
            + scale * Math.max(0, backboneOffset - 0.38) * (preserveStructure ? 0.05 : 0.18)
            + (preserveStructure ? displacement * 0.9 / blocks.length : 0);
        return { cost, corridor, crossing, length, balance, backboneOffset, displacement, width: area.w, height: area.h };
    }
    let best, metrics, method, trials = 0, accepted = 0;
    const audit = [];
    function consider(name, points) {
        if (requireAxes && !followsAxes(points)) return;
        if (best && [...protectedIds].some(id => Math.hypot(points.get(id).x - best.get(id).x,
            points.get(id).y - best.get(id).y) > 1e-6)) return;
        const measured = evaluate(points);
        if (metrics && measured.cost >= metrics.cost - 1e-6) return;
        best = points; metrics = measured; method = name; accepted++;
    }
    function propose(name, desired) {
        trials++;
        const began = performance.now();
        const packed = pack([...ordered, ...obstacles], desired, limit, gap, options.grid, {
            repairAtObstacle: preserveStructure,
            cost: (item, point, placed) => (connected.get(item.id) || []).reduce((sum, link) => {
                const other = placed.get(link.id) || desired.get(link.id);
                return other ? sum + Math.hypot(point.x + link.self.x - other.x - link.peer.x,
                    point.y + link.self.y - other.y - link.peer.y) * 0.08 : sum;
            }, 0),
        });
        if (options.audit) {
            const moved = packed && blocks.filter(block => {
                const previous = desired.get(block.id), next = packed.get(block.id);
                return Math.hypot(previous.x - next.x, previous.y - next.y) > 1e-6;
            });
            audit.push({ name, elapsedMs: performance.now() - began, moved: moved?.length,
                skeletonMoved: moved?.filter(block => rank.get(block.id).core).length,
                before: evaluate(desired), after: packed && evaluate(packed),
                beforePoints: Object.fromEntries(desired), afterPoints: packed && Object.fromEntries(packed) });
        }
        if (!packed) return;
        for (const obstacle of obstacles) packed.delete(obstacle.id);
        consider(name, packed);
    }
    propose(preserveStructure ? 'original-centres' : 'topology', preserveStructure ? current : seeded);
    if (!best && requireAxes) {
        requireAxes = false;
        propose('axis-conflict-repair', seeded);
    }
    if (!best) return { points: seeded, method: 'bounded-section', trials, accepted, audit };
    if (blocks.length > 150 || !routes.length) return { points: best, method, trials, accepted, metrics, audit, protected: protectedIds, relaxedAxis: axes.length > 0 && !requireAxes };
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
    for (let i = 0; i < compounds.length; i++) {
        const a = compounds[i], toward = barycenter(a, best);
        const b = compounds.slice(i + 1).sort((left, right) => {
            const distance = item => Math.hypot(best.get(item.id).x - toward.x, best.get(item.id).y - toward.y);
            return distance(left) - distance(right);
        })[0];
        if (!b) continue;
        const aPoint = best.get(b.id), bPoint = best.get(a.id);
        const aBox = rectangle(a, aPoint, gap / 4), bBox = rectangle(b, bPoint, gap / 4);
        const occupied = boxIndex();
        if (!contains(limit, rectangle(a, aPoint)) || !contains(limit, rectangle(b, bPoint))) continue;
        for (const other of [...blocks, ...obstacles]) {
            if (other.id !== a.id && other.id !== b.id) occupied.insert(rectangle(other, best.get(other.id) || other, gap / 4));
        }
        if (occupied.overlaps(aBox, true)) continue;
        occupied.insert(aBox);
        // Each candidate sees the same fixed environment. No secondary packing
        // is allowed to move the backbone or nearby groups during this trial.
        if (occupied.overlaps(bBox, true)) continue;
        trials++;
        const desired = new Map(best);
        desired.set(a.id, aPoint);
        desired.set(b.id, bPoint);
        consider('segment-swap', desired);
    }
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
    // Swapping two neighbours is useful when each has a clear place on the
    // opposite side of the other's attachment. Test the swap against the
    // existing corridors without repacking the rest of the map.
    for (const block of compounds) {
        const at = best.get(block.id);
        const neighbours = peripheral.filter(other => other !== block).sort((a, b) => {
            const p = best.get(a.id), q = best.get(b.id);
            return Math.hypot(p.x - at.x, p.y - at.y) - Math.hypot(q.x - at.x, q.y - at.y);
        }).slice(0, 3);
        for (const other of neighbours) {
            const first = best.get(block.id), second = best.get(other.id);
            const firstBox = rectangle(block, second, gap / 4), secondBox = rectangle(other, first, gap / 4);
            if (!contains(limit, rectangle(block, second)) || !contains(limit, rectangle(other, first))) continue;
            const occupied = boxIndex();
            for (const item of blocks) {
                if (item !== block && item !== other) occupied.insert(rectangle(item, best.get(item.id), gap / 4));
            }
            for (const obstacle of obstacles) occupied.insert(rectangle(obstacle, obstacle, gap / 4));
            if (occupied.overlaps(firstBox, true) || occupied.overlaps(secondBox, true)) continue;
            occupied.insert(firstBox);
            if (occupied.overlaps(secondBox, true)) continue;
            const desired = new Map(best);
            desired.set(block.id, second); desired.set(other.id, first);
            trials++;
            consider('neighbour-swap', desired);
        }
    }
    // Search the geometry of whole regions, including transit regions. Moving
    // only peripheral vertices cannot untangle a misplaced multi-centre trunk.
    // Do not repack: every trial has the same fixed environment and keeps the
    // internal coordinates and port offsets of each region exactly unchanged.
    if (!preserveStructure && options.engineering && blocks.length <= 150) {
        const began = performance.now(), before = { ...metrics };
        // A deterministic work budget, rather than a wall-clock cutoff,
        // preserves reproducibility on dense quotient graphs as well.
        const budget = Math.min(1200, Math.max(32, Math.floor(1600000 / Math.max(1, pairs.length))));
        let searchTrials = 0;
        const movable = order.filter(block => !protectedIds.has(block.id)).slice(0, 32);
        const better = next => next.corridor < metrics.corridor
            || next.corridor === metrics.corridor && (next.crossing < metrics.crossing
                || next.crossing === metrics.crossing && next.cost < metrics.cost - 1e-6);
        const valid = (block, at, points, omitted = new Set()) => {
            if (!contains(limit, rectangle(block, at))) return false;
            const box = rectangle(block, at, gap / 3);
            return ![...blocks, ...obstacles].some(other => other.id !== block.id && !omitted.has(other.id)
                && (() => { const b = rectangle(other, points.get(other.id) || other, gap / 3);
                    return box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1; })());
        };
        const trial = points => {
            if (searchTrials >= budget) return false;
            if (requireAxes && !followsAxes(points)) return false;
            searchTrials++;
            trials++;
            const next = evaluate(points);
            if (!better(next)) return false;
            best = points; metrics = next; method = 'region-corridors'; accepted++;
            return true;
        };
        let passes = 0;
        search: for (; passes < 2; passes++) {
            const prior = accepted;
            for (const block of movable) {
                const at = best.get(block.id), target = barycenter(block, best);
                const peers = [...new Set(connected.get(block.id).map(link => link.id))]
                    .map(id => byId.get(id));
                const sites = [target, { x: at.x, y: target.y }, { x: target.x, y: at.y }];
                for (const peer of peers) {
                    const p = best.get(peer.id);
                    const dx = (block.w + peer.w) / 2 + gap;
                    const dy = (block.h + peer.h) / 2 + gap;
                    for (const side of [-1, 1]) {
                        for (const y of [p.y, target.y, at.y]) sites.push({ x: p.x + side * dx, y });
                        for (const x of [p.x, target.x, at.x]) sites.push({ x, y: p.y + side * dy });
                    }
                }
                for (const site of sites) {
                    const p = options.grid ? { x: Math.round(site.x / options.grid) * options.grid,
                        y: Math.round(site.y / options.grid) * options.grid } : site;
                    if (Math.hypot(p.x - at.x, p.y - at.y) < 1e-6 || !valid(block, p, best)) continue;
                    const proposal = new Map(best); proposal.set(block.id, p); trial(proposal);
                    if (searchTrials >= budget) break search;
                }
            }
            // Barycentric moves can be blocked by the very region that should
            // exchange places with this one. Test exact, collision-free swaps.
            for (const a of movable) for (const b of movable.filter(b => a.id < b.id)
                .sort((b, c) => Math.hypot(best.get(a.id).x - best.get(b.id).x, best.get(a.id).y - best.get(b.id).y)
                    - Math.hypot(best.get(a.id).x - best.get(c.id).x, best.get(a.id).y - best.get(c.id).y)).slice(0, 8)) {
                const p = best.get(a.id), q = best.get(b.id);
                const proposal = new Map(best); proposal.set(a.id, q); proposal.set(b.id, p);
                if (valid(a, q, proposal) && valid(b, p, proposal)) trial(proposal);
                if (searchTrials >= budget) break search;
            }
            if (accepted === prior) break;
        }
        audit.push({ name: 'region-corridors', before, after: { ...metrics }, passes, budget, trials: searchTrials,
            elapsedMs: performance.now() - began, movable: movable.length });
    }
    return { points: best, method, trials, accepted, metrics, audit, protected: protectedIds, relaxedAxis: axes.length > 0 && !requireAxes };
}

export function orientGroups(graph, groupPlans, positions, groupBounds, limit, intent = 'balanced', protectedNodes = new Set()) {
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
        if (!nodes.length || nodes.some(item => item.fixed || protectedNodes.has(item.id))) continue;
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
                if (!node.coordinateMissing && Math.hypot(at.x - node.x, at.y - node.y) <= 1e-6) trialNodes.delete(node.id);
                else trialNodes.set(node.id, at);
            }
            if (!valid) continue;
            for (const group of groups.slice().reverse()) {
                const frame = groupBounds.get(group.id);
                const center = transform(frame);
                const members = graph.children.get(group.id).filter(item => item.visible !== false && (!item.shape || item.portal));
                const boxes = members.map(item => item.group ? rectangle(trialGroups.get(item.id) || item)
                    : visualRectangle(item, trialNodes.get(item.id) || item));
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
