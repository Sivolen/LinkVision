function bipartition(items, adj) {
    const color = new Map([[items[0].id, 0]]), queue = [items[0].id];
    for (let i = 0; i < queue.length; i++) {
        const id = queue[i], next = 1 - color.get(id);
        for (const peer of adj.get(id).keys()) {
            if (!color.has(peer)) { color.set(peer, next); queue.push(peer); }
            else if (color.get(peer) !== next) return null;
        }
    }
    if (queue.length !== items.length) return null;
    return [items.filter(n => color.get(n.id) === 0), items.filter(n => color.get(n.id) === 1)];
}

function ringOrder(items, adj) {
    const remaining = new Set(items.map(n => n.id));
    const degree = new Map(items.map(n => [n.id, adj.get(n.id).size]));
    const leaves = [...remaining].filter(id => degree.get(id) < 2);
    for (let i = 0; i < leaves.length; i++) {
        const id = leaves[i];
        remaining.delete(id);
        for (const peer of adj.get(id).keys()) {
            degree.set(peer, degree.get(peer) - 1);
            if (remaining.has(peer) && degree.get(peer) === 1) leaves.push(peer);
        }
    }
    if (remaining.size < 3 || remaining.size < items.length / 2 || [...remaining].some(id => degree.get(id) !== 2)) return null;
    const first = remaining.values().next().value, order = [first];
    remaining.delete(first);
    while (true) {
        const next = [...adj.get(order.at(-1)).keys()].find(id => remaining.has(id));
        if (!next) return remaining.size ? null : order;
        order.push(next); remaining.delete(next);
    }
}

export function detectProfile(items, adj, roles) {
    const edges = items.reduce((sum, item) => sum + adj.get(item.id).size, 0) / 2;
    const ordered = [...items].sort((a, b) => adj.get(b.id).size - adj.get(a.id).size);
    if (items.length <= 2) return 'hierarchy';
    const ring = ringOrder(items, adj);
    const sides = bipartition(items, adj);
    if (sides && sides.every(side => side.length >= 2)) {
        const signal = items.some(item => ['Spine', 'Leaf'].includes(roles[item.id]?.role));
        const density = edges / (sides[0].length * sides[1].length);
        if (density >= 0.6 && (signal || !ring && Math.max(...sides.map(side => side.length)) >= 3)
            && items.filter(item => adj.get(item.id).size < 2).length <= items.length / 4) return 'leaf-spine';
    }
    if (ring) return 'ring';
    const hub = adj.get(ordered[0].id).size;
    if (hub >= 3 && hub >= (items.length - 1) * 0.65 && edges <= items.length * 1.65) return 'hub';
    return edges <= items.length * 1.45 ? 'hierarchy' : 'mesh';
}

function rows(levels, options) {
    const result = new Map();
    const horizontal = options.orientation === 'horizontal';
    const main = item => horizontal ? item.w : item.h;
    const cross = item => horizontal ? item.h : item.w;
    let offset = 0;
    for (const items of levels) {
        if (!items.length) continue;
        const depth = Math.max(...items.map(main));
        let next = -items.reduce((sum, item) => sum + cross(item) + options.gap, -options.gap) / 2;
        for (const item of items) {
            const u = offset + depth / 2, v = next + cross(item) / 2;
            result.set(item.id, horizontal ? { x: u, y: v } : { x: v, y: u });
            next += cross(item) + options.gap;
        }
        offset += depth + options.levelGap;
    }
    return result;
}

function circular(items, gap) {
    const circumference = items.reduce((sum, item) => sum + Math.hypot(item.w, item.h) + gap, 0);
    const radius = Math.max(50, circumference / (2 * Math.PI) + gap);
    let arc = 0;
    return new Map(items.map(item => {
        const length = Math.hypot(item.w, item.h) + gap;
        const angle = 2 * Math.PI * (arc + length / 2) / circumference - Math.PI / 2;
        arc += length;
        return [item.id, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) }];
    }));
}

export async function arrange(items, adj, profile, roles, options, engines) {
    if (options.engineRun) options.engineRun.actual = items.length === 1 ? 'singleton' : profile;
    if (items.length === 1) return new Map([[items[0].id, { x: 0, y: 0 }]]);
    const byId = new Map(items.map(item => [item.id, item]));
    if (profile === 'circle') return circular(items, options.gap);
    if (profile === 'ring') {
        const ring = ringOrder(items, adj);
        if (ring) {
            const placed = circular(ring.map(id => byId.get(id)), options.gap);
            const queue = [...ring];
            for (let i = 0; i < queue.length; i++) {
                const id = queue[i], at = placed.get(id);
                let branch = 0;
                for (const peer of adj.get(id).keys()) {
                    if (placed.has(peer)) continue;
                    const angle = Math.atan2(at.y, at.x) + 0.42 * (branch++ % 2 ? -branch : branch - 1);
                    const step = options.levelGap + Math.max(byId.get(peer).w, byId.get(peer).h, byId.get(id).w, byId.get(id).h);
                    placed.set(peer, { x: at.x + Math.cos(angle) * step, y: at.y + Math.sin(angle) * step });
                    queue.push(peer);
                }
            }
            return placed;
        }
        if (options.engineRun) {
            options.engineRun.actual = 'circle';
            options.engineRun.reason = 'no-ring';
            options.engineRun.adaptation = true;
        }
        return circular(items, options.gap);
    }
    if (profile === 'grid') {
        const width = Math.ceil(Math.sqrt(items.length));
        const lines = [];
        for (let i = 0; i < items.length; i += width) lines.push(items.slice(i, i + width));
        return rows(lines, options);
    }
    if (profile === 'leaf-spine') {
        const tiers = bipartition(items, adj) || [
            items.filter(item => ['Core', 'Spine'].includes(roles[item.id]?.role)),
            items.filter(item => !['Core', 'Spine'].includes(roles[item.id]?.role)),
        ];
        if (tiers.every(side => side.length)) {
            const spine = side => side.filter(item => roles[item.id]?.role === 'Spine').length;
            if (spine(tiers[1]) > spine(tiers[0]) || !spine(tiers[0]) && !spine(tiers[1]) && tiers[1].length < tiers[0].length) tiers.reverse();
            const rank = new Map(tiers[0].map((item, index) => [item.id, index]));
            const average = item => [...adj.get(item.id).keys()].reduce((sum, id) => sum + (rank.get(id) || 0), 0) / Math.max(1, adj.get(item.id).size);
            tiers[1].sort((a, b) => average(a) - average(b));
            const border = tiers[1].filter(item => roles[item.id]?.role === 'Border');
            return rows([tiers[0], tiers[1].filter(item => !border.includes(item)), border], options);
        }
        profile = 'hierarchy';
    }
    if (profile === 'hub') {
        const central = [...items].sort((a, b) => adj.get(b.id).size - adj.get(a.id).size);
        const [hub, spare] = central;
        const dual = adj.get(spare.id).size >= Math.max(4, adj.get(hub.id).size * 0.65);
        const cores = central.slice(0, dual ? 2 : 1), outer = central.slice(cores.length);
        if (outer.length <= 10 && !dual) {
            if (options.engineRun) options.engineRun.actual = 'radial-hub';
            return new Map([[hub.id, { x: 0, y: 0 }], ...circular(outer, options.gap + 40)]);
        }
        if (options.engineRun) options.engineRun.actual = 'multi-row-fanout';
        const width = Math.max(4, Math.ceil(Math.sqrt(outer.length * 1.3)));
        const lines = [cores];
        for (let i = 0; i < outer.length; i += width) lines.push(outer.slice(i, i + width));
        return rows(lines, options);
    }
    const adapter = (profile === 'mesh' && items.length <= 110 || profile === 'hierarchy' && items.length <= 180)
        && engines?.[profile];
    const planned = profile === 'mesh' ? 'fCoSE' : profile === 'hierarchy' ? 'ELK Layered' : null;
    if (options.engineRun && planned) options.engineRun.planned = planned;
    if (adapter) {
        try {
            const result = await adapter(items, adj, options, roles);
            if (items.every(item => Number.isFinite(result.get(item.id)?.x) && Number.isFinite(result.get(item.id)?.y))) {
                if (options.engineRun) options.engineRun.actual = planned;
                return result;
            }
            if (options.engineRun) Object.assign(options.engineRun, { fallback: true, reason: 'non-finite or missing positions' });
        } catch (error) {
            if (options.engineRun) Object.assign(options.engineRun, {
                fallback: true, reason: String(error?.message || error).slice(0, 320),
            });
        }
    }
    if (options.engineRun && !adapter && planned) {
        const available = Boolean(engines?.[profile]);
        Object.assign(options.engineRun, available ? { adaptation: true, reason: 'segment size limit' }
            : { fallback: true, reason: 'adapter unavailable' });
    }
    if (options.engineRun) options.engineRun.actual = 'bounded levels';
    // Bounded size-aware levels also handle large segments without a force solve.
    const primary = item => ['Core', 'Spine', 'Gateway'].includes(roles[item.id]?.role);
    const roots = items.filter(primary);
    if (!roots.length) roots.push([...items].sort((a, b) => adj.get(b.id).size - adj.get(a.id).size)[0]);
    const levels = new Map(roots.map(item => [item.id, 0])), queue = roots.map(item => item.id);
    for (let i = 0; i < queue.length; i++) {
        for (const peer of adj.get(queue[i]).keys()) {
            if (!levels.has(peer)) { levels.set(peer, levels.get(queue[i]) + 1); queue.push(peer); }
        }
    }
    const lines = [];
    for (const item of items) (lines[levels.get(item.id) ?? 0] ??= []).push(item);
    return rows(lines, options);
}
