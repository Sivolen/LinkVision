import { bounds, rectangle, pack, crosses, throughRectangle, bodyRectangle } from './packing.js';
import { components, structuralStats } from './topology.js';
import { arrangeEngineering } from './engineering.js';

// Peel access trees to a genuinely cyclic/transit remainder. A branch with
// one attachment belongs to that attachment; a branch touching several
// preserved group vertices is a transit region and is left in the remainder.
export function accessRegions(members, adjacency) {
    const byId = new Map(members.map(item => [item.id, item]));
    const remaining = new Set(byId.keys());
    const degree = new Map(members.map(item => [item.id, adjacency.get(item.id).size]));
    const protectedVertex = id => byId.get(id).group || byId.get(id).fixed;
    const queue = [...remaining].filter(id => degree.get(id) <= 1 && !protectedVertex(id));
    const parent = new Map();
    for (const id of queue) {
        if (!remaining.delete(id)) continue;
        const peers = [...adjacency.get(id).keys()].filter(peer => remaining.has(peer));
        if (peers.length !== 1) continue;
        const peer = peers[0];
        parent.set(id, peer);
        degree.set(peer, degree.get(peer) - 1);
        if (degree.get(peer) === 1 && !protectedVertex(peer)) queue.push(peer);
    }
    if (remaining.size < 3 || remaining.size === members.length) return null;
    const owners = new Map([...remaining].map(id => [id, id]));
    const regions = new Map([...remaining].map(id => [id, [id]]));
    for (const id of queue.slice().reverse()) {
        const root = owners.get(parent.get(id));
        if (root === undefined) return null;
        if (protectedVertex(root)) {
            // A user's group is a rigid boundary. A neighboring access tree
            // gets its own region rather than becoming a member of that group.
            owners.set(id, id); regions.set(id, [id]);
        } else {
            owners.set(id, root); regions.get(root).push(id);
        }
    }
    // A bridge-separated simple cycle is a local topology in its own right.
    // Preserve its core as a region. Large attached trees stay independently
    // addressable, so the cycle radius is not set by their combined footprint.
    const coreGraph = new Map([...remaining].map(id => [id, new Map([...adjacency.get(id)].filter(([peer]) => remaining.has(peer)))]));
    for (const [a, b] of structuralStats([...remaining], coreGraph).bridges) {
        coreGraph.get(a).delete(b); coreGraph.get(b).delete(a);
    }
    const cycles = components([...remaining], coreGraph).filter(part => part.length >= 4
        && part.every(id => coreGraph.get(id).size === 2 && !protectedVertex(id)));
    for (const ring of cycles) {
        const attached = ring.flatMap(id => regions.get(id) || [id]);
        if (attached.length <= 36) {
            for (const id of ring) regions.delete(id);
            regions.set(ring[0], attached);
        } else {
            for (const id of ring) {
                const branch = (regions.get(id) || []).filter(member => member !== id);
                regions.delete(id);
                for (const part of components(branch, adjacency)) regions.set(part[0], part);
            }
            regions.set(ring[0], ring);
        }
    }
    return [...regions.values()];
}

// Reorient a whole local region while the icons and cards remain upright.
// Only transformations that fit its reserved rectangle and preserve local
// link clarity are allowed. External links use the actual device ports.
export function orientSpatialBlocks(blocks, relations, placement, graph) {
    const diagnostics = [];
    const center = id => placement.points.get(id);
    const transforms = [(x, y) => ({ x, y }), (x, y) => ({ x: -x, y }),
        (x, y) => ({ x, y: -y }), (x, y) => ({ x: -x, y: -y })];
    const intersects = (a, b) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
    for (const block of blocks.filter(block => !block.fixed && block.group.length > 1 && block.group.every(item => !item.group))) {
        const ids = new Set(block.group.map(item => item.id));
        const external = relations.filter(edge => edge.source === block.id || edge.target === block.id);
        if (!external.length) continue;
        const internal = graph.pairs.filter(edge => ids.has(edge.source) && ids.has(edge.target));
        const anchor = center(block.id), original = block.geometry;
        function assess(transform) {
            const points = new Map(block.group.map(item => {
                const p = block.points.get(item.id);
                return [item.id, transform(p.x - original.x, p.y - original.y)];
            }));
            const boxes = block.group.flatMap(item => {
                const p = points.get(item.id);
                return [{ id: item.id, ...bodyRectangle(item, p) }, ...(item.label ? [{ id: item.id,
                    ...rectangle(item.label, { x: p.x + item.label.x, y: p.y + item.label.y }) }] : [])];
            });
            const frame = rectangle(block, { x: 0, y: 0 });
            if (boxes.some(box => box.x1 < frame.x1 - .01 || box.y1 < frame.y1 - .01 || box.x2 > frame.x2 + .01 || box.y2 > frame.y2 + .01)) return null;
            for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
                if (boxes[i].id !== boxes[j].id && intersects(boxes[i], boxes[j])) return null;
            }
            let localHits = 0, externalHits = 0, length = 0;
            for (const edge of internal) for (const box of boxes) {
                if (box.id !== edge.source && box.id !== edge.target && throughRectangle(points.get(edge.source), points.get(edge.target), box)) localHits++;
            }
            for (const edge of external) {
                const forward = edge.source === block.id;
                const peer = center(forward ? edge.target : edge.source), offset = forward ? edge.to : edge.from;
                const source = forward ? edge.sourcePort : edge.targetPort;
                const p = points.get(source);
                if (!p) return null;
                const q = { x: peer.x + offset.x - anchor.x, y: peer.y + offset.y - anchor.y };
                length += Math.hypot(p.x - q.x, p.y - q.y);
                for (const box of boxes) if (box.id !== source && throughRectangle(p, q, box)) externalHits++;
            }
            return { points, localHits, externalHits, length };
        }
        const initial = assess(transforms[0]);
        if (!initial) continue;
        const accepted = transforms.slice(1).map(assess).filter(candidate => candidate && candidate.localHits <= initial.localHits)
            .sort((a, b) => a.externalHits - b.externalHits || a.length - b.length)[0];
        if (!accepted || accepted.externalHits > initial.externalHits || accepted.externalHits === initial.externalHits && accepted.length >= initial.length) continue;
        for (const [id, point] of accepted.points) block.points.set(id, { x: point.x + original.x, y: point.y + original.y });
        for (const edge of external) {
            if (edge.source === block.id) edge.from = accepted.points.get(edge.sourcePort);
            else edge.to = accepted.points.get(edge.targetPort);
        }
        diagnostics.push({ block: block.id, before: initial.externalHits, after: accepted.externalHits });
    }
    return diagnostics;
}

// A large access tree is itself a compound drawing. Each branching switch and
// its terminal children form a local region; the actual inter-switch tree is
// then placed in two dimensions inside the enclosing region. This avoids a
// 100-device access tree becoming one exceptionally wide terminal tier.
export async function arrangeAccessTree(items, adjacency, options, graph, plans) {
    if (items.length < 24 || items.some(item => item.group || item.fixed)
        || items.reduce((sum, item) => sum + adjacency.get(item.id).size, 0) !== 2 * (items.length - 1)) return null;
    const byId = new Map(items.map(item => [item.id, item]));
    const claimed = new Set(), blocks = [], owners = new Map();
    for (const item of items) {
        if (adjacency.get(item.id).size < 2) continue;
        const leaves = [...adjacency.get(item.id).keys()].filter(id => adjacency.get(id).size === 1);
        const members = [item, ...leaves.map(id => byId.get(id))];
        for (const member of members) claimed.add(member.id);
        const local = new Map(members.map(member => [member.id, new Map([...adjacency.get(member.id)].filter(([id]) => members.some(m => m.id === id)))]));
        const points = members.length > 1 ? arrangeEngineering(members, local, { profile: 'hub', roots: [item.id] }, options)
            : new Map([[item.id, { x: 0, y: 0 }]]);
        const geometry = bounds(members.map(member => rectangle(member, points.get(member.id))));
        const block = { ...geometry, geometry, points, id: `access-${blocks.length}`, group: members, fixed: false };
        for (const member of members) owners.set(member.id, block.id);
        blocks.push(block);
    }
    if (claimed.size !== items.length || blocks.length < 2) return null;
    const indexed = new Map(blocks.map(block => [block.id, block]));
    const links = [], localGraph = new Map(blocks.map(block => [block.id, new Map()]));
    const offset = (block, id) => {
        const point = block.points.get(id);
        return { x: point.x - block.geometry.x, y: point.y - block.geometry.y };
    };
    for (const item of items) for (const [id, edge] of adjacency.get(item.id)) {
        if (item.id >= id) continue;
        const source = owners.get(item.id), target = owners.get(id);
        if (source === target) continue;
        const link = { ...edge, source, target, sourcePort: item.id, targetPort: id,
            from: offset(indexed.get(source), item.id), to: offset(indexed.get(target), id) };
        links.push(link); localGraph.get(source).set(target, link); localGraph.get(target).set(source, link);
    }
    const localOptions = { ...options, groupGap: Math.max(options.gap * 2, options.levelGap), grid: 0 };
    const placement = await spatialPlacement(blocks, localGraph, links, localOptions, {}, [], null, graph, plans);
    if (!placement) return null;
    orientSpatialBlocks(blocks, links, placement, graph);
    const result = new Map();
    for (const block of blocks) for (const item of block.group) {
        const p = block.points.get(item.id), at = placement.points.get(block.id);
        result.set(item.id, { x: at.x + p.x - block.geometry.x, y: at.y + p.y - block.geometry.y });
    }
    return result;
}

// The vertices here are measured, rigid regions from the existing local
// solver. The quotient graph is temporary; no physical edge is contracted in
// the application model.
function connectionWeight(edge) {
    return 1 + Math.log2(Math.max(1, edge.physical || 1));
}

function coarsen(vertices, edges, gap) {
    const byId = new Map(vertices.map(vertex => [vertex.id, vertex]));
    const degree = new Map(vertices.map(vertex => [vertex.id, 0]));
    for (const edge of edges) {
        degree.set(edge.source, degree.get(edge.source) + 1);
        degree.set(edge.target, degree.get(edge.target) + 1);
    }
    const matched = new Set(), groups = [];
    const ordered = edges.slice().sort((a, b) => {
        const affinity = edge => connectionWeight(edge) / Math.sqrt(degree.get(edge.source) * degree.get(edge.target));
        return affinity(b) - affinity(a);
    });
    for (const edge of ordered) {
        if (matched.has(edge.source) || matched.has(edge.target)) continue;
        matched.add(edge.source); matched.add(edge.target);
        groups.push([byId.get(edge.source), byId.get(edge.target)]);
    }
    for (const vertex of vertices) if (!matched.has(vertex.id)) groups.push([vertex]);
    const owner = new Map();
    const coarse = groups.map((group, i) => {
        const id = `coarse-${i}`;
        for (const vertex of group) owner.set(vertex.id, id);
        const area = group.reduce((sum, vertex) => sum + (vertex.w + gap) * (vertex.h + gap), 0);
        const width = Math.max(...group.map(vertex => vertex.w), Math.sqrt(area) * 1.15);
        return { id, children: group, w: width, h: Math.max(...group.map(vertex => vertex.h), area / width) };
    });
    const links = new Map();
    for (const edge of edges) {
        const a = owner.get(edge.source), b = owner.get(edge.target);
        if (a === b) continue;
        const [source, target] = [a, b].sort(), key = JSON.stringify([source, target]);
        if (!links.has(key)) links.set(key, { source, target, physical: 0 });
        links.get(key).physical += edge.physical || 1;
    }
    return { vertices: coarse, edges: [...links.values()] };
}

function initialPoints(vertices, seed) {
    const scale = Math.sqrt(vertices.reduce((sum, vertex) => sum + vertex.w * vertex.h, 0));
    return new Map(vertices.map((vertex, i) => {
        const angle = (i + seed / 97) * Math.PI * (3 - Math.sqrt(5));
        const radius = scale * Math.sqrt((i + 1) / vertices.length);
        return [vertex.id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }];
    }));
}

function relax(vertices, edges, input, gap, iterations) {
    const points = new Map([...input].map(([id, at]) => [id, { ...at }]));
    const indexed = new Map(vertices.map((vertex, i) => [vertex.id, i]));
    const degree = new Map(vertices.map(vertex => [vertex.id, 0]));
    for (const edge of edges) {
        degree.set(edge.source, degree.get(edge.source) + 1);
        degree.set(edge.target, degree.get(edge.target) + 1);
    }
    const scale = Math.sqrt(vertices.reduce((sum, vertex) => sum + (vertex.w + gap) * (vertex.h + gap), 0) / vertices.length);
    const anchor = { x: 0, y: 0 };
    for (let step = 0; step < iterations; step++) {
        const forces = vertices.map(() => ({ x: 0, y: 0 }));
        const add = (i, j, x, y) => {
            forces[i].x += x; forces[i].y += y;
            forces[j].x -= x; forces[j].y -= y;
        };
        for (let i = 0; i < vertices.length; i++) for (let j = i + 1; j < vertices.length; j++) {
            const a = vertices[i], b = vertices[j], p = points.get(a.id), q = points.get(b.id);
            const dx = q.x - p.x || 0.001 * (j - i), dy = q.y - p.y;
            const d = Math.max(1, Math.hypot(dx, dy)), ux = dx / d, uy = dy / d;
            const xClear = (a.w + b.w) / 2 + gap, yClear = (a.h + b.h) / 2 + gap;
            const ox = xClear - Math.abs(dx), oy = yClear - Math.abs(dy);
            const repulsion = Math.min(scale, scale ** 3 / (d + scale) ** 2 * .36);
            add(i, j, -ux * repulsion, -uy * repulsion);
            if (ox > 0 && oy > 0) {
                if (ox < oy) add(i, j, -Math.sign(dx) * ox * 1.15, 0);
                else add(i, j, 0, -(Math.sign(dy) || 1) * oy * 1.15);
            }
        }
        for (const edge of edges) {
            const i = indexed.get(edge.source), j = indexed.get(edge.target), a = vertices[i], b = vertices[j];
            const p = points.get(a.id), q = points.get(b.id);
            const cx = q.x - p.x || .001, cy = q.y - p.y;
            const centerDistance = Math.hypot(cx, cy), ux = cx / centerDistance, uy = cy / centerDistance;
            const extent = vertex => Math.min(vertex.w / (2 * Math.max(.0001, Math.abs(ux))), vertex.h / (2 * Math.max(.0001, Math.abs(uy))));
            const target = extent(a) + extent(b) + gap * 1.8;
            const spring = (centerDistance - target) * .24 * Math.sqrt(connectionWeight(edge));
            add(i, j, ux * spring, uy * spring);
            if (edge.from && edge.to) {
                // Port offsets influence direction without pulling region centres
                // so far inward that the two measured rectangles interpenetrate.
                const px = cx + edge.to.x - edge.from.x, py = cy + edge.to.y - edge.from.y;
                add(i, j, (px - cx) * .12, (py - cy) * .12);
            }
        }
        const cooling = .12 + .45 * (1 - step / iterations);
        vertices.forEach((vertex, i) => {
            const p = points.get(vertex.id), force = forces[i];
            const divisor = Math.sqrt(Math.max(1, degree.get(vertex.id)));
            p.x += Math.max(-scale, Math.min(scale, force.x / divisor - (p.x - anchor.x) * .008)) * cooling;
            p.y += Math.max(-scale, Math.min(scale, force.y / divisor - (p.y - anchor.y) * .008)) * cooling;
        });
    }
    return points;
}

function multilevel(vertices, edges, gap, seed) {
    const levels = [{ vertices, edges }];
    while (levels.at(-1).vertices.length > 9) {
        const level = levels.at(-1), next = coarsen(level.vertices, level.edges, gap);
        if (next.vertices.length >= level.vertices.length * .9) break;
        levels.push(next);
    }
    const last = levels.at(-1);
    let points = relax(last.vertices, last.edges, initialPoints(last.vertices, seed), gap, 100);
    for (let i = levels.length - 2; i >= 0; i--) {
        const expanded = new Map();
        for (const parent of levels[i + 1].vertices) {
            const center = points.get(parent.id);
            const [a, b] = parent.children;
            if (!b) { expanded.set(a.id, center); continue; }
            const angle = Math.atan2(center.y, center.x) + Math.PI / 2;
            const distance = (Math.hypot(a.w, a.h) + Math.hypot(b.w, b.h)) / 4 + gap / 2;
            expanded.set(a.id, { x: center.x - Math.cos(angle) * distance, y: center.y - Math.sin(angle) * distance });
            expanded.set(b.id, { x: center.x + Math.cos(angle) * distance, y: center.y + Math.sin(angle) * distance });
        }
        points = relax(levels[i].vertices, levels[i].edges, expanded, gap, i === 0 ? 110 : 65);
    }
    return { points, levels: levels.map(level => level.vertices.length) };
}

function measure(vertices, edges, points, graph, plans) {
    const boxes = vertices.map(vertex => ({ id: vertex.id, ...rectangle(vertex, points.get(vertex.id)) }));
    const lines = edges.map(edge => {
        const a = points.get(edge.source), b = points.get(edge.target);
        return { ...edge, a: { x: a.x + edge.from.x, y: a.y + edge.from.y }, b: { x: b.x + edge.to.x, y: b.y + edge.to.y } };
    });
    const bodies = [], labels = [], internal = [], frames = [];
    for (const block of vertices) {
        if (!block.group) continue;
        const at = points.get(block.id), origin = block.geometry;
        const local = new Map();
        function collect(item, p) {
            if (item.group) {
                const plan = plans.get(item.id);
                if (!plan || !plan.positions) return;
                frames.push({ id: item.id, ...rectangle(plan, p) });
                for (const child of graph.children.get(item.id)) {
                    if (child.visible === false || child.shape) continue;
                    const point = plan.positions.get(child.id) || child;
                    collect(child, { x: p.x + point.x - plan.x, y: p.y + point.y - plan.y });
                }
                return;
            }
            local.set(item.id, p);
            bodies.push({ id: item.id, ...bodyRectangle(item, p) });
            if (item.label) labels.push({ id: item.id, ...rectangle(item.label, { x: p.x + item.label.x, y: p.y + item.label.y }) });
        }
        for (const item of block.group) {
            const p = block.points.get(item.id);
            collect(item, { x: at.x + p.x - origin.x, y: at.y + p.y - origin.y });
        }
        for (const edge of graph.pairs) if (local.has(edge.source) && local.has(edge.target))
            internal.push({ source: edge.source, target: edge.target, a: local.get(edge.source), b: local.get(edge.target) });
    }
    const belongs = (nodeId, groupId) => {
        for (let id = graph.nodes.get(nodeId)?.parent; id != null; id = graph.groups.get(id)?.parent) if (id === groupId) return true;
        return false;
    };
    let obstructions = 0, deviceHits = 0, labelHits = 0, foreignHits = 0, crossings = 0, length = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        length += Math.hypot(line.a.x - line.b.x, line.a.y - line.b.y);
        for (const box of boxes) if (box.id !== line.source && box.id !== line.target && throughRectangle(line.a, line.b, box)) obstructions++;
        for (const frame of frames) if (!belongs(line.sourcePort, frame.id) && !belongs(line.targetPort, frame.id)
            && throughRectangle(line.a, line.b, frame)) foreignHits++;
        for (const box of bodies) if (box.id !== line.sourcePort && box.id !== line.targetPort && throughRectangle(line.a, line.b, box)) deviceHits++;
        for (const box of labels) if (box.id !== line.sourcePort && box.id !== line.targetPort && throughRectangle(line.a, line.b, box)) labelHits++;
        for (const peer of internal) if (![peer.source, peer.target].includes(line.sourcePort)
            && ![peer.source, peer.target].includes(line.targetPort) && crosses(line.a, line.b, peer.a, peer.b)) crossings++;
        const stride = Math.max(1, Math.ceil(lines.length / 250));
        for (let j = i + 1; j < lines.length; j += stride) {
            const peer = lines[j];
            if (crosses(line.a, line.b, peer.a, peer.b)) crossings++;
        }
    }
    const area = bounds(boxes);
    return { obstructions, deviceHits, labelHits, foreignHits, crossings, length, area: area.w * area.h, aspect: Math.max(area.w / area.h, area.h / area.w) };
}

function chooseGeometry(candidates) {
    let eligible = candidates;
    for (const key of ['deviceHits', 'labelHits', 'obstructions', 'crossings']) {
        const minimum = Math.min(...eligible.map(candidate => candidate.metrics[key]));
        eligible = eligible.filter(candidate => candidate.metrics[key] <= minimum + (minimum ? Math.max(1, minimum * .20) : 0));
    }
    return eligible.sort((a, b) => a.metrics.length - b.metrics.length || a.metrics.area - b.metrics.area)[0];
}

function refineRegions(vertices, edges, candidate, gap, graph, plans) {
    if (vertices.length > 110 || edges.length > 400 || vertices.length < 3) return candidate;
    const byId = new Map(vertices.map(vertex => [vertex.id, vertex]));
    const incident = new Map(vertices.map(vertex => [vertex.id, []]));
    for (const edge of edges) {
        incident.get(edge.source).push({ peer: edge.target, self: edge.from, other: edge.to });
        incident.get(edge.target).push({ peer: edge.source, self: edge.to, other: edge.from });
    }
    const obstructing = (vertex, points) => {
        const shape = rectangle(vertex, points.get(vertex.id));
        return edges.flatMap(edge => {
            if (edge.source === vertex.id || edge.target === vertex.id) return [];
            const p = points.get(edge.source), q = points.get(edge.target);
            const a = { x: p.x + edge.from.x, y: p.y + edge.from.y }, b = { x: q.x + edge.to.x, y: q.y + edge.to.y };
            return throughRectangle(a, b, shape) ? [{ a, b }] : [];
        });
    };
    const order = vertices.filter(vertex => incident.get(vertex.id).length)
        .map(vertex => ({ vertex, blocked: obstructing(vertex, candidate.points).length }))
        .sort((a, b) => b.blocked - a.blocked || incident.get(b.vertex.id).length - incident.get(a.vertex.id).length
            || a.vertex.id.localeCompare(b.vertex.id)).slice(0, 18).map(item => item.vertex);
    let best = candidate, trials = 0, accepted = 0;
    const better = (a, b) => {
        const critical = ['foreignHits', 'deviceHits', 'labelHits', 'obstructions', 'crossings'];
        return critical.every(key => a[key] <= b[key]) && (critical.some(key => a[key] < b[key])
            || a.length < b.length * .995 && a.area <= b.area * 1.05);
    };
    for (const vertex of order) {
        const at = best.points.get(vertex.id), peers = incident.get(vertex.id);
        const target = peers.reduce((p, link) => {
            const q = best.points.get(link.peer);
            return { x: p.x + (q.x + link.other.x - link.self.x) / peers.length,
                y: p.y + (q.y + link.other.y - link.self.y) / peers.length };
        }, { x: 0, y: 0 });
        const sites = [target, { x: target.x, y: at.y }, { x: at.x, y: target.y }];
        for (const { a, b } of obstructing(vertex, best.points).slice(0, 4)) {
            const length = Math.hypot(b.x - a.x, b.y - a.y);
            if (!length) continue;
            const nx = (b.y - a.y) / length, ny = (a.x - b.x) / length;
            const offset = (at.x - a.x) * nx + (at.y - a.y) * ny;
            const clearance = Math.abs(nx) * vertex.w / 2 + Math.abs(ny) * vertex.h / 2 + gap;
            for (const side of [-1, 1]) sites.push({ x: at.x + nx * (side * clearance - offset),
                y: at.y + ny * (side * clearance - offset) });
        }
        for (const id of [...new Set(peers.map(link => link.peer))].slice(0, 4)) {
            const neighbor = byId.get(id), p = best.points.get(id);
            for (const side of [-1, 1]) sites.push({ x: p.x + side * ((vertex.w + neighbor.w) / 2 + gap), y: p.y },
                { x: p.x, y: p.y + side * ((vertex.h + neighbor.h) / 2 + gap) });
        }
        for (const p of sites) {
            if (trials >= 110) break;
            const box = rectangle(vertex, p, gap / 4);
            if (vertices.some(other => {
                if (other.id === vertex.id) return false;
                const b = rectangle(other, best.points.get(other.id), gap / 4);
                return box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1;
            })) continue;
            const points = new Map(best.points); points.set(vertex.id, p);
            const metrics = measure(vertices, edges, points, graph, plans); trials++;
            if (better(metrics, best.metrics)) { best = { ...candidate, points, metrics }; accepted++; }
        }
        if (trials >= 110) break;
    }
    return { ...best, refinement: { trials, accepted, before: candidate.metrics, after: best.metrics } };
}

function frontierPlacement(vertices, edges, gap, seed) {
    const byId = new Map(vertices.map(vertex => [vertex.id, vertex]));
    const incident = new Map(vertices.map(vertex => [vertex.id, []]));
    for (const edge of edges) {
        incident.get(edge.source).push({ peer: edge.target, self: edge.from, other: edge.to });
        incident.get(edge.target).push({ peer: edge.source, self: edge.to, other: edge.from });
    }
    const points = new Map(), occupied = [], lines = [];
    const pending = new Set(vertices.map(vertex => vertex.id));
    const overlaps = (a, b) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
    const endpoint = (at, offset) => ({ x: at.x + offset.x, y: at.y + offset.y });
    const attached = id => incident.get(id).filter(edge => points.has(edge.peer));
    const record = (id, at) => {
        for (const link of attached(id)) lines.push({ a: endpoint(at, link.self), b: endpoint(points.get(link.peer), link.other), source: id, target: link.peer });
        points.set(id, at); pending.delete(id);
        occupied.push({ id, ...rectangle(byId.get(id), at, gap / 3) });
    };
    // A deterministic alternate start tests a distinct traversal of the same
    // connected quotient. This is only an ordering heuristic, not a role.
    const roots = vertices.slice().sort((a, b) => incident.get(b.id).length - incident.get(a.id).length || a.id.localeCompare(b.id));
    record(roots[seed % Math.min(roots.length, 3)].id, { x: 0, y: 0 });
    while (pending.size) {
        const id = [...pending].sort((a, b) => attached(b).length - attached(a).length
            || incident.get(b).length - incident.get(a).length || a.localeCompare(b))[0];
        const block = byId.get(id), links = attached(id);
        const frame = bounds(occupied);
        const sites = [];
        const addSites = peer => {
            const target = points.get(peer.id);
            for (const lane of [1, 1.6, 2.4]) for (const angle of Array.from({ length: 12 }, (_, i) => i * Math.PI / 6)) {
                const dx = Math.cos(angle), dy = Math.sin(angle);
                const extent = Math.min(((block.w + peer.w) / 2 + gap) / Math.max(.001, Math.abs(dx)),
                    ((block.h + peer.h) / 2 + gap) / Math.max(.001, Math.abs(dy)));
                sites.push({ x: target.x + dx * extent * lane, y: target.y + dy * extent * lane });
            }
        };
        for (const peer of [...new Set(links.map(link => link.peer))].slice(0, 12)) addSites(byId.get(peer));
        for (const side of [-1, 1]) {
            const dx = (frame.w + block.w) / 2 + gap, dy = (frame.h + block.h) / 2 + gap;
            sites.push({ x: frame.x + side * dx, y: frame.y }, { x: frame.x, y: frame.y + side * dy });
        }
        let best, bestQuality;
        for (const at of sites) {
            const box = rectangle(block, at, gap / 3);
            if (occupied.some(other => overlaps(box, other))) continue;
            let obstruction = 0, crossing = 0, length = 0;
            for (const line of lines) if (throughRectangle(line.a, line.b, box)) obstruction++;
            for (const link of links) {
                const a = endpoint(at, link.self), b = endpoint(points.get(link.peer), link.other);
                length += Math.hypot(a.x - b.x, a.y - b.y);
                for (const other of occupied) if (other.id !== link.peer && throughRectangle(a, b, other)) obstruction++;
                for (const line of lines) if (line.source !== link.peer && line.target !== link.peer && crosses(a, b, line.a, line.b)) crossing++;
            }
            const area = bounds([...occupied, box]), aspect = Math.max(area.w / area.h, area.h / area.w);
            const quality = [obstruction, crossing, length + Math.sqrt(area.w * area.h) * (.8 + .4 * Math.max(0, aspect - 2))];
            if (!bestQuality || quality.some((value, i) => value < bestQuality[i] && quality.slice(0, i).every((v, j) => v === bestQuality[j]))) {
                best = at; bestQuality = quality;
            }
        }
        if (!best) return null;
        record(id, best);
    }
    return points;
}

export async function spatialPlacement(blocks, adjacency, relations, options, engines, obstacles, limit, graph, plans) {
    if (limit || options.grid || blocks.some(block => block.fixed && adjacency.get(block.id).size)) return null;
    const byId = new Map(blocks.map(block => [block.id, block]));
    const result = new Map(), diagnostics = [], gap = options.groupGap;
    const parts = components(blocks.map(block => block.id), adjacency).sort((a, b) => b.length - a.length);
    const regions = [];
    for (const ids of parts) {
        const vertices = ids.map(id => byId.get(id));
        if (vertices.every(vertex => vertex.fixed)) {
            for (const vertex of vertices) result.set(vertex.id, { x: vertex.x, y: vertex.y });
            continue;
        }
        const idSet = new Set(ids), edges = relations.filter(edge => idSet.has(edge.source) && idSet.has(edge.target));
        const candidates = [];
        if (vertices.length === 1) candidates.push({ name: 'single', points: new Map([[ids[0], { x: 0, y: 0 }]]) });
        else {
            for (const seed of [options.seed, options.seed + 37]) candidates.push({ name: 'multilevel', ...multilevel(vertices, edges, gap, seed) });
            if (vertices.length <= 150 && edges.length <= 450) for (const seed of [options.seed, options.seed + 1]) {
                const points = frontierPlacement(vertices, edges, gap, seed);
                if (points) candidates.push({ name: 'port-frontier', points });
            }
            if (vertices.length <= 100 && engines.mesh) {
                try {
                    const localGraph = new Map(ids.map(id => [id, new Map([...adjacency.get(id)].filter(([peer]) => idSet.has(peer)))]));
                    const points = await engines.mesh(vertices, localGraph, { ...options, gap, levelGap: gap });
                    candidates.push({ name: 'fcose', points: relax(vertices, edges, points, gap, 70) });
                } catch (_) { /* existing multilevel solutions remain available */ }
            }
        }
        const measured = candidates.flatMap(candidate => {
            const points = pack(vertices, candidate.points, null, gap, 0, {});
            if (!points) return [];
            return [{ ...candidate, points, metrics: measure(vertices, edges, points, graph, plans) }];
        });
        const selected = chooseGeometry(measured);
        const chosen = selected && refineRegions(vertices, edges, selected, gap, graph, plans);
        if (!chosen) return null;
        diagnostics.push({ members: ids, profile: 'mesh', actual: chosen.name, placement: 'spatial-regions',
            levels: chosen.levels, alternatives: measured.map(({ name, metrics }) => ({ name, metrics })), refinement: chosen.refinement, skeleton: [] });
        regions.push({ vertices, points: chosen.points, area: bounds(vertices.map(vertex => rectangle(vertex, chosen.points.get(vertex.id)))) });
    }
    // Place the connected drawing first. Independent components are separate
    // rectangular regions; a large isolate grid never participates in springs.
    const fixed = [...obstacles, ...blocks.filter(block => block.fixed)];
    const packedRegions = regions.map((region, index) => ({ id: `region-${index}`, ...region.area, fixed: false }));
    const desire = new Map();
    let x = 0, y = 0, rowHeight = 0;
    const width = Math.max(...regions.map(region => region.area.w), Math.sqrt(regions.reduce((sum, region) => sum + region.area.w * region.area.h, 0)) * 1.35);
    for (const region of packedRegions) {
        if (x && x + region.w > width) { x = 0; y += rowHeight + gap * 2; rowHeight = 0; }
        desire.set(region.id, { x: x + region.w / 2, y: y + region.h / 2 });
        x += region.w + gap * 2; rowHeight = Math.max(rowHeight, region.h);
    }
    let positions = pack(packedRegions, desire, null, gap * 2, 0, {});
    if (!positions) return null;
    // A portal or empty fixed group is not part of the physical network. Keep
    // the complete connected composition together and place it beside those
    // explicit obstacles, so a distant portal does not create a vast empty Fit.
    if (fixed.length && packedRegions.length) {
        const drawing = bounds(packedRegions.map(region => rectangle(region, positions.get(region.id))));
        const staticFrame = bounds(fixed.map(item => rectangle(item)));
        const candidates = [
            { x: staticFrame.x + (staticFrame.w + drawing.w) / 2 + gap * 2, y: staticFrame.y },
            { x: staticFrame.x - (staticFrame.w + drawing.w) / 2 - gap * 2, y: staticFrame.y },
            { x: staticFrame.x, y: staticFrame.y + (staticFrame.h + drawing.h) / 2 + gap * 2 },
            { x: staticFrame.x, y: staticFrame.y - (staticFrame.h + drawing.h) / 2 - gap * 2 },
        ].map(target => {
            const moved = new Map([...positions].map(([id, point]) => [id,
                { x: point.x + target.x - drawing.x, y: point.y + target.y - drawing.y }]));
            const frame = bounds([...fixed.map(item => rectangle(item)), ...packedRegions.map(region => rectangle(region, moved.get(region.id)))]);
            const aspect = Math.max(frame.w / frame.h, frame.h / frame.w);
            return { moved, cost: frame.w * frame.h * (1 + .4 * Math.max(0, aspect - 1.8)) };
        }).sort((a, b) => a.cost - b.cost);
        positions = candidates[0].moved;
    }
    for (const [i, region] of regions.entries()) {
        const at = positions.get(`region-${i}`);
        for (const [id, p] of region.points) result.set(id, { x: at.x + p.x - region.area.x, y: at.y + p.y - region.area.y });
    }
    return { points: result, method: 'multilevel-spatial', diagnostics, trials: diagnostics.reduce((n, run) => n + run.alternatives.length, 0),
        accepted: diagnostics.length, protected: new Set(blocks.filter(block => block.group.length > 1).map(block => block.id)) };
}
