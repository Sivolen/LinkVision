import { bodyRectangle, bounds, boxIndex, rectangle, routeSegments, throughRectangle } from './packing.js';
import { components } from './topology.js';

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
