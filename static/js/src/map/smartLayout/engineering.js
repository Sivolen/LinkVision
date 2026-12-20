import { bounds, rectangle } from './packing.js';
import { components } from './topology.js';

// Geometry operates on measured footprints (including cards), with the
// orientation changing the axes rather than rotating the artwork.
function axes(options) {
    const horizontal = options.orientation === 'horizontal';
    return {
        cross: item => horizontal ? item.h : item.w,
        depth: item => horizontal ? item.w : item.h,
        point: (x, y) => horizontal ? { x: y, y: x } : { x, y },
    };
}

function distances(adj, roots) {
    const level = new Map(roots.map(id => [id, 0])), queue = [...roots];
    for (let i = 0; i < queue.length; i++) {
        for (const peer of adj.get(queue[i]).keys()) {
            if (level.has(peer)) continue;
            level.set(peer, level.get(queue[i]) + 1);
            queue.push(peer);
        }
    }
    return { level, queue };
}

function cycle(adj) {
    const degree = new Map([...adj].map(([id, peers]) => [id, peers.size]));
    const leaves = [...degree].filter(([, d]) => d < 2).map(([id]) => id);
    for (let i = 0; i < leaves.length; i++) {
        const id = leaves[i];
        if (!degree.has(id)) continue;
        degree.delete(id);
        for (const peer of adj.get(id).keys()) {
            if (!degree.has(peer)) continue;
            const next = degree.get(peer) - 1;
            degree.set(peer, next);
            if (next === 1) leaves.push(peer);
        }
    }
    if (degree.size < 3 || [...degree.values()].some(d => d !== 2)) return null;
    const first = degree.keys().next().value, order = [first];
    const pending = new Set(degree.keys());
    pending.delete(first);
    while (pending.size) {
        const next = [...adj.get(order.at(-1)).keys()].find(id => pending.has(id));
        if (!next) return null;
        order.push(next);
        pending.delete(next);
    }
    return order;
}

export function engineeringProfile(items, adjacency, roles, detected) {
    if (items.length < 2 || items.some(item => item.fixed || item.group)) return null;
    const ids = items.map(item => item.id);
    if (distances(adjacency, [ids[0]]).queue.length !== ids.length) return null;
    const degree = id => adjacency.get(id).size;
    const internal = id => [...adjacency.get(id).keys()].filter(peer => degree(peer) > 1).length;
    const links = ids.reduce((sum, id) => sum + degree(id), 0) / 2;
    const tree = links === ids.length - 1;
    if (tree && ids.every(id => degree(id) <= 2)) {
        return { profile: 'chain', roots: [ids.find(id => degree(id) === 1)] };
    }
    const hub = ids.find(id => degree(id) === ids.length - 1);
    if (tree && hub) return { profile: 'hub', roots: [hub] };
    // A ring may have arbitrarily many tree branches. Detect its 2-core
    // before community propagation or degree-based root selection.
    const ring = cycle(adjacency);
    if (ring && detected !== 'leaf-spine') return { profile: 'ring', roots: ring };
    if (detected === 'leaf-spine') {
        const { level } = distances(adjacency, [ids[0]]);
        const tiers = [ids.filter(id => level.get(id) % 2 === 0), ids.filter(id => level.get(id) % 2 === 1)];
        const spines = tier => tier.filter(id => roles[id]?.role === 'Spine').length;
        if (spines(tiers[1]) > spines(tiers[0]) || !spines(tiers[0]) && !spines(tiers[1]) && tiers[1].length < tiers[0].length) tiers.reverse();
        return { profile: 'leaf-spine', roots: tiers[0] };
    }
    const named = items.filter(item => degree(item.id) > 1 && (
        ['Core', 'Spine', 'Border'].includes(item.role)
        || /(?:^|[^a-zа-я])(?:core|spine|ядро)(?:[^a-zа-я]|$)/i.test([item.name, item.hostname, item.type].filter(Boolean).join(' '))
    )).map(item => item.id);
    // A pair with a shared set of downstream switches is evidence of a
    // redundant tier, even when neither hostname carries role information.
    // Ignore terminal hosts when looking for such a pair.
    let pair = [], pairScore = 0;
    const infrastructureCount = ids.filter(id => degree(id) > 1).length;
    const candidates = ids.filter(id => degree(id) >= 3 && internal(id) >= 2)
        .sort((a, b) => internal(b) - internal(a)).slice(0, 64);
    for (let i = 0; i < candidates.length; i++) {
        const a = candidates[i], peers = adjacency.get(a);
        for (const b of candidates.slice(i + 1)) {
            const common = [...adjacency.get(b).keys()].filter(id => peers.has(id) && degree(id) > 1).length;
            if (common < 3 || common < infrastructureCount * 0.25 || common < Math.max(internal(a), internal(b)) * 0.6) continue;
            const strength = common * 2 - Math.abs(internal(a) - internal(b));
            if (strength > pairScore) { pairScore = strength; pair = [a, b]; }
        }
    }
    if (!tree && !named.length && !pair.length) return null;
    // Very dense graphs still need the force solver unless equipment roles
    // identify a tier explicitly. A near-complete mesh has no hierarchy.
    if (!tree && !named.length && links > ids.length * 2.5) return null;
    const ordered = ids.slice().sort((a, b) => internal(b) - internal(a)
        || Number(roles[b]?.role === 'Gateway') - Number(roles[a]?.role === 'Gateway')
        || degree(b) - degree(a));
    const roots = named.length && named.length < ids.length / 2 ? named : pair.length ? pair : [ordered[0]];
    return { profile: 'hierarchy', roots, backbone: named.length > 0 || pair.length > 0 };
}

// Reserve the width of complete branches before placing a parent. Every
// physical edge remains in the caller's graph. The ownership tree is only
// used to reserve space for shared descendants once.
function layered(items, adj, roots, options) {
    const byId = new Map(items.map(item => [item.id, item]));
    const { cross, depth, point } = axes(options);
    const { level, queue } = distances(adj, roots);
    const children = new Map(queue.map(id => [id, []]));
    const rank = new Map(queue.map((id, i) => [id, i]));
    for (const id of queue.slice(roots.length)) {
        const parents = [...adj.get(id).keys()].filter(peer => level.get(peer) === level.get(id) - 1);
        // Keep multi-homed descendants together under the same primary
        // parent, and leave secondary connections visible across the band.
        parents.sort((a, b) => rank.get(a) - rank.get(b));
        children.get(parents[0]).push(id);
    }
    const widths = new Map(), heights = [];
    for (const id of queue.slice().reverse()) {
        const item = byId.get(id), branches = children.get(id);
        const width = branches.reduce((sum, child) => sum + widths.get(child) + options.gap, -options.gap);
        widths.set(id, Math.max(cross(item), width));
        heights[level.get(id)] = Math.max(heights[level.get(id)] || 0, depth(item));
    }
    const levels = [];
    let y = 0;
    for (const height of heights) { levels.push(y + height / 2); y += height + options.levelGap; }
    const result = new Map();
    const forestWidth = roots.reduce((sum, id) => sum + widths.get(id) + options.gap, -options.gap);
    let left = -forestWidth / 2;
    const stack = roots.map(id => {
        const entry = { id, left };
        left += widths.get(id) + options.gap;
        return entry;
    });
    while (stack.length) {
        const { id, left } = stack.pop(), width = widths.get(id), branches = children.get(id);
        const center = left + width / 2;
        result.set(id, point(center, levels[level.get(id)]));
        const content = branches.reduce((sum, child) => sum + widths.get(child) + options.gap, -options.gap);
        let next = center - content / 2;
        for (const child of branches) {
            stack.push({ id: child, left: next });
            next += widths.get(child) + options.gap;
        }
    }
    // Parallel roots form a centred, equally spaced backbone row. This is
    // especially important when ownership arbitrarily favours one uplink.
    if (roots.length > 1) {
        const span = roots.reduce((sum, id) => sum + cross(byId.get(id)) + options.gap, -options.gap);
        const firstTier = queue.filter(id => level.get(id) === 1);
        const crossPosition = id => options.orientation === 'horizontal' ? result.get(id).y : result.get(id).x;
        const center = firstTier.reduce((sum, id) => sum + crossPosition(id), 0) / Math.max(1, firstTier.length);
        let offset = center - span / 2;
        for (const id of roots) {
            const w = cross(byId.get(id));
            result.set(id, point(offset + w / 2, levels[0]));
            offset += w + options.gap;
        }
    }
    return result;
}

function radial(items, root, gap) {
    // Uniform slots around a single perimeter. Unlike several concentric
    // rows, straight spokes cannot run through a nearer endpoint.
    const diameter = Math.max(...items.map(item => Math.hypot(item.w, item.h)));
    const count = items.length;
    const radius = Math.max(root ? Math.hypot(root.w, root.h) / 2 + diameter / 2 + gap : 0,
        count > 1 ? (diameter + gap) / (2 * Math.sin(Math.PI / count)) : diameter + gap);
    return new Map(items.map((item, i) => [item.id, {
        x: radius * Math.cos(2 * Math.PI * i / count - Math.PI / 2),
        y: radius * Math.sin(2 * Math.PI * i / count - Math.PI / 2),
    }]));
}

function ringWithBranches(items, adjacency, roots, options) {
    const byId = new Map(items.map(item => [item.id, item]));
    const ring = new Set(roots);
    const branchGraph = new Map(items.map(item => [item.id,
        new Map([...adjacency.get(item.id)].filter(([peer]) => !(ring.has(peer) && ring.has(item.id))))]));
    const plans = components(items.map(item => item.id), branchGraph).map(ids => {
        const root = ids.find(id => ring.has(id));
        const members = ids.map(id => byId.get(id));
        const square = members.map(item => ({ ...item, w: Math.hypot(item.w, item.h), h: Math.hypot(item.w, item.h) }));
        const points = layered(square, branchGraph, [root], { ...options, orientation: 'vertical' });
        const origin = points.get(root);
        const area = bounds(square.map(item => rectangle(item, points.get(item.id))));
        return { root, members, points, origin, width: area.w };
    });
    const byRoot = new Map(plans.map(plan => [plan.root, plan]));
    // Adjacent sectors reserve their full branch width at the innermost
    // circle. Beyond that circle the available angular space only increases.
    const width = Math.max(...plans.map(plan => plan.width));
    const radius = Math.max(60, (width + options.gap) / (2 * Math.sin(Math.PI / roots.length)));
    const result = new Map();
    for (const [index, id] of roots.entries()) {
        const angle = 2 * Math.PI * index / roots.length - Math.PI / 2;
        const nx = Math.cos(angle), ny = Math.sin(angle);
        const { points, origin } = byRoot.get(id);
        for (const [peer, at] of points) {
            const x = at.x - origin.x, y = radius + at.y - origin.y;
            result.set(peer, { x: nx * y - ny * x, y: ny * y + nx * x });
        }
    }
    return result;
}

export function arrangeEngineering(items, adjacency, specification, options) {
    const { profile, roots } = specification;
    if (profile === 'ring') return ringWithBranches(items, adjacency, roots, options);
    if (profile === 'hub') {
        const root = items.find(item => item.id === roots[0]);
        const spokes = items.filter(item => item !== root);
        if (spokes.length <= 10) return new Map([[root.id, { x: 0, y: 0 }], ...radial(spokes, root, options.gap)]);
        const stepX = Math.max(...spokes.map(item => item.w)) + options.gap;
        const stepY = Math.max(...spokes.map(item => item.h)) + options.gap;
        const columns = Math.max(2, Math.round(spokes.length * stepY / (2 * (stepX + stepY))) + 1);
        const rows = Math.max(2, Math.ceil(spokes.length / 2) - columns + 2);
        const w = Math.max((columns - 1) * stepX, root.w + 2 * stepX);
        const h = Math.max((rows - 1) * stepY, root.h + 2 * stepY);
        const perimeter = [];
        for (let i = 0; i < columns - 1; i++) perimeter.push({ x: -w / 2 + i * w / (columns - 1), y: -h / 2 });
        for (let i = 0; i < rows - 1; i++) perimeter.push({ x: w / 2, y: -h / 2 + i * h / (rows - 1) });
        for (let i = 0; i < columns - 1; i++) perimeter.push({ x: w / 2 - i * w / (columns - 1), y: h / 2 });
        for (let i = 0; i < rows - 1; i++) perimeter.push({ x: -w / 2, y: h / 2 - i * h / (rows - 1) });
        return new Map([[root.id, { x: 0, y: 0 }], ...spokes.map((item, index) =>
            [item.id, perimeter[Math.floor(index * perimeter.length / spokes.length)]])]);
    }
    if (profile === 'leaf-spine') return null; // existing specialized two-row layout
    return layered(items, adjacency, roots, options);
}

// Dimensionless geometry errors evaluated against the same inferred topology
// before and after placement. Lower is better; normalizing by typical
// footprint avoids rewarding layouts merely for scaling the map up.
export function measureEngineering(plans, positions) {
    let alignment = 0, symmetry = 0, spacing = 0, count = 0;
    const mean = values => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
    const deviation = values => {
        const center = mean(values);
        return mean(values.map(value => Math.abs(value - center)));
    };
    for (const { items, adjacency, specification, options } of plans) {
        const points = new Map(items.map(item => [item.id, positions.get(item.id) || item]));
        const { profile, roots } = specification;
        const scale = Math.max(1, mean(items.map(item => Math.hypot(item.w, item.h))) + options.gap);
        const weight = items.length;
        if (profile === 'ring') {
            const ring = roots.map(id => points.get(id));
            const center = { x: mean(ring.map(p => p.x)), y: mean(ring.map(p => p.y)) };
            const radii = ring.map(p => Math.hypot(p.x - center.x, p.y - center.y));
            symmetry += (deviation(radii) / scale + Number(mean(radii) < scale / 2)) * weight;
            spacing += deviation(ring.map((p, i) => Math.hypot(p.x - ring[(i + 1) % ring.length].x,
                p.y - ring[(i + 1) % ring.length].y))) / scale * weight;
        } else if (profile === 'hub') {
            const hub = points.get(roots[0]), spokes = items.filter(item => item.id !== roots[0]).map(item => points.get(item.id));
            symmetry += Math.hypot(hub.x - mean(spokes.map(p => p.x)), hub.y - mean(spokes.map(p => p.y))) / scale * weight;
        } else {
            const { level } = distances(adjacency, roots);
            const tiers = [];
            for (const item of items) (tiers[level.get(item.id)] ??= []).push(item.id);
            const along = options.orientation === 'horizontal' ? 'x' : 'y', across = along === 'x' ? 'y' : 'x';
            alignment += mean(tiers.map(tier => deviation(tier.map(id => points.get(id)[along])))) / scale * weight;
            const centers = tiers.map(tier => mean(tier.map(id => points.get(id)[along])));
            const intervals = centers.slice(1).map((center, i) => center - centers[i]);
            spacing += (deviation(intervals) / scale + mean(intervals.map(value => Math.max(0, 1 - value / scale)))) * weight;
            if (roots.length > 1 && tiers.length > 1) {
                symmetry += Math.abs(mean(roots.map(id => points.get(id)[across]))
                    - mean(tiers[1].map(id => points.get(id)[across]))) / scale * weight;
            }
        }
        count += weight;
    }
    return { alignment: alignment / Math.max(1, count), symmetry: symmetry / Math.max(1, count),
        intervalIrregularity: spacing / Math.max(1, count), measuredDevices: count };
}

export function assignEngineeringRoles(items, adjacency, specification, roles) {
    const { profile, roots, backbone } = specification;
    const rootIds = new Set(roots);
    const { level } = distances(adjacency, roots);
    for (const item of items) {
        if (item.role) continue;
        const id = item.id, peers = adjacency.get(id);
        let role;
        if (profile === 'hub' && rootIds.has(id)) role = 'Hub';
        else if (profile === 'ring' && rootIds.has(id)) role = 'Transit';
        else if (profile === 'leaf-spine') role = rootIds.has(id) ? 'Spine' : 'Leaf';
        else if (profile === 'chain' && peers.size > 1) role = 'Transit';
        else if (profile === 'hierarchy' && rootIds.has(id) && backbone) role = 'Core';
        else if (peers.size <= 1) role = 'Endpoint';
        else if (profile === 'hierarchy') {
            const downstream = [...peers.keys()].filter(peer => level.get(peer) > level.get(id));
            role = downstream.some(peer => adjacency.get(peer).size > 1) ? 'Distribution' : 'Access';
        }
        if (role) roles[id] = { role, confidence: 0.75 };
    }
}
