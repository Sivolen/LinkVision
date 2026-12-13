export function normalize(topology) {
    const nodes = new Map(), groups = new Map(), adjacency = new Map(), pairs = new Map();
    const order = (a, b) => String(a.id).localeCompare(String(b.id), 'en');
    for (const raw of [...topology.groups, ...topology.nodes].sort(order)) {
        const id = String(raw.id);
        if (nodes.has(id) || groups.has(id) || !id || ![raw.x, raw.y, raw.w, raw.h].every(Number.isFinite)
            || Math.abs(raw.x) > 1e7 || Math.abs(raw.y) > 1e7 || raw.w <= 0 || raw.h <= 0 || raw.w > 1e6 || raw.h > 1e6) {
            throw new Error('invalid-topology');
        }
        const dimension = (body, fallback) => Number.isFinite(body) && body > 0 && body <= 1e6 ? body : fallback;
        const item = { ...raw, id, parent: raw.parent == null ? null : String(raw.parent) };
        if (!item.group) {
            // Older callers may supply a combined label footprint in w/h.
            item.iconW = item.w = dimension(raw.iconW, raw.w);
            item.iconH = item.h = dimension(raw.iconH, raw.h);
        }
        (raw.group ? groups : nodes).set(id, item);
        adjacency.set(id, new Map());
    }
    const children = new Map([[null, []], ...[...groups.keys()].map(id => [id, []])]);
    for (const item of [...groups.values(), ...nodes.values()]) {
        if (!children.has(item.parent)) throw new Error('invalid-parent');
        children.get(item.parent).push(item);
    }
    const postorder = [];
    const queue = [...children.get(null)];
    for (let i = 0; i < queue.length; i++) {
        const node = queue[i];
        postorder.push(node);
        if (node.group) for (const child of children.get(node.id)) queue.push(child);
    }
    if (postorder.length !== groups.size + nodes.size) throw new Error('invalid-hierarchy');
    postorder.reverse();
    const seen = new Set();
    for (const edge of [...topology.edges].sort(order)) {
        const a = String(edge.source), b = String(edge.target);
        if (seen.has(edge.id) || edge.visible === false || edge.service || a === b || !adjacency.has(a) || !adjacency.has(b)) continue;
        seen.add(edge.id);
        const source = a < b ? a : b, target = a < b ? b : a;
        const key = JSON.stringify([source, target]);
        let pair = pairs.get(key);
        if (!pair) {
            pair = { source, target, physical: 0, speed: 0, manual: false };
            pairs.set(key, pair);
            adjacency.get(source).set(target, pair);
            adjacency.get(target).set(source, pair);
        }
        pair.physical++;
        if (Number.isFinite(edge.speed)) pair.speed = Math.max(pair.speed, edge.speed);
        pair.manual ||= Boolean(edge.manual);
        if (!pair.route && edge.manual?.points?.length) {
            pair.route = { ...edge.manual, reverse: a !== source };
        }
    }
    return { nodes, groups, adjacency, pairs: [...pairs.values()], children, postorder };
}

export function components(ids, adjacency) {
    const pending = new Set(ids), result = [];
    for (const id of ids) {
        if (!pending.delete(id)) continue;
        const queue = [id];
        for (let i = 0; i < queue.length; i++) {
            for (const peer of adjacency.get(queue[i]).keys()) if (pending.delete(peer)) queue.push(peer);
        }
        result.push(queue);
    }
    return result;
}

// Brandes on a bounded deterministic root sample. Also records shortest-path
// transit across branches, rather than elevating access switches by degree.
export function transitScores(adjacency, ids = [...adjacency.keys()]) {
    const scores = new Map(ids.map(id => [id, 0]));
    const stride = Math.max(1, Math.ceil(ids.length / 16));
    for (let i = 0; i < ids.length; i += stride) {
        const root = ids[i], queue = [root], depth = new Map([[root, 0]]), paths = new Map([[root, 1]]);
        const parents = new Map(), share = new Map();
        for (let j = 0; j < queue.length; j++) {
            const id = queue[j], next = depth.get(id) + 1;
            for (const peer of adjacency.get(id).keys()) {
                if (!depth.has(peer)) {
                    depth.set(peer, next); paths.set(peer, 0); parents.set(peer, []); queue.push(peer);
                }
                if (depth.get(peer) === next) {
                    paths.set(peer, paths.get(peer) + paths.get(id));
                    parents.get(peer).push(id);
                }
            }
        }
        for (let j = queue.length - 1; j > 0; j--) {
            const id = queue[j], amount = share.get(id) || 0;
            scores.set(id, (scores.get(id) || 0) + amount);
            for (const parent of parents.get(id)) {
                share.set(parent, (share.get(parent) || 0) + (1 + amount) * paths.get(parent) / paths.get(id));
            }
        }
    }
    return scores;
}

export function networkRoles(graph, zones = new Map()) {
    const transit = transitScores(graph.adjacency);
    const max = Math.max(1, ...transit.values());
    const roles = Object.create(null);
    for (const [id, item] of graph.nodes) {
        const neighbors = graph.adjacency.get(id);
        const outside = new Set([...neighbors.keys()].map(peer => zones.get(peer) ?? graph.nodes.get(peer)?.parent)
            .filter(parent => parent != null && parent !== (zones.get(id) ?? item.parent))).size;
        const degree = neighbors.size, through = transit.get(id) / max;
        const hint = `${item.type || ''} ${item.name || ''}`.toLowerCase();
        const speed = Math.max(0, ...[...neighbors.values()].map(edge => edge.speed));
        let role = 'Unknown', confidence = 0.25;
        if (degree <= 1) [role, confidence] = ['Endpoint', degree ? 0.85 : 0.5];
        else if (outside >= 2 && through > 0.2) [role, confidence] = ['Core', speed >= 1e10 ? 0.9 : 0.78];
        else if (degree >= 3 && /\bspine\b/.test(hint)) [role, confidence] = ['Spine', 0.67];
        else if (/\b(border|gateway|router)\b/.test(hint)) [role, confidence] = [outside ? 'Border' : 'Gateway', 0.62];
        else if (degree >= 2 && /\bleaf\b/.test(hint)) [role, confidence] = ['Leaf', 0.67];
        else if (outside && through > 0.08) [role, confidence] = ['Distribution', 0.65];
        else if (degree >= 8 && [...neighbors.keys()].filter(peer => graph.adjacency.get(peer).size === 1).length >= degree / 2) {
            [role, confidence] = ['Hub', 0.83];
        } else if (degree === 2 && through > 0.04) [role, confidence] = ['Transit', 0.67];
        else if (degree >= 2) [role, confidence] = ['Access', 0.43];
        roles[id] = item.role ? { role: item.role, confidence: 1 } : { role, confidence };
    }
    return roles;
}

// Deterministic, size-limited label propagation on ungrouped siblings.
export function communities(ids, adjacency, roles) {
    const labels = new Map(ids.map(id => [id, id]));
    const sizes = new Map(ids.map(id => [id, 1]));
    for (let pass = 0; pass < 5; pass++) {
        let changed = false;
        for (const id of ids) {
            if (['Core', 'Border', 'Hub'].includes(roles[id]?.role)) continue;
            const weights = new Map(), current = labels.get(id);
            for (const [peer, edge] of adjacency.get(id)) {
                if (!labels.has(peer) || ['Core', 'Border', 'Hub'].includes(roles[peer]?.role)) continue;
                const label = labels.get(peer);
                weights.set(label, (weights.get(label) || 0) + 1 + (edge.speed >= 1e10 ? 0.25 : 0));
            }
            let best = current, value = weights.get(current) || 0;
            for (const [label, weight] of weights) {
                if (sizes.get(label) < 48 && (weight > value || weight === value && label < best)) {
                    best = label; value = weight;
                }
            }
            if (best !== current) {
                labels.set(id, best); sizes.set(best, sizes.get(best) + 1);
                sizes.set(current, sizes.get(current) - 1); changed = true;
            }
        }
        if (!changed) break;
    }
    const result = new Map();
    for (const [id, label] of labels) {
        if (!result.has(label)) result.set(label, []);
        result.get(label).push(id);
    }
    return [...result.values()];
}

export function structuralStats(ids, adjacency) {
    const level = new Map(), low = new Map(), articulation = new Set(), bridges = [], biconnected = [], pending = [];
    let tick = 0;
    for (const root of ids) {
        if (level.has(root)) continue;
        level.set(root, ++tick); low.set(root, tick);
        const stack = [{ id: root, neighbors: adjacency.get(root).keys(), count: 0 }];
        while (stack.length) {
            const entry = stack.at(-1), { id, parent } = entry;
            const step = entry.neighbors.next();
            if (step.done) {
                stack.pop();
                if (parent == null) {
                    if (entry.count > 1) articulation.add(id);
                } else {
                    low.set(parent, Math.min(low.get(parent), low.get(id)));
                    if (low.get(id) > level.get(parent)) bridges.push([parent, id]);
                    if (low.get(id) >= level.get(parent)) {
                        if (stack.at(-1).parent != null) articulation.add(parent);
                        const block = new Set();
                        while (pending.length) {
                            const [a, b] = pending.pop();
                            block.add(a); block.add(b);
                            if (a === parent && b === id) break;
                        }
                        if (block.size) biconnected.push([...block]);
                    }
                }
            } else if (step.value !== parent) {
                const peer = step.value;
                if (level.has(peer)) {
                    if (level.get(peer) < level.get(id)) pending.push([id, peer]);
                    low.set(id, Math.min(low.get(id), level.get(peer)));
                }
                else {
                    entry.count++;
                    pending.push([id, peer]);
                    level.set(peer, ++tick); low.set(peer, tick);
                    stack.push({ id: peer, parent: id, neighbors: adjacency.get(peer).keys(), count: 0 });
                }
            }
        }
    }
    return { articulation: [...articulation], bridges, biconnected };
}
