import { bodyRectangle, bounds, boxIndex, rectangle, routeSegments, score, throughRectangle } from './packing.js';
import { components } from './topology.js';
import { routeDiagram } from './routing.js';

// Independent comparison regions are derived once from topology, not from
// the candidate being scored. A fan includes its gateway and terminal peers.
export function comparisonSegments(graph, parts) {
    const segments = [], isolated = [];
    for (const part of parts) {
        if (part.length === 1) { isolated.push(part[0]); continue; }
        const claimed = new Set();
        for (const id of part) {
            const leaves = [...graph.adjacency.get(id).keys()].filter(peer => graph.adjacency.get(peer).size === 1);
            if (leaves.length < 3 || claimed.has(id)) continue;
            const members = [id, ...leaves];
            members.forEach(member => claimed.add(member));
            segments.push({ members, profile: 'fan', gateway: id });
        }
        for (const members of components(part.filter(id => !claimed.has(id)), graph.adjacency))
            segments.push({ members, profile: 'connected' });
    }
    if (isolated.length) segments.push({ members: isolated, profile: 'isolated' });
    return segments;
}

function pathFor(edge, positions, routes) {
    const p = positions[edge.source], q = positions[edge.target];
    const path = routes?.[edge.id];
    if (path?.length > 1) return path.slice(1).map((point, index) => [path[index], point]);
    return routeSegments(p, q, edge.manual?.points?.length ? edge.manual : undefined);
}

function edgeList(topology, positions) {
    return topology.edges.filter(edge => edge.visible !== false && !edge.service && !edge.collapsedProxy
        && edge.source !== edge.target && positions[edge.source] && positions[edge.target]);
}

// Model-coordinate envelopes include icons, actual measured device cards,
// interior routes and a conservative interface caption at the path midpoint.
function envelopes(graph, topology, segments, positions, routes, gap) {
    const owner = new Map();
    const records = segments.map((segment, id) => {
        const boxes = segment.members.flatMap(member => {
            const item = graph.nodes.get(member), at = positions[member];
            owner.set(member, id);
            return [bodyRectangle(item, at), ...(item.label ? [rectangle(item.label,
                { x: at.x + item.label.x, y: at.y + item.label.y })] : [])];
        });
        return { ...segment, id, boxes, ports: new Set(), external: 0 };
    });
    for (const edge of edgeList(topology, positions)) {
        const a = owner.get(edge.source), b = owner.get(edge.target);
        if (a == null || b == null) continue;
        if (a !== b) {
            records[a].external++; records[b].external++;
            records[a].ports.add(edge.source); records[b].ports.add(edge.target);
            continue;
        }
        const path = pathFor(edge, positions, routes);
        for (const point of path.flat()) records[a].boxes.push(rectangle({ w: 2, h: 2 }, point));
        const caption = String(edge.label || `${edge.sourceInterface || ''} ${edge.targetInterface || ''}`).trim();
        if (caption && path.length) {
            const [p, q] = path[Math.floor(path.length / 2)];
            records[a].boxes.push(rectangle({ w: Math.min(240, Math.max(24, caption.length * 6)), h: 16 },
                { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }));
        }
    }
    for (const record of records) {
        record.area = bounds(record.boxes);
        record.clearance = gap + Math.min(64, 3 * Math.sqrt(record.external) + 2 * Math.sqrt(record.ports.size)
            + Math.sqrt(record.area.w * record.area.h) / 80);
        record.box = rectangle(record.area, record.area);
        record.protected = rectangle(record.area, record.area, record.clearance / 2);
        delete record.boxes;
        record.ports = [...record.ports];
    }
    return { records, owner };
}

const distanceBetween = (a, b) => Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2));

export function segmentGeometry(graph, topology, segments, positions, routes, gap = 28) {
    const { records, owner } = envelopes(graph, topology, segments, positions, routes, gap);
    const occupied = boxIndex(), protectedBoxes = boxIndex();
    let overlaps = 0, clearanceViolations = 0, minimumClearance = Infinity;
    for (const record of records) {
        overlaps += occupied.overlaps(record.box).length;
        clearanceViolations += protectedBoxes.overlaps(record.protected).length;
        occupied.insert({ ...record.box, id: record.id });
        protectedBoxes.insert(record.protected);
    }
    for (let i = 0; i < records.length; i++) for (let j = i + 1; j < records.length; j++)
        minimumClearance = Math.min(minimumClearance, distanceBetween(records[i].box, records[j].box));
    let foreignSegmentCrossings = 0, backboneLength = 0, backboneDiagonal = 0;
    const conflicts = [];
    const edges = edgeList(topology, positions);
    const stride = Math.max(1, Math.ceil(edges.length / 900));
    for (const [index, edge] of edges.entries()) {
        const a = owner.get(edge.source), b = owner.get(edge.target);
        if (a == null || b == null) continue;
        const path = pathFor(edge, positions, routes);
        if (a !== b) for (const [p, q] of path) {
            backboneLength += Math.hypot(p.x - q.x, p.y - q.y);
            backboneDiagonal += Math.min(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
        }
        if (index % stride) continue;
        const hits = new Set();
        for (const [p, q] of path) {
            const box = { x1: Math.min(p.x, q.x) - .001, x2: Math.max(p.x, q.x) + .001,
                y1: Math.min(p.y, q.y) - .001, y2: Math.max(p.y, q.y) + .001 };
            for (const hit of occupied.overlaps(box)) if (hit.id !== a && hit.id !== b && throughRectangle(p, q, hit)) hits.add(hit.id);
        }
        foreignSegmentCrossings += hits.size;
        for (const hit of hits) conflicts.push(`${edge.id}:${hit}`);
    }
    return { overlaps, clearanceViolations, minimumClearance: Number.isFinite(minimumClearance) ? minimumClearance : null,
        foreignSegmentCrossings, backboneLength, backboneDiagonal, segmentCount: records.length, sampled: stride > 1,
        conflicts, records: records.map(({ protected: clearanceBounds, ...record }) => ({ ...record, clearanceBounds })) };
}

export function segmentRoutingObstacles(graph, topology, segments, positions, gap) {
    if (!segments.length) return [];
    const { records } = envelopes(graph, topology, segments, positions, {}, gap);
    const index = boxIndex();
    for (const record of records) index.insert({ ...record.box, id: record.id });
    // A compound region that already overlaps another region is ambiguous
    // as an obstacle. Its individual nodes and cards still remain protected.
    return records.filter(record => record.members.length > 1 && index.overlaps(record.box).length === 1)
        .map(record => ({ box: record.box, members: record.members }));
}

function sweep(records, axis) {
    const [start, end, crossStart, crossEnd] = axis === 'x' ? ['x1', 'x2', 'y1', 'y2'] : ['y1', 'y2', 'x1', 'x2'];
    const sorted = records.slice().sort((a, b) => a.protected[start] - b.protected[start] || a.id - b.id);
    const anchor = sorted[0].protected[start], placed = [];
    for (const record of sorted) {
        const box = record.protected;
        let boundary = anchor;
        for (const previous of placed) if (box[crossStart] < previous[crossEnd] && box[crossEnd] > previous[crossStart])
            boundary = Math.max(boundary, previous[end]);
        const shift = Math.min(0, boundary - box[start]);
        record.offset[axis] += shift;
        box[start] += shift; box[end] += shift;
        placed.push(box);
    }
}

// Only translate entire accepted engineering blocks. Neither the internal
// coordinates nor the internal automatic paths can change in this phase.
export function compactSegments(graph, topology, baseline, settings, comparison) {
    const segments = baseline.diagnostics.segments || [];
    if (segments.length < 2 || segments.length > 180) return { reason: 'segment-count' };
    if (topology.edges.some(edge => edge.manual?.points?.length && edge.manual.origin !== 'layout')) return { reason: 'manual-routes' };
    const gap = Number(settings.gap) || 28;
    const original = baseline.positions, oldRoutes = baseline.routes || {};
    const { records, owner } = envelopes(graph, topology, segments, original, oldRoutes, gap);
    const before = segmentGeometry(graph, topology, segments, original, oldRoutes, gap);
    if (before.clearanceViolations) return { reason: 'engineering-segments-already-close', before };
    const beforeQuality = segmentGeometry(graph, topology, comparison, original, oldRoutes, gap);
    const reference = baseline.metrics.geometry?.after || baseline.metrics.after;
    const comparePhysical = (positions, routes) => settings.routing === 'orthogonal' ?
        { edges: edgeList(topology, positions).map(edge => ({ ...edge, route: edge.manual })), routes } : undefined;
    const originalConflicts = new Set();
    score(graph, new Map(Object.entries(original)), undefined, undefined, undefined,
        comparePhysical(original, oldRoutes), originalConflicts);
    const attempts = [];
    let best;
    const componentOf = new Map(components([...graph.nodes.keys()], graph.adjacency)
        .flatMap((part, index) => part.map(id => [id, index])));
    const wholeComponents = new Map();
    for (const record of records) {
        const key = record.profile === 'isolated' ? 'isolated' : componentOf.get(record.members[0]);
        if (!wholeComponents.has(key)) wholeComponents.set(key, []);
        wholeComponents.get(key).push(record);
    }
    const componentRegions = [...wholeComponents.values()].map((members, id) => ({ id, members,
        protected: rectangle(bounds(members.map(member => member.protected))) }));
    const segmentRegions = records.map(record => ({ id: record.id, members: [record], protected: record.protected }));
    function attempt(regions, axes, fraction, level) {
        const placed = regions.map(region => ({ ...region, protected: { ...region.protected }, offset: { x: 0, y: 0 } }));
        for (const axis of axes) sweep(placed, axis);
        const offsets = new Map(placed.flatMap(region => region.members.map(record => [record.id, region.offset])));
        const positions = Object.fromEntries(records.flatMap(block => block.members.map(id => [id,
            { x: original[id].x + offsets.get(block.id).x * fraction, y: original[id].y + offsets.get(block.id).y * fraction }])));
        const afterPositions = new Map(Object.entries(positions));
        let routes = {}, routing;
        if (settings.routing === 'orthogonal') {
            const routed = routeDiagram(topology, graph, afterPositions, new Map(), baseline.roles,
                { segmentBounds: segmentRoutingObstacles(graph, topology, segments, positions, gap) });
            routing = { ...routed.metrics, failures: routed.failures, preservedRoutes: routed.preserved };
            routes = { ...routed.routes };
            for (const edge of topology.edges) {
                const offset = offsets.get(owner.get(edge.source)), targetOffset = offsets.get(owner.get(edge.target));
                if (!offset || !targetOffset || offset.x !== targetOffset.x || offset.y !== targetOffset.y) continue;
                if (oldRoutes[edge.id] && offset) routes[edge.id] = oldRoutes[edge.id].map(point => ({ x: point.x + offset.x * fraction, y: point.y + offset.y * fraction }));
                else delete routes[edge.id];
            }
        }
        const newConflicts = new Set();
        const physical = comparePhysical(positions, routes);
        const next = score(graph, afterPositions, undefined, undefined, undefined, undefined, physical ? undefined : newConflicts);
        const geometry = physical ? score(graph, afterPositions, undefined, undefined, undefined, physical, newConflicts) : null;
        const actual = geometry || next;
        const after = segmentGeometry(graph, topology, segments, positions, routes, gap);
        const quality = segmentGeometry(graph, topology, comparison, positions, routes, gap);
        const reasons = [];
        if (next.overlaps || next.labelOverlaps || next.deviceLabelOverlaps || after.clearanceViolations || after.overlaps
            || actual.physicalLinks !== reference.physicalLinks
            || Object.values(positions).some(point => ![point.x, point.y].every(value => Number.isFinite(value) && Math.abs(value) <= 1e7))) reasons.push('invalid-segment-geometry');
        for (const edge of topology.edges) if (routes[edge.id]) {
            const path = routes[edge.id], a = positions[edge.source], b = positions[edge.target];
            if (!a || !b || path.length < 3 || path.length > 18 || Math.hypot(a.x - path[0].x, a.y - path[0].y) > 1e-6
                || Math.hypot(b.x - path.at(-1).x, b.y - path.at(-1).y) > 1e-6) reasons.push('invalid-route');
        }
        for (const key of ['edgeNode', 'edgeLabel', 'edgeForeignGroup', 'crossings'])
            if (actual[key] > reference[key]) reasons.push(key);
        if ([...newConflicts].some(conflict => !originalConflicts.has(conflict))) reasons.push('new-edge-obstruction');
        if (quality.foreignSegmentCrossings > beforeQuality.foreignSegmentCrossings
            || quality.conflicts.some(conflict => !beforeQuality.conflicts.includes(conflict))) reasons.push('foreign-segment');
        if (quality.overlaps > beforeQuality.overlaps || quality.clearanceViolations > beforeQuality.clearanceViolations) reasons.push('segment-clearance');
        if (quality.backboneLength > beforeQuality.backboneLength * 1.05 + 1e-6 || actual.maxLength > reference.maxLength * 1.05 + 1e-6) reasons.push('long-link');
        const distortion = records.reduce((max, block) => {
            const anchor = block.members[0];
            return Math.max(max, ...block.members.map(id => Math.hypot(
                (positions[id].x - positions[anchor].x) - (original[id].x - original[anchor].x),
                (positions[id].y - positions[anchor].y) - (original[id].y - original[anchor].y))));
        }, 0);
        if (distortion > 1e-6) reasons.push('internal-distortion');
        const saving = 1 - next.area / Math.max(1, baseline.metrics.after.area);
        if (saving < .01) reasons.push('no-area-gain');
        attempts.push({ level, axes, fraction, saving, reasons, metrics: actual, segments: after, distortion });
        if (reasons.length || best && saving <= best.saving) return;
        best = { positions, routes, next, geometry, saving, after, quality, distortion, routing };
    }
    for (const axes of [['x', 'y'], ['y', 'x']]) {
        if (componentRegions.length > 1) attempt(componentRegions, axes, 1, 'components');
        for (const fraction of [1, .5, .25]) attempt(segmentRegions, axes, fraction, 'segments');
    }
    return { best, before, attempts, reason: best ? 'accepted' : 'readability-guard' };
}
