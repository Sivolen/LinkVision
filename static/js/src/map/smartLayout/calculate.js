import { analyzeUnorganized, communities, components, groupGateways, networkRoles, normalize, structuralStats } from './topology.js';
import { arrange, detectProfile } from './strategies.js';
import { bodyRectangle, bounds, boxIndex, contains, crosses, pack, rectangle, score, throughRectangle, visualRectangle } from './packing.js';
import { extractBackbone, orientGroups, placeBackbone, planBackbone } from './backbone.js';
import { placeIncremental, refineCorridors, refineCrossings } from './refinement.js';
import { routeDiagram } from './routing.js';
import { segmentRoutingObstacles } from './segments.js';
import { engineeringProfile, arrangeEngineering, measureEngineering, assignEngineeringRoles, redundantTier, compactRedundant } from './engineering.js';
import { accessRegions, arrangeAccessTree, orientSpatialBlocks, spatialPlacement } from './spatial.js';

const profiles = ['auto', 'leaf-spine', 'hierarchy', 'ring', 'hub', 'mesh', 'cluster', 'grid', 'circle'];
const modes = ['preserve', 'hybrid', 'full', 'incremental'];

function optionsFrom(settings, seed, mode) {
    const distance = (key, fallback) => Math.min(300, Math.max(12, Number(settings[key]) || fallback));
    const permitted = ['backbone-first', 'compound-layered', 'compound-force', 'multi-center', 'spatial'];
    if (mode === 'hybrid') permitted.push('structure');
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
        strategy: permitted.includes(settings.strategy) ? settings.strategy : mode === 'hybrid' ? 'structure' : 'backbone-first',
        audit: settings.audit === true,
        engineering: settings.engineering !== false && ['hybrid', 'full'].includes(mode),
        redundantGeometry: settings.redundantGeometry === true,
        compactStyle: settings.compactStyle,
        segmented: settings.segmented === true,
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

function packingSummary(items, edges, points) {
    const byId = new Map(items.map(item => [item.id, points.get(item.id) || item]));
    const area = bounds(items.map(item => rectangle(item, byId.get(item.id))));
    const lines = edges.filter(edge => byId.has(edge.source) && byId.has(edge.target))
        .map(edge => [edge.source, edge.target, byId.get(edge.source), byId.get(edge.target)]);
    let length = 0, crossings = 0;
    for (let i = 0; i < lines.length; i++) {
        const [a, b, p, q] = lines[i];
        length += Math.hypot(p.x - q.x, p.y - q.y);
        for (let j = i + 1; j < lines.length; j += Math.max(1, Math.ceil(lines.length / 300))) {
            const [c, d, r, s] = lines[j];
            if (a !== c && a !== d && b !== c && b !== d && crosses(p, q, r, s)) crossings++;
        }
    }
    return { area: area.w * area.h, width: area.w, height: area.h, length, crossings };
}

// Independent components retain their internal geometry. Try compact shelf
// arrangements using the measured component rectangles, with the main
// component first and the standalone-device grid last.
function packComponents(blocks, adjacency, points, gap, isolates) {
    const byId = new Map(blocks.map(block => [block.id, block]));
    const parts = components(blocks.map(block => block.id), adjacency).map(ids => {
        const members = ids.map(id => byId.get(id));
        const area = bounds(members.map(block => rectangle(block, points.get(block.id))));
        const isolated = members.every(block => block.group.every(item => isolates.has(item.id)));
        return { members, area, isolated, devices: members.reduce((sum, block) => sum + block.group.length, 0) };
    }).sort((a, b) => Number(a.isolated) - Number(b.isolated) || b.devices - a.devices);
    if (parts.length < 2) return points;
    const maxWidth = Math.max(...parts.map(part => part.area.w));
    const total = parts.reduce((sum, part) => sum + (part.area.w + gap) * (part.area.h + gap), 0);
    let best, bestCost = Infinity;
    const evaluate = (result, boxes) => {
        const area = bounds(boxes);
        const ratio = area.w / area.h;
        // Prefer balanced landscape maps for a viewport, while allowing a
        // portrait map when its actual area is substantially smaller.
        const cost = area.w * area.h * (1 + 0.65 * Math.abs(Math.log(ratio / 1.35)));
        if (cost < bestCost) { bestCost = cost; best = result; }
    };
    for (const target of [maxWidth, ...[0.85, 1.1, 1.4, 1.8].map(ratio => Math.max(maxWidth, Math.sqrt(total) * ratio))]) {
        const result = new Map(), boxes = [];
        let x = 0, y = 0, rowHeight = 0;
        for (const { members, area } of parts) {
            if (x && x + area.w > target) { x = 0; y += rowHeight + gap; rowHeight = 0; }
            for (const block of members) {
                const point = points.get(block.id);
                result.set(block.id, { x: point.x + x + area.w / 2 - area.x, y: point.y + y + area.h / 2 - area.y });
            }
            boxes.push(rectangle(area, { x: x + area.w / 2, y: y + area.h / 2 }));
            x += area.w + gap; rowHeight = Math.max(rowHeight, area.h);
        }
        evaluate(result, boxes);
    }
    // Main component and its smaller neighbors form one region. Try putting
    // the separate isolate grid to the right or below that entire region.
    const connected = parts.filter(part => !part.isolated), disconnected = parts.filter(part => part.isolated);
    if (connected.length && disconnected.length === 1) {
        const [main, ...minor] = connected;
        for (const minorBelow of [true, false]) for (const isolatesBelow of [true, false]) {
            const result = new Map(), boxes = [];
            const place = (part, x, y) => {
                const { area, members } = part;
                for (const block of members) {
                    const at = points.get(block.id);
                    result.set(block.id, { x: at.x + x + area.w / 2 - area.x, y: at.y + y + area.h / 2 - area.y });
                }
                boxes.push(rectangle(area, { x: x + area.w / 2, y: y + area.h / 2 }));
            };
            place(main, 0, 0);
            let offset = 0;
            for (const part of minor) {
                place(part, minorBelow ? offset : main.area.w + gap, minorBelow ? main.area.h + gap : offset);
                offset += (minorBelow ? part.area.w : part.area.h) + gap;
            }
            const connectedArea = bounds(boxes);
            place(disconnected[0], isolatesBelow ? 0 : connectedArea.w + gap, isolatesBelow ? connectedArea.h + gap : 0);
            evaluate(result, boxes);
        }
    }
    return best;
}

async function proposedPositions(items, edges, graph, roles, options, mode, parent, engines, strategies, plans, limit) {
    const byId = new Map(items.map(item => [item.id, item]));
    const adjacency = connect(items, edges);
    if (mode === 'incremental') return placeIncremental(items, adjacency, graph, roles, options, parent, limit, engines, strategies);
    const eligible = items.filter(item => !item.shape && item.visible !== false);
    const ids = eligible.map(item => item.id);
    const parts = ['grid', 'circle'].includes(options.profile) && ids.length ? [ids] : components(ids, connect(eligible, edges));
    // Isolated devices are one separate temporary block, never scattered
    // among the independent connected components.
    const isolated = options.engineering && options.profile === 'auto' && ['full', 'hybrid'].includes(mode)
        ? parts.filter(part => part.length === 1 && !adjacency.get(part[0]).size && !byId.get(part[0]).fixed && !byId.get(part[0]).group).flat() : [];
    const isolates = new Set(isolated);
    const orderedParts = options.engineering
        ? parts.filter(part => !isolates.has(part[0])).sort((a, b) => b.length - a.length) : parts;
    if (isolated.length) orderedParts.push(isolated);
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
    const blocks = [], relations = [], owners = new Map(), structural = new Set();
    const inferEngineering = (members, local, profile) => {
        if (!options.engineering || options.profile !== 'auto' || !['full', 'hybrid'].includes(mode) || options.strategy === 'structure') return null;
        // A grouped segment with several independent border devices has
        // external port constraints. Keep the compound solver and its
        // gateway optimization available for these segments.
        if (parent) {
            const ids = new Set(members.map(item => item.id));
            const gateways = members.filter(item => [...(graph.adjacency.get(item.id)?.keys() || [])]
                .some(peer => !ids.has(peer)));
            if (gateways.length > 1) return null;
        }
        return engineeringProfile(members, local, roles, profile);
    };
    for (const part of orderedParts) {
        const members = part.map(id => byId.get(id));
        const local = connect(members, [...new Set(members.flatMap(item => [...adjacency.get(item.id).values()]))]);
        const profile = isolates.has(part[0]) ? 'grid' : options.profile === 'auto' || options.profile === 'cluster'
            ? detectProfile(members, local, roles) : options.profile;
        let engineering = !isolates.has(part[0]) && inferEngineering(members, local, profile);
        const redundant = (options.redundantGeometry || options.segmented) && !parent && options.engineering && members.length <= 120
            && profile !== 'leaf-spine' && !members.some(item => item.fixed || item.group)
            ? redundantTier(members, local) : null;
        // A tree of access switches can contain large local stars. Reserve
        // those fanout footprints as blocks rather than creating a single
        // exceptionally wide terminal tier.
        if (!parent && options.zeroTopology && engineering?.profile === 'hierarchy'
            && members.some(item => {
                const peers = [...local.get(item.id).keys()];
                const terminals = peers.filter(peer => local.get(peer).size === 1).length;
                return terminals >= 12 && terminals < peers.length && terminals >= peers.length * 0.6;
            })) engineering = null;
        const cluster = (options.profile === 'cluster' || options.profile === 'auto' && mode !== 'preserve'
            || options.profile === 'mesh' && members.length > 110)
            && members.length > 24 && ['mesh', 'hierarchy'].includes(profile);
        const communityIds = members.filter(item => !item.group).map(item => item.id);
        const zero = !parent && ['auto', 'cluster'].includes(options.profile) && options.zeroTopology;
        const clusteringStarted = performance.now();
        let communitiesInPart = [];
        if (!engineering && part.length >= 6 && ['auto', 'ring'].includes(options.profile)) {
            const ringAdjacency = connect(members, [...new Set(members.flatMap(item => [...local.get(item.id).values()]))]);
            for (const [a, b] of structuralStats(part, local).bridges) {
                ringAdjacency.get(a).delete(b); ringAdjacency.get(b).delete(a);
            }
            const rings = components(part, ringAdjacency).filter(ids =>
                ids.length >= 3 && ids.every(id => ringAdjacency.get(id).size === 2));
            if (rings.length > 1) {
                const ringOwner = new Map(rings.flatMap((ring, index) => ring.map(id => [id, index])));
                for (const branch of components(part.filter(id => !ringOwner.has(id)), local)) {
                    const attachments = branch.flatMap(id => [...local.get(id).keys()].filter(peer => ringOwner.has(peer)));
                    const internal = branch.reduce((sum, id) => sum + local.get(id).size, 0) - attachments.length;
                    if (options.engineering && attachments.length === 1 && internal === 2 * (branch.length - 1)) {
                        rings[ringOwner.get(attachments[0])].push(...branch);
                    }
                }
                communitiesInPart = rings;
            }
        }
        if ((!redundant || options.segmented) && !engineering && !communitiesInPart.length && cluster && !zero) {
            communitiesInPart = communities(communityIds, local, roles).filter(group => group.length >= 3);
        }
        options.timings.clusteringMs += performance.now() - clusteringStarted;
        const claimed = new Set(communitiesInPart.flat());
        let units = communitiesInPart.length
            ? [...communitiesInPart, ...part.filter(id => !claimed.has(id)).map(id => [id])] : [part];
        if ((!redundant || options.segmented) && !engineering && profile !== 'grid' && zero && (options.engineering || !communitiesInPart.length)) {
            const aligned = new Map();
            // Access switches with several terminal neighbors must keep
            // their fanout as a local geometric block. A transit switch may
            // itself be a backbone vertex, but its single-homed leaves
            // should never become independent backbone vertices.
            const fans = [];
            const fanMembers = new Set(communitiesInPart.flat());
            if (options.engineering) for (const id of part) {
                const item = byId.get(id);
                if (item.group || item.fixed || fanMembers.has(id)) continue;
                const neighbors = [...local.get(id).keys()];
                const terminals = neighbors.filter(peer => !fanMembers.has(peer) && !byId.get(peer).fixed && !byId.get(peer).group
                    && local.get(peer).size === 1);
                if (terminals.length < 3 || !options.segmented && neighbors.length - terminals.length > 3
                    && terminals.length < neighbors.length * 0.6) continue;
                const fan = [id, ...terminals];
                fans.push(fan);
                for (const member of fan) fanMembers.add(member);
            }
            for (const id of part) {
                const index = options.zeroMembership.get(id);
                if (index == null || redundant && options.segmented || byId.get(id).fixed || fanMembers.has(id)) continue;
                if (!aligned.has(index)) aligned.set(index, []);
                aligned.get(index).push(id);
            }
            const virtual = [...communitiesInPart, ...fans, ...[...aligned.values()].flatMap(unit => components(unit, local)).filter(unit => unit.length >= 2)];
            const covered = new Set(virtual.flat());
            units = [...virtual, ...part.filter(id => !covered.has(id)).map(id => [id])];
        } else if (mode !== 'preserve' && !['grid', 'circle'].includes(options.profile) && members.some(item => item.group)) {
            // User groups and known transit objects stay separate vertices
            // of the regional backbone, regardless of component density.
            const trunk = members.filter(item => item.group || item.fixed || ['Core', 'Border', 'Spine', 'Transit'].includes(roles[item.id]?.role)
                && roles[item.id].confidence >= 0.65);
            const ids = new Set(trunk.map(item => item.id));
            const loose = members.filter(item => !ids.has(item.id));
            units = [...trunk.map(item => [item.id]), ...components(loose.map(item => item.id),
                connect(loose, edges))];
        }
        if (zero && options.engineering && units.length > 1 && !engineering) {
            // Propagation can split a terminal tree into many two-device
            // communities. They have no independent transit role: attach each
            // pendant tree to its actual gateway before solving the macro graph.
            // A cyclic region or a region with two exit vertices stays intact.
            const owner = new Map(units.flatMap((unit, index) => unit.map(id => [id, index])));
            const additions = new Map(), absorbed = new Set();
            for (const [index, unit] of units.entries()) {
                if (unit.length > 3 || unit.some(id => byId.get(id).fixed || byId.get(id).group)) continue;
                const ids = new Set(unit);
                const outside = new Set(unit.flatMap(id => [...local.get(id).keys()].filter(peer => !ids.has(peer))));
                const internal = unit.reduce((sum, id) => sum + [...local.get(id).keys()].filter(peer => ids.has(peer)).length, 0) / 2;
                if (internal !== unit.length - 1 || outside.size !== 1) continue;
                const gateway = [...outside][0], target = owner.get(gateway);
                if (target === index || units[target].length !== 1 || local.get(gateway).size < 3
                    || byId.get(gateway).fixed || byId.get(gateway).group) continue;
                if (!additions.has(target)) additions.set(target, []);
                additions.get(target).push(...unit); absorbed.add(index);
            }
            units = units.flatMap((unit, index) => absorbed.has(index) ? [] : [[...unit, ...(additions.get(index) || [])]]);
        }
        if (options.strategy === 'spatial' && !parent && !engineering && members.length >= 25) {
            const regions = accessRegions(members, local);
            if (regions) units = regions;
        }
        for (const unit of units) {
            const group = unit.map(id => byId.get(id));
            const subgraph = connect(group, [...new Set(group.flatMap(item => [...local.get(item.id).values()]))]);
            const strategy = units.length > 1 && options.profile !== 'mesh' ? detectProfile(group, subgraph, roles) : profile;
            const specification = engineering || (strategy !== 'grid' && inferEngineering(group, subgraph, strategy));
            const chosenProfile = specification?.profile || strategy;
            const localStarted = performance.now();
            const engineRun = { id: JSON.stringify([parent?.id ?? null, unit[0]]), scope: parent?.id ?? null,
                profile: chosenProfile, confidence: options.profile === 'auto' ? (['ring', 'hub', 'leaf-spine'].includes(strategy) ? 0.85 : 0.6) : 1,
                planned: chosenProfile, nodes: group.filter(item => !item.group).length, groups: group.filter(item => item.group).length };
            const footprint = group.map(item => {
                if (!item.label) return item;
                const { x, y, w, h } = item.label;
                return { ...item, w: Math.max(item.w, 2 * Math.abs(x) + w), h: Math.max(item.h, 2 * Math.abs(y) + h) };
            });
            const compactPoints = redundant && !options.segmented && units.length === 1 && compactRedundant(group, subgraph, redundant, options);
            const isolateGrid = isolates.has(part[0]);
            const gridPoints = isolateGrid && (() => {
                const width = Math.max(...footprint.map(item => item.w)) + options.gap;
                const height = Math.max(...footprint.map(item => item.h)) + options.levelGap;
                const columns = Math.max(1, Math.ceil(Math.sqrt(footprint.length * height / width)));
                return new Map(footprint.map((item, index) => [item.id, { x: index % columns * width,
                    y: Math.floor(index / columns) * height }]));
            })();
            const gateway = (options.segmented || options.strategy === 'spatial') && units.length > 1 && specification?.profile === 'hub'
                && specification.roots.length === 1 && group.some(item => item.id === specification.roots[0]
                    && [...local.get(item.id).keys()].some(peer => !subgraph.get(item.id).has(peer))) ? specification.roots[0] : null;
            const spatialTree = options.strategy === 'spatial' && specification?.profile === 'hierarchy'
                ? await arrangeAccessTree(footprint, subgraph, options, graph, plans) : null;
            let points = spatialTree || compactPoints || gridPoints || specification && arrangeEngineering(footprint, subgraph, specification,
                gateway ? { ...options, openFan: true } : options);
            if (specification) options.engineeringPlans.push({ scope: parent?.id ?? null, items: footprint, adjacency: subgraph, specification, options: {
                gap: options.gap, orientation: options.orientation,
            } });
            if (points) {
                engineRun.actual = spatialTree ? 'spatial-access-tree' : compactPoints ? 'compact-redundant' : gridPoints ? 'grid' : specification.profile;
                engineRun.engineering = true;
                if (compactPoints) {
                    engineRun.redundantTier = redundant;
                    for (const id of redundant.roots) {
                        if (!byId.get(id).role && !['Core', 'Spine', 'Border'].includes(roles[id]?.role))
                            roles[id] = { role: 'Distribution', confidence: 0.85 };
                    }
                }
            } else {
                points = await arrange(footprint, subgraph, chosenProfile, roles, { ...options, engineRun }, engines);
                if (specification) engineRun.engineering = true;
            }
            options.timings.localMs += performance.now() - localStarted;
            const anchored = group.filter(item => item.fixed);
            if (anchored.length) {
                const center = average(anchored);
                const solverCenter = average(anchored.map(item => points.get(item.id) || item));
                const aligned = new Map([...points].map(([id, point]) => [id, {
                    x: point.x + center.x - solverCenter.x, y: point.y + center.y - solverCenter.y,
                }]));
                const packed = pack(group, aligned, limit, options.gap, options.grid,
                    ['hybrid', 'full'].includes(mode) ? {} : undefined);
                if (options.audit) options.localPacking.push({
                    scope: parent?.id ?? null,
                    members: group.map(item => item.id),
                    before: Object.fromEntries(aligned), after: packed && Object.fromEntries(packed),
                    metricsBefore: packingSummary(group, edges, aligned), metricsAfter: packed && packingSummary(group, edges, packed),
                });
                points = packed || new Map(group.map(item => [item.id, item]));
            }
            const geometry = bounds((options.engineering ? footprint : group).map(item => rectangle(item, points.get(item.id) || item)));
            strategies.push({ ...engineRun, elapsedMs: performance.now() - localStarted, width: geometry.w, height: geometry.h });
            const center = anchored.length ? geometry : average(group);
            const block = { ...geometry, ...center, id: `block:${blocks.length}`, points, geometry, group, fixed: !!anchored.length,
                backbone: group.some(item => item.backboneNodes?.length || ['Core', 'Spine', 'Border'].includes(roles[item.id]?.role)
                    && roles[item.id].confidence >= 0.65 || zero && zero.backbone.has(item.id)) };
            if (gateway && !anchored.length) {
                // Reserve a square covering every quarter-turn of the
                // fan. Artwork and labels remain upright after rotation.
                const size = Math.max(geometry.w, geometry.h) + options.gap;
                block.w = block.h = size;
                block.gateway = gateway;
            }
            if (!anchored.length && !engineRun.fallback && (compactPoints || specification || profile === 'grid' && isolates.has(part[0])
                || options.strategy === 'backbone-first' && ['ring', 'leaf-spine'].includes(strategy))) {
                for (const item of group) structural.add(item.id);
            }
            blocks.push(block);
            for (const item of group) owners.set(item.id, block.id);
        }
    }
    if (!parent && !graph.groups.size) options.segments = blocks.map(block => ({
        members: block.group.map(item => item.id), profile: block.group.every(item => isolates.has(item.id)) ? 'isolated' : 'engineering',
    }));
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
    const global = mode === 'hybrid' || mode === 'full';
    const backboneStarted = performance.now();
    const regionalOptions = parent && options.strategy !== 'structure' ? { ...options, strategy: 'backbone-first', intent: 'balanced' } : options;
    const obstacles = items.filter(item => item.shape && item.fixed);
    const spatial = global && blocks.length && regionalOptions.strategy === 'spatial'
        ? await spatialPlacement(blocks, blockGraph, relations, regionalOptions, engines, obstacles, limit, graph, plans) : null;
    const planned = spatial ? { points: spatial.points, diagnostics: spatial.diagnostics }
        : global && blocks.length ? await planBackbone(blocks, blockGraph, relations, rank,
            regionalOptions.strategy === 'spatial' ? { ...regionalOptions, strategy: 'multi-center' } : regionalOptions, engines, limit) : null;
    if (planned) {
        options.timings.backboneMs += performance.now() - backboneStarted;
        if (blocks.length > 1) for (const [index, run] of planned.diagnostics.entries()) {
            const members = run.members.flatMap(id => byBlock.get(id).group);
            strategies.push({ ...run, id: JSON.stringify([parent?.id ?? null, 'backbone', index]), scope: parent?.id ?? null,
                confidence: run.placement === 'compound' ? 0.5 : 0.75,
                nodes: members.filter(item => !item.group).length, groups: members.filter(item => item.group).length });
        }
    }
    const packStarted = performance.now();
    const placement = spatial || planned && placeBackbone(blocks, planned.points, relations, rank, regionalOptions, limit, obstacles, planned.diagnostics);
    if (!spatial && placement && mode === 'full' && options.engineering && !limit && !obstacles.length
        && blocks.every(block => !block.fixed)) {
        placement.points = packComponents(blocks, blockGraph, placement.points, options.groupGap * 2, isolates);
    }
    const fanOrientations = [];
    if (placement && (options.segmented || options.strategy === 'spatial')) for (const block of blocks.filter(item => item.gateway)) {
        const center = placement.points.get(block.id);
        const external = relations.filter(edge => edge.source === block.id || edge.target === block.id);
        const local = [...block.points].map(([id, point]) => [id, { x: point.x - block.geometry.x, y: point.y - block.geometry.y }]);
        const rotate = (point, turn) => [{ x: point.x, y: point.y }, { x: -point.y, y: point.x },
            { x: -point.x, y: -point.y }, { x: point.y, y: -point.x }][turn];
        const trials = [0, 1, 2, 3].map(turn => {
            const points = new Map(local.map(([id, point]) => [id, rotate(point, turn)]));
            let cost = 0;
            for (const edge of external) {
                const forward = edge.source === block.id, peer = placement.points.get(forward ? edge.target : edge.source);
                const other = forward ? edge.to : edge.from;
                const target = { x: peer.x + other.x, y: peer.y + other.y };
                const port = points.get(forward ? edge.sourcePort : edge.targetPort) || points.get(block.gateway);
                const at = { x: center.x + port.x, y: center.y + port.y };
                cost += Math.hypot(at.x - target.x, at.y - target.y);
                for (const item of block.group) if (item.id !== block.gateway) {
                    const point = points.get(item.id), position = { x: center.x + point.x, y: center.y + point.y };
                    if (throughRectangle(at, target, bodyRectangle(item, position))) cost += 10000;
                    if (item.label && throughRectangle(at, target, rectangle(item.label,
                        { x: position.x + item.label.x, y: position.y + item.label.y }))) cost += 5000;
                }
            }
            return { turn, points, cost };
        }).sort((a, b) => a.cost - b.cost);
        const choice = trials[0];
        for (const [id, point] of choice.points) block.points.set(id, { x: point.x + block.geometry.x, y: point.y + block.geometry.y });
        for (const edge of external) {
            if (edge.source === block.id) edge.from = choice.points.get(edge.sourcePort) || choice.points.get(block.gateway);
            else edge.to = choice.points.get(edge.targetPort) || choice.points.get(block.gateway);
        }
        fanOrientations.push({ gateway: block.gateway, turn: choice.turn * 90 });
    }
    const spatialOrientations = spatial ? orientSpatialBlocks(blocks, relations, placement, graph) : [];
    if (placement && relations.length) {
        const ports = new Set(relations.flatMap(edge => [edge.sourcePort, edge.targetPort]));
        const backbone = blocks.filter(block => rank.get(block.id).core).flatMap(block => block.group
            .flatMap(item => item.group ? item.backboneNodes : ports.has(item.id) ? [item.id] : [])
            .map(id => ({ id, confidence: rank.get(block.id).confidence })));
        options.global.push({ scope: parent?.id ?? null, blocks: blocks.length, links: relations.length,
            ports: [...ports], backbone, method: placement.method, strategy: regionalOptions.strategy,
            trials: placement.trials, accepted: placement.accepted, metrics: placement.metrics,
            relaxedAxis: Boolean(placement.relaxedAxis), fanOrientations, spatialOrientations, elapsedMs: performance.now() - packStarted,
            ...(options.audit && {
                compounds: blocks.map(({ id, w, h, group, fixed }) => ({ id, w, h, members: group.map(item => item.id), fixed })),
                routes: relations, skeleton: planned.diagnostics, initial: Object.fromEntries(planned.points),
                optimized: Object.fromEntries(placement.points), packing: placement.audit,
            }),
        });
    }
    options.timings.packingMs += performance.now() - packStarted;
    for (const block of blocks) {
        if (placement?.protected?.has(block.id)) for (const item of block.group) structural.add(item.id);
        const center = placement?.points.get(block.id) || block;
        for (const item of block.group) {
            const point = block.points.get(item.id) || item;
            proposed.set(item.id, {
                x: center.x + point.x - block.geometry.x,
                y: center.y + point.y - block.geometry.y,
            });
        }
    }
    options.structural.set(parent?.id ?? null, structural);
    return proposed;
}

export function layoutPreparedTopology(topology, engines, { constraints, settings, seed } = {}) {
    return calculateLayout({ topology, mode: 'full', constraints, settings: { ...settings, zeroState: true }, seed }, engines);
}

export async function calculateLayout({ topology, mode = 'preserve', scope, constraints = {}, settings = {}, seed, referencePositions, onProgress = () => {} }, engines) {
    if (mode === 'backbone') {
        mode = 'full';
        settings = { ...settings, strategy: 'backbone-first' };
    }
    const started = performance.now();
    const options = optionsFrom(mode === 'full' && !settings.strategy && topology.groups?.length > 1
        ? { ...settings, strategy: 'multi-center' } : settings, seed, mode);
    options.timings = { clusteringMs: 0, localMs: 0, backboneMs: 0, packingMs: 0 };
    options.global = [];
    options.structural = new Map();
    options.relaxedStructure = [];
    options.localPacking = [];
    options.engineeringPlans = [];
    options.segments = [];
    if (!modes.includes(mode)) throw new Error('invalid-mode');
    const graph = normalize(topology, { prepared: mode === 'full' || mode === 'incremental' });
    const selected = scope?.ids ? new Set(scope.ids.map(String)) : null;
    const pins = new Set((constraints.pinned || []).map(String));
    if ([...graph.nodes.values(), ...graph.groups.values()].some(item =>
        item.coordinateMissing && (item.fixed || pins.has(item.id)))) throw new Error('unplaced-pin');
    const frozenGroups = new Set(), selectedGroups = new Set(), explicitlyPinned = new Set();
    for (const item of graph.postorder.slice().reverse()) {
        if (item.fixed || pins.has(item.id)) explicitlyPinned.add(item.id);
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
    const zeroState = ['hybrid', 'full'].includes(mode) && ['auto', 'cluster'].includes(options.profile)
        && (settings.zeroState || !graph.groups.size || [...graph.nodes.values()].some(item => item.coordinateMissing));
    if (zeroState) {
        options.zeroTopology = analyzeUnorganized(graph, roles);
        options.zeroMembership = new Map(options.zeroTopology.clusters.flatMap((unit, index) => unit.map(id => [id, index])));
    }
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
    const manualGroups = new Set();
    for (const edge of graph.pairs.filter(edge => edge.manual)) for (const id of [edge.source, edge.target]) {
        let group = graph.groups.get(id) || graph.groups.get(graph.nodes.get(id)?.parent);
        while (group && !manualGroups.has(group.id)) {
            manualGroups.add(group.id);
            group = graph.groups.get(group.parent);
        }
    }
    const analysisMs = performance.now() - started;
    onProgress(0.12);
    const plans = new Map(), strategies = [], warnings = [], sectionPacking = [], fixedGroups = [], groupGeometry = [];
    if (mode === 'incremental' && ![...graph.nodes.values()].some(node => !node.fixed)) {
        warnings.push({ code: 'no-incremental-targets' });
    }
    async function section(parent, anchored = false) {
        const children = graph.children.get(parent?.id ?? null);
        const items = children.map(item => item.group ? plans.get(item.id) : item)
            .filter(item => item.visible !== false && (!item.shape || item.portal || options.avoidShapes));
        if (!items.length || items.every(item => item.fixed)) return new Map(items.map(item => [item.id, item]));
        const scopeBoundary = selected && parent && !selectedGroups.has(parent.id);
        const limit = parent && ((mode === 'preserve' || mode === 'incremental' || anchored || selected) && !options.allowGroupGrowth || scopeBoundary)
            ? preservedInteriors.get(parent.id) || rectangle(parent) : !parent ? constraints.bounds : null;
        const edges = sections.get(parent?.id ?? null) || [];
        const proposed = await proposedPositions(items, edges, graph, roles, options,
            mode, parent, engines, strategies, plans, limit);
        if (!proposed || mode === 'incremental') {
            if (!proposed) warnings.push({ code: 'no-space', group: parent?.id ?? null });
            return proposed;
        }
        const packStarted = performance.now();
        const sectionId = parent?.id ?? null;
        const packSection = (points, locks) => {
            const fixed = boxIndex();
            for (const item of items) if (item.fixed) fixed.insert(rectangle(item));
            for (const item of items) if (locks?.has(item.id) && !item.fixed) {
                const point = points.get(item.id);
                const box = point && rectangle(item, point);
                const offGrid = point && options.grid && [point.x, point.y].some(value =>
                    Math.abs(value / options.grid - Math.round(value / options.grid)) > 1e-6);
                if (!box || offGrid || !contains(limit, box) || fixed.overlaps(box, true)) return null;
                fixed.insert(box);
            }
            return pack(items.map(item => locks?.has(item.id) && !item.fixed
                ? { ...item, ...points.get(item.id), fixed: true } : item), points, limit,
                mode === 'preserve' && options.profile === 'auto' ? 0 : options.gap, options.grid,
                ['hybrid', 'full'].includes(mode) ? { cards: true } : undefined);
        };
        let placed = packSection(proposed, options.structural.get(sectionId));
        if (!placed && options.structural.get(sectionId)?.size) {
            options.structural.delete(sectionId);
            options.relaxedStructure.push(sectionId);
            placed = packSection(proposed);
        }
        if (!placed && selected && limit) {
            // A dense selection can have room at its existing centres even
            // when the unconstrained template and its requested gaps do not
            // fit. Retry inside the same frame and preserve outside obstacles.
            const original = new Map(items.map(item => [item.id, graph.nodes.get(item.id)
                || graph.groups.get(item.id) || item]));
            placed = pack(items, original, limit, 0, options.grid, { repairAtObstacle: true });
        }
        if (placed && parent && !anchored && !scopeBoundary && options.profile === 'auto'
            && ['hybrid', 'full'].includes(mode) && items.length >= 7 && items.length <= 110) {
            const first = packingSummary(items, edges, placed);
            const aspect = size => Math.max(size.w / size.h, size.h / size.w);
            const oldAspect = aspect({ w: first.width, h: first.height });
            if (oldAspect > 2.45) {
                const alternateRuns = [];
                const alternateOptions = { ...options, global: [], localPacking: [], structural: new Map(),
                    orientation: options.orientation === 'horizontal' ? 'vertical' : 'horizontal', engineeringPlans: [] };
                const alternative = await proposedPositions(items, edges, graph, roles, alternateOptions,
                    mode, parent, engines, alternateRuns, plans, limit);
                const packed = alternative && packSection(alternative, alternateOptions.structural.get(sectionId));
                if (packed) {
                    const second = packingSummary(items, edges, packed);
                    const newAspect = aspect({ w: second.width, h: second.height });
                    const ratio = (value, reference) => value / Math.max(1, reference);
                    const cost = ratio(second.area, first.area) * 0.27 + ratio(second.length, first.length) * 0.3
                        + ratio(second.crossings + 4, first.crossings + 4) * 0.2 + newAspect / oldAspect * 0.23;
                    const accepted = cost < 0.92 && second.area <= first.area * 1.18
                        && alternateRuns.filter(run => run.fallback).length === 0;
                    groupGeometry.push({ id: parent.id, original: first, alternative: second, accepted });
                    if (accepted) {
                        placed = packed;
                        options.engineeringPlans = options.engineeringPlans.filter(plan => plan.scope !== sectionId);
                        options.engineeringPlans.push(...alternateOptions.engineeringPlans);
                        options.structural.set(sectionId, alternateOptions.structural.get(sectionId));
                    }
                }
            }
        }
        if (options.audit) sectionPacking.push({ parent: parent?.id ?? null, elapsedMs: performance.now() - packStarted,
            before: Object.fromEntries(proposed), after: placed && Object.fromEntries(placed),
            metricsBefore: packingSummary(items, edges, proposed), metricsAfter: placed && packingSummary(items, edges, placed),
            moved: placed && items.filter(item => Math.hypot(placed.get(item.id).x - (proposed.get(item.id) || item).x,
                placed.get(item.id).y - (proposed.get(item.id) || item).y) > 1e-6).length,
            items: items.map(({ id, w, h, fixed }) => ({ id, w, h, fixed })) });
        options.timings.packingMs += performance.now() - packStarted;
        if (!placed) {
            warnings.push({ code: 'no-space', group: parent?.id ?? null });
            return null;
        }
        return placed;
    }
    const groupOrder = graph.postorder.filter(item => item.group);
    for (const [groupIndex, group] of groupOrder.entries()) {
        onProgress(0.12 + 0.35 * groupIndex / Math.max(1, groupOrder.length));
        const frozen = frozenGroups.has(group.id);
        const children = graph.children.get(group.id);
        const hasFixed = children.some(item => item.group ? plans.get(item.id).fixed : item.fixed);
        const empty = children.every(item => item.group && plans.get(item.id).empty);
        const positions = frozen || empty ? null : await section(group, hasFixed);
        const fixed = frozen || empty || !positions || hasFixed || mode === 'preserve' || mode === 'incremental' || (selected && !selectedGroups.has(group.id));
        const backboneNodes = children.flatMap(item => item.group ? plans.get(item.id).backboneNodes
            : ['Core', 'Spine', 'Border'].includes(roles[item.id]?.role) && roles[item.id].confidence >= 0.65 ? [item.id] : []);
        const fixedDevices = children.reduce((count, item) => count + (item.group ? plans.get(item.id).fixedDevices : Number(item.fixed)), 0);
        const pinnedDevices = children.reduce((count, item) => count + (item.group ? plans.get(item.id).pinnedDevices : Number(explicitlyPinned.has(item.id))), 0);
        if (fixed) fixedGroups.push({ id: group.id, reasons: [
            explicitlyPinned.has(group.id) && 'pinned', group.collapsed && 'collapsed', group.visible === false && 'hidden',
            frozenGroups.has(group.parent) && 'frozen-ancestor', empty && 'empty-group',
            !frozen && !empty && !positions && 'no-space', hasFixed && 'fixed-descendant',
            mode === 'preserve' && 'preserve', selected && !selectedGroups.has(group.id) && 'outside-scope',
        ].filter(Boolean), fixedDevices, pinnedDevices, manual: manualGroups.has(group.id),
            fixedSubgroups: children.filter(item => item.group && plans.get(item.id).fixed).map(item => item.id),
            localOptimization: !!positions && !frozen && children.some(item => !(item.group ? plans.get(item.id).fixed : item.fixed)) });
        const area = positions?.size ? bounds(children.filter(item => positions.has(item.id)).map(item =>
            visualRectangle(item.group ? plans.get(item.id) : item, positions.get(item.id))), options.padding) : group;
        const outsideScope = selected && !selectedGroups.has(group.id);
        const keepFrame = outsideScope || frozen || !positions
            || (mode === 'preserve' || mode === 'incremental' || hasFixed || selected) && !options.allowGroupGrowth;
        const frame = keepFrame ? group : area;
        plans.set(group.id, { ...group, x: frame.x, y: frame.y, w: Math.max(frame.w, group.titleWidth || 1),
            h: frame.h, fixed, empty, positions, backboneNodes, fixedDevices, pinnedDevices });
    }
    onProgress(0.47);
    const root = await section(null);
    onProgress(0.67);
    const positions = new Map(), groupBounds = new Map();
    if (root) {
        const stack = [...root].map(([id, point]) => ({ id, point, dx: 0, dy: 0 }));
        while (stack.length) {
            const { id, point, dx, dy } = stack.pop();
            const node = graph.nodes.get(id);
            const at = { x: point.x + dx, y: point.y + dy };
            if (node) {
                if (!node.fixed && (node.coordinateMissing || mode === 'incremental' && node.unplaced
                    || Math.hypot(at.x - node.x, at.y - node.y) > 1e-6)) positions.set(id, at);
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
    const beforeOrientation = options.audit && { positions: Object.fromEntries(positions), groupBounds: Object.fromEntries(groupBounds),
        metrics: score(graph, positions, groupBounds) };
    const protectedNodes = new Set(), protectedGroups = new Set();
    function protect(id) {
        if (graph.nodes.has(id)) protectedNodes.add(id);
        else if (!protectedGroups.has(id)) {
            protectedGroups.add(id);
            graph.children.get(id)?.forEach(child => protect(child.id));
        }
    }
    for (const ids of options.structural.values()) for (const id of ids || []) protect(id);
    const orientationStarted = performance.now();
    const orientation = options.profile === 'auto' && ['hybrid', 'full'].includes(mode)
        ? orientGroups(graph, plans, positions, groupBounds, constraints.bounds, options.intent,
            options.strategy === 'spatial' ? new Set() : protectedNodes) : null;
    const orientationMs = performance.now() - orientationStarted;
    const afterOrientation = options.audit && { positions: Object.fromEntries(positions), groupBounds: Object.fromEntries(groupBounds),
        metrics: score(graph, positions, groupBounds) };
    const refinementStarted = performance.now();
    const refinement = options.profile === 'auto' && ['hybrid', 'full'].includes(mode)
        ? refineCorridors(graph, plans, positions, groupBounds, constraints.bounds, { ...options, protectedGroups, protectedNodes }) : null;
    const refinementMs = performance.now() - refinementStarted;
    const seedCandidates = zeroState ? [...graph.nodes.values()].filter(item => item.visible !== false && !item.shape && !item.fixed) : [];
    const coincidentSeed = seedCandidates.length > 1 && seedCandidates.every(item =>
        item.x === seedCandidates[0].x && item.y === seedCandidates[0].y);
    function conflicts() {
        const occupied = boxIndex(), result = new Set();
        for (const item of graph.nodes.values()) {
            if (item.visible === false || item.shape && !item.portal && !options.avoidShapes) continue;
            const box = bodyRectangle(item, positions.get(item.id));
            for (const hit of occupied.overlaps(box)) {
                if (!positions.has(item.id) && !positions.has(hit.item.id)) continue;
                if (!coincidentSeed && !item.coordinateMissing && !hit.item.coordinateMissing
                    && boxIndexIntersects(bodyRectangle(item), bodyRectangle(hit.item))) continue;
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
        refineCrossings(graph, positions, groupBounds, constraints.bounds,
            { ...options, protectedNodes, corridorLocal: mode === 'hybrid' || mode === 'full' });
    }
    conflicting = conflicts();
    const next = score(graph, positions, groupBounds, candidateViolations);
    const invalid = [...positions].some(([id, point]) => ![point.x, point.y].every(value => Number.isFinite(value) && Math.abs(value) <= 1e7)
        || !contains(constraints.bounds, rectangle(graph.nodes.get(id), point)));
    const introducesOverlap = conflicting.size > 0;
    const newViolations = [...candidateViolations].filter(violation => !originalViolations.has(violation));
    const isObjectOverlap = violation => ['device-overlap', 'card-overlap', 'device-card-overlap'].includes(JSON.parse(violation)[0]);
    const newBoundary = newViolations.some(violation => !isObjectOverlap(violation));
    const newObjectOverlap = [...candidateViolations].some(violation => {
        if (!isObjectOverlap(violation)) return false;
        const [, ...ids] = JSON.parse(violation);
        // Coincident temporary zero-state coordinates are not evidence of an
        // existing collision that a new candidate is permitted to retain.
        return !originalViolations.has(violation) || ids.some(id => graph.nodes.get(id)?.coordinateMissing);
    });
    const missing = [...graph.nodes.values()].some(item => item.coordinateMissing && !item.fixed && !positions.has(item.id));
    const applicable = !invalid && !introducesOverlap && !newObjectOverlap && !newBoundary && !missing;
    if (!applicable) warnings.push({ code: missing ? 'no-space' : invalid ? 'invalid-position' : newBoundary ? 'group-boundary' : 'new-overlap' });
    if (old.fixedOverlaps) warnings.push({ code: 'fixed-overlap', count: old.fixedOverlaps });
    const fallbacks = strategies.filter(entry => entry.fallback);
    if (fallbacks.length) warnings.push({ code: 'engine-fallback', count: fallbacks.length });
    if (graph.pairs.some(edge => edge.manual && (positions.has(edge.source) || positions.has(edge.target)))) warnings.push({ code: 'manual-routes' });
    onProgress(0.86);
    const routingStarted = performance.now();
    const routing = applicable && settings.routing === 'orthogonal' && mode !== 'preserve'
        ? routeDiagram(topology, graph, positions, groupBounds, roles, { local: mode === 'incremental' || Boolean(scope?.ids),
            segmentBounds: !scope?.ids && !graph.groups.size && mode === 'full'
                ? segmentRoutingObstacles(graph, topology, options.segments,
                    Object.fromEntries([...graph.nodes].map(([id, node]) => [id, positions.get(id) || node])), options.gap) : [] }) : null;
    const scopeItems = selected && new Set([...selectedGroups, ...[...graph.nodes.values()]
        .filter(item => selected.has(item.id) || selectedGroups.has(item.parent)).map(item => item.id)]);
    const scoped = scopeItems && {
        ids: [...scopeItems],
        before: score(graph, new Map(), undefined, undefined, scopeItems),
        after: score(graph, positions, groupBounds, undefined, scopeItems),
    };
    let geometry;
    if (routing) {
        const edges = (topology.edges || []).flatMap((edge, index) => {
            const source = String(edge.source), target = String(edge.target);
            if (edge.visible === false || edge.service || edge.collapsedProxy || source === target) return [];
            const route = edge.manual?.points?.length ? edge.manual
                : edge.curve?.length ? { mode: 'bezier', points: edge.curve } : undefined;
            return [{ id: String(edge.id ?? index), source, target, route }];
        });
        geometry = {
            before: score(graph, new Map(), undefined, undefined, scopeItems, { edges }),
            after: score(graph, positions, groupBounds, undefined, scopeItems, { edges, routes: routing.routes }),
        };
    }
    onProgress(0.96);
    for (const plan of options.engineeringPlans) assignEngineeringRoles(plan.items, plan.adjacency, plan.specification, roles);
    return {
        positions: Object.fromEntries(positions), groupBounds: Object.fromEntries(groupBounds), roles, applicable,
        ...(routing && { routes: routing.routes }),
        metrics: { before: old, after: next, engineering: { before: measureEngineering(options.engineeringPlans, new Map(Object.entries(referencePositions || {}))),
            after: measureEngineering(options.engineeringPlans, positions) }, ...(scoped && { scoped }), ...(geometry && { geometry }), moved: positions.size, fixed: graph.nodes.size - positions.size,
            pinned: explicitlyPinned.size, groups: [...graph.groups.values()].filter(item => item.visible !== false).length },
        detectedTopology: [...new Set(strategies.map(item => item.profile))], strategies, warnings,
        diagnostics: { ...diagnostics, segments: options.segments, protectedBackbone: { nodes: [...protectedNodes], groups: [...protectedGroups], relaxedSections: options.relaxedStructure }, fallbacks, global: options.global, orientation, orientationMs, refinement, refinementMs, fixedGroups, groupGeometry, strategy: options.strategy,
            ...(routing && { routing: { ...routing.metrics, failures: routing.failures, preservedRoutes: routing.preserved, elapsedMs: performance.now() - routingStarted } }),
            gateways: groupGateways(graph, roles, positions, groupBounds),
            ...(options.zeroTopology && { virtualTopology: { ...options.zeroTopology, backbone: [...options.zeroTopology.backbone] } }),
            ...(options.audit && { stages: { localPacking: options.localPacking, sectionPacking, beforeOrientation, afterOrientation, afterRefinement: {
                positions: Object.fromEntries(positions), groupBounds: Object.fromEntries(groupBounds), metrics: next } } }),
            ...options.timings, analysisMs, assessmentMs: performance.now() - assessmentStarted,
            totalMs: performance.now() - started },
    };
}

function boxIndexIntersects(a, b) {
    return a.x1 < b.x2 - 1e-7 && a.x2 > b.x1 + 1e-7 && a.y1 < b.y2 - 1e-7 && a.y2 > b.y1 + 1e-7;
}
