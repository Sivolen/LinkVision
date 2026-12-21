import { components } from './topology.js';
import { controlPosition } from '../linkGeometry.js';

export function rectangle(item, point = item, pad = 0) {
    return { x1: point.x - item.w / 2 - pad, x2: point.x + item.w / 2 + pad,
        y1: point.y - item.h / 2 - pad, y2: point.y + item.h / 2 + pad };
}

export function bounds(items, padding = 0) {
    if (!items.length) return { x: 0, y: 0, w: 1, h: 1 };
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const box of items) {
        left = Math.min(left, box.x1); right = Math.max(right, box.x2);
        top = Math.min(top, box.y1); bottom = Math.max(bottom, box.y2);
    }
    return { x: (left + right) / 2, y: (top + bottom) / 2,
        w: Math.max(1, right - left + padding * 2), h: Math.max(1, bottom - top + padding * 2) };
}

const intersects = (a, b) => a.x1 < b.x2 - 1e-7 && a.x2 > b.x1 + 1e-7 && a.y1 < b.y2 - 1e-7 && a.y2 > b.y1 + 1e-7;
export const contains = (container, box) => !container || box.x1 >= container.x1 - 1e-7 && box.x2 <= container.x2 + 1e-7
    && box.y1 >= container.y1 - 1e-7 && box.y2 <= container.y2 + 1e-7;

export function boxIndex(cellSize = 192) {
    const cells = new Map(), large = [], all = [];
    function keys(box) {
        const x1 = Math.floor(box.x1 / cellSize), x2 = Math.floor(box.x2 / cellSize);
        const y1 = Math.floor(box.y1 / cellSize), y2 = Math.floor(box.y2 / cellSize);
        if ((x2 - x1 + 1) * (y2 - y1 + 1) > 80) return null;
        const keys = [];
        for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) keys.push(`${x}:${y}`);
        return keys;
    }
    return {
        insert(box) {
            all.push(box);
            const slots = keys(box);
            if (!slots) { large.push(box); return; }
            for (const key of slots) {
                if (!cells.has(key)) cells.set(key, []);
                cells.get(key).push(box);
            }
        },
        overlaps(box, firstOnly = false) {
            const slots = keys(box);
            if (!slots) return firstOnly ? all.some(item => intersects(item, box)) : all.filter(item => intersects(item, box));
            const result = firstOnly ? null : new Set();
            const visit = list => {
                for (const item of list) {
                    if (!intersects(item, box)) continue;
                    if (firstOnly) return true;
                    result.add(item);
                }
                return false;
            };
            if (visit(large)) return true;
            for (const key of slots) if (visit(cells.get(key) || [])) return true;
            return firstOnly ? false : [...result];
        },
    };
}

export function pack(items, proposed, limit, gap, grid = 0, policy) {
    const boxFor = (item, point = item, pad = 0) => policy?.cards
        ? rectangle(bounds([visualRectangle(item, point)]), undefined, pad) : rectangle(item, point, pad);
    const gridPoint = point => grid ? { x: Math.round(point.x / grid) * grid, y: Math.round(point.y / grid) * grid } : point;
    const occupied = boxIndex();
    const result = new Map();
    for (const item of items.filter(item => item.fixed)) {
        occupied.insert(boxFor(item, item, gap / 4));
        result.set(item.id, { x: item.x, y: item.y });
    }
    const size = bounds(items.map(item => boxFor(item, policy && !item.fixed ? proposed.get(item.id) || item : item)), gap);
    const moving = items.filter(item => !item.fixed).sort((a, b) => (b.priority || 0) - (a.priority || 0) || b.w * b.h - a.w * a.h);
    let overflowY = size.y - size.h / 2;
    for (const item of moving) {
        const desired = proposed.get(item.id) || item;
        const at = policy && limit ? {
            x: Math.max(limit.x1 + item.w / 2, Math.min(limit.x2 - item.w / 2, desired.x)),
            y: Math.max(limit.y1 + item.h / 2, Math.min(limit.y2 - item.h / 2, desired.y)),
        } : desired;
        const test = point => {
            const snapped = gridPoint(point);
            const box = boxFor(item, snapped);
            return contains(limit, box) && !occupied.overlaps(boxFor(item, snapped, gap / 4), true) ? snapped : null;
        };
        let point = test(at);
        const stepX = item.w / 2 + gap, stepY = item.h / 2 + gap;
        if (policy && !point) {
            // Try nearby repairs in order of movement and link cost, with a
            // smaller first step than the generic rectangle packer.
            const candidates = [];
            if (policy.repairAtObstacle) {
                const footprint = boxFor(item, at, gap / 4);
                const dx = item.w / 2 + gap / 4 + (grid || 1e-4);
                const dy = item.h / 2 + gap / 4 + (grid || 1e-4);
                for (const obstacle of occupied.overlaps(footprint).slice(0, 8)) {
                    for (const point of [{ x: obstacle.x1 - dx, y: at.y }, { x: obstacle.x2 + dx, y: at.y },
                        { x: at.x, y: obstacle.y1 - dy }, { x: at.x, y: obstacle.y2 + dy }]) {
                        const candidate = test(point);
                        if (candidate) candidates.push(candidate);
                    }
                }
            }
            for (const fraction of [0.25, 0.5, 1, 1.65, 2.5, 4]) {
                for (const [x, y] of [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]]) {
                    const candidate = test({ x: at.x + x * stepX * fraction, y: at.y + y * stepY * fraction });
                    if (candidate) candidates.push(candidate);
                }
                if (candidates.length >= 4) break;
            }
            const cost = point => Math.hypot(point.x - desired.x, point.y - desired.y)
                + (policy.cost?.(item, point, result) || 0);
            candidates.sort((a, b) => cost(a) - cost(b));
            point = candidates[0];
        }
        for (let ring = 1; !point && ring <= 7; ring++) {
            for (let d = -ring; !point && d <= ring; d++) {
                for (const [x, y] of [[ring, d], [-ring, d], [d, ring], [d, -ring]]) {
                    point = test({ x: at.x + x * stepX, y: at.y + y * stepY });
                    if (point) break;
                }
            }
        }
        if (!policy) point ||= test(item);
        if (!point && !limit) {
            const x = size.x + size.w / 2 + item.w / 2 + gap + grid;
            for (let attempt = 0; !point && attempt < 32; attempt++) {
                point = test({ x, y: overflowY + item.h / 2 });
                overflowY += item.h + gap + grid;
            }
        }
        if (!point) return null;
        occupied.insert(boxFor(item, point, gap / 4));
        result.set(item.id, point);
    }
    return result;
}

export function bodyRectangle(item, point = item) {
    return rectangle({ w: item.iconW || item.w, h: item.iconH || item.h }, point);
}

export function visualRectangle(item, point = item) {
    const body = bodyRectangle(item, point);
    if (!item.label || item.group) return body;
    const label = rectangle(item.label, { x: point.x + item.label.x, y: point.y + item.label.y });
    return { x1: Math.min(body.x1, label.x1), x2: Math.max(body.x2, label.x2),
        y1: Math.min(body.y1, label.y1), y2: Math.max(body.y2, label.y2) };
}

const orient = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
export const crosses = (a, b, c, d) => orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0;

export function rectangleFraction(p, q, box) {
    let enter = 0, leave = 1;
    for (const [axis, min, max] of [['x', 'x1', 'x2'], ['y', 'y1', 'y2']]) {
        const delta = q[axis] - p[axis];
        if (!delta) {
            if (p[axis] <= box[min] || p[axis] >= box[max]) return 0;
            continue;
        }
        const a = (box[min] - p[axis]) / delta, b = (box[max] - p[axis]) / delta;
        enter = Math.max(enter, Math.min(a, b));
        leave = Math.min(leave, Math.max(a, b));
        if (enter >= leave) return 0;
    }
    return leave - enter;
}

export const throughRectangle = (p, q, box) => rectangleFraction(p, q, box) > 0;

export function spatialBalance(boxes, area) {
    const areas = [0, 0, 0, 0];
    for (const box of boxes) {
        const left = Math.max(0, Math.min(box.x2, area.x) - box.x1), right = box.x2 - box.x1 - left;
        const top = Math.max(0, Math.min(box.y2, area.y) - box.y1), bottom = box.y2 - box.y1 - top;
        areas[0] += left * top; areas[1] += right * top;
        areas[2] += left * bottom; areas[3] += right * bottom;
    }
    const total = areas.reduce((sum, part) => sum + part, 0);
    return areas.reduce((sum, part) => sum + Math.abs(part - total / 4), 0) / Math.max(1, total);
}

export function routeSegments(p, q, route) {
    if (!route) return [[p, q]];
    if (route.reverse) [p, q] = [q, p];
    const controls = route.points.map(point => controlPosition(p, q, point));
    const points = [p];
    if (route.mode === 'bezier') {
        for (const [i, control] of controls.entries()) {
            const start = points.at(-1), next = controls[i + 1];
            const end = next ? { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2 } : q;
            for (const t of [0.25, 0.5, 0.75, 1]) {
                const u = 1 - t;
                points.push({ x: u * u * start.x + 2 * t * u * control.x + t * t * end.x,
                    y: u * u * start.y + 2 * t * u * control.y + t * t * end.y });
            }
        }
    } else points.push(...controls, q);
    return points.slice(1).map((point, index) => [points[index], point]);
}

export function score(graph, positions, groupBounds = new Map(), violations, scope, physical, conflicts) {
    const affects = (a, b) => !scope || scope.has(a) || scope.has(b);
    const current = item => positions.get(item.id) || item;
    const occupied = boxIndex(), labels = boxIndex(), groups = boxIndex();
    let overlaps = 0, labelOverlaps = 0, deviceLabelOverlaps = 0, groupOverlaps = 0, boundary = 0;
    let displacement = 0, fixedOverlaps = 0;
    const visible = [...graph.nodes.values()].filter(item => item.visible !== false && !item.shape);
    const ancestry = new Map();
    for (const item of graph.postorder.slice().reverse()) {
        ancestry.set(item.id, new Set(item.parent == null ? [] : [...ancestry.get(item.parent), item.parent]));
    }
    for (const item of graph.groups.values()) {
        if (item.visible === false) continue;
        const group = { ...rectangle(groupBounds.get(item.id) || item), id: item.id };
        const parent = graph.groups.get(item.parent);
        if (parent && !contains(rectangle(groupBounds.get(parent.id) || parent), group)) {
            boundary++;
            violations?.add(JSON.stringify(['boundary', item.id, parent.id]));
        }
        for (const hit of groups.overlaps(group)) {
            if (ancestry.get(item.id).has(hit.id) || ancestry.get(hit.id).has(item.id)) continue;
            groupOverlaps++;
            violations?.add(JSON.stringify([item.id, hit.id].sort()));
        }
        groups.insert(group);
    }
    for (const item of visible) {
        const point = current(item);
        const rect = { ...bodyRectangle(item, point), fixed: item.fixed, id: item.id };
        for (const hit of occupied.overlaps(rect)) {
            if (!affects(item.id, hit.id)) continue;
            overlaps++;
            violations?.add(JSON.stringify(['device-overlap', ...[item.id, hit.id].sort()]));
            if (rect.fixed && hit.fixed) fixedOverlaps++;
        }
        occupied.insert(rect);
        if (item.label) {
            const label = { ...rectangle(item.label, { x: point.x + item.label.x, y: point.y + item.label.y }), id: item.id };
            const hits = labels.overlaps(label).filter(hit => affects(item.id, hit.id));
            labelOverlaps += hits.length;
            for (const hit of hits) violations?.add(JSON.stringify(['card-overlap', ...[item.id, hit.id].sort()]));
            labels.insert(label);
        }
        const parent = graph.groups.get(item.parent);
        if (parent && !contains(rectangle(groupBounds.get(parent.id) || parent), rect)) {
            boundary++;
            violations?.add(JSON.stringify(['boundary', item.id, parent.id]));
        }
        displacement += Math.hypot(point.x - item.x, point.y - item.y);
    }
    for (const item of visible) {
        const hits = labels.overlaps(bodyRectangle(item, current(item))).filter(label => label.id !== item.id && affects(item.id, label.id));
        deviceLabelOverlaps += hits.length;
        for (const hit of hits) violations?.add(JSON.stringify(['device-card-overlap', item.id, hit.id]));
    }
    const layoutBoxes = [...(scope ? graph.groups.values() : graph.children.get(null))].filter(item => (!scope || scope.has(item.id)) && item.visible !== false && (!item.shape || item.portal))
        .map(item => item.group ? rectangle(groupBounds.get(item.id) || item) : bodyRectangle(item, current(item)));
    const area = bounds([...layoutBoxes, ...visible.filter(item => !scope || scope.has(item.id)).map(item => bodyRectangle(item, current(item)))]);
    let length = 0, maxLength = 0, bends = 0, externalLength = 0, externalDiagonal = 0, externalCount = 0, gatewayDepth = 0, gatewayCount = 0;
    const edges = (physical?.edges || graph.pairs).filter(edge => graph.nodes.has(edge.source) && graph.nodes.has(edge.target)
        && graph.nodes.get(edge.source).visible !== false && graph.nodes.get(edge.target).visible !== false);
    const lines = edges.map(({ id, source, target, route, physical: multiplicity }) => {
        const a = graph.nodes.get(source), b = graph.nodes.get(target);
        const p = current(a), q = current(b);
        const path = physical?.routes?.[id];
        const segments = path?.length > 1
            ? path.slice(1).map((point, index) => [path[index], point]) : routeSegments(p, q, route);
        const distance = segments.reduce((sum, [a, b]) => sum + Math.hypot(a.x - b.x, a.y - b.y), 0);
        const affected = affects(source, target);
        if (affected) {
            length += distance;
            maxLength = Math.max(maxLength, distance);
            bends += Math.max(0, segments.length - 1);
        }
        const external = a.parent !== b.parent;
        if (external && affected) {
            externalLength += distance;
            externalCount++;
            externalDiagonal += Math.min(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
            for (const [from, to] of [[a, b], [b, a]]) {
                for (const id of ancestry.get(from.id)) {
                    if (ancestry.get(to.id).has(id)) continue;
                    const frame = groupBounds.get(id) || graph.groups.get(id);
                    if (frame.visible === false) continue;
                    const box = rectangle(frame);
                    const inside = segments.reduce((sum, [r, s]) => sum + rectangleFraction(r, s, box)
                        * Math.hypot(s.x - r.x, s.y - r.y), 0);
                    gatewayDepth += inside / Math.max(1, Math.hypot(frame.w, frame.h));
                    gatewayCount++;
                }
            }
        }
        return { source, target, key: id ?? JSON.stringify([source, target]), segments, external, distance, affected, multiplicity: physical ? 1 : multiplicity || 1 };
    });
    const visibleIds = new Set(visible.map(item => item.id));
    const visibleAdj = new Map(visible.map(item => [item.id,
        new Map([...graph.adjacency.get(item.id)].filter(([peer]) => visibleIds.has(peer)))]));
    const connected = components([...visibleIds], visibleAdj).filter(ids => ids.length > 1 && (!scope || ids.some(id => scope.has(id))));
    let connectedAspect = 1, componentArea = 0, connectedCount = 0;
    const componentFor = new Map();
    const componentGeometry = connected.map(ids => {
        const box = bounds(ids.map(id => bodyRectangle(graph.nodes.get(id), current(graph.nodes.get(id)))));
        const aspect = Math.max(box.w / box.h, box.h / box.w);
        connectedAspect = Math.max(connectedAspect, aspect);
        componentArea += box.w * box.h;
        connectedCount += ids.length;
        const record = { devices: ids.length, aspect, area: box.w * box.h, crossings: 0, edgeNode: 0, edgeLabel: 0,
            edgeForeignGroup: 0, length: 0, maxLength: 0, bends: 0, links: 0, lengths: [] };
        for (const id of ids) componentFor.set(id, record);
        return record;
    });
    const exact = lines.length <= 700;
    let crossings = 0, tested = 0, externalCrossings = 0, externalTested = 0, localCrossings = 0;
    let edgeNode = 0, edgeLabel = 0, edgeForeignGroup = 0, inspectedEdges = 0, lengthVariance = 0;
    const affectedCount = lines.filter(line => line.affected).length;
    let physicalLinks = 0, physicalLength = 0;
    const mean = length / Math.max(1, affectedCount);
    const inspectStride = Math.max(1, Math.ceil(lines.length / 900));
    for (let i = 0; i < lines.length; i++) {
        const a = lines[i];
        const component = componentFor.get(a.source);
        if (a.affected) {
            physicalLinks += a.multiplicity;
            physicalLength += a.distance * a.multiplicity;
            lengthVariance += (a.distance - mean) ** 2;
            if (component) {
                component.links++;
                component.length += a.distance;
                component.lengths.push(a.distance);
                component.maxLength = Math.max(component.maxLength, a.distance);
                component.bends += Math.max(0, a.segments.length - 1);
            }
        }
        if (a.affected && (scope || i % inspectStride === 0)) {
            const boxes = a.segments.flat();
            const box = { x1: Math.min(...boxes.map(p => p.x)) - 0.001, y1: Math.min(...boxes.map(p => p.y)) - 0.001,
                x2: Math.max(...boxes.map(p => p.x)) + 0.001, y2: Math.max(...boxes.map(p => p.y)) + 0.001 };
            const hit = object => a.segments.some(([p, q]) => throughRectangle(p, q, object));
            const foreign = item => item.id !== a.source && item.id !== a.target && hit(item);
            const nodeIntersections = occupied.overlaps(box).filter(foreign);
            const labelIntersections = labels.overlaps(box).filter(foreign);
            const nodeHits = nodeIntersections.length;
            const labelHits = labelIntersections.length;
            if (conflicts) {
                for (const item of nodeIntersections) conflicts.add(JSON.stringify(['node', a.key, item.id]));
                for (const item of labelIntersections) conflicts.add(JSON.stringify(['label', a.key, item.id]));
            }
            const groupHits = groups.overlaps(box).filter(group => !ancestry.get(a.source).has(group.id)
                && !ancestry.get(a.target).has(group.id) && hit(group)).length;
            edgeNode += nodeHits; edgeLabel += labelHits; edgeForeignGroup += groupHits;
            if (component) {
                component.edgeNode += nodeHits; component.edgeLabel += labelHits; component.edgeForeignGroup += groupHits;
            }
            inspectedEdges++;
        }
        const first = exact ? i + 1 : 0;
        const count = exact ? lines.length - first : 24;
        const sampled = exact ? null : new Set();
        for (let s = 0; s < count; s++) {
            const j = exact ? first + s : (Math.imul(i + 1, 2654435761) + Math.imul(s + 1, 1597334677) >>> 0) % lines.length;
            if (j <= i || sampled?.has(j)) continue;
            sampled?.add(j);
            const b = lines[j];
            if (!a.affected && !b.affected) continue;
            if (!physical && (a.source === b.source || a.source === b.target || a.target === b.source || a.target === b.target)) continue;
            tested++;
            if (a.external && b.external) externalTested++;
            const hit = a.segments.length === 1 && b.segments.length === 1
                ? crosses(a.segments[0][0], a.segments[0][1], b.segments[0][0], b.segments[0][1])
                : a.segments.some(([p, q]) => b.segments.some(([r, s]) => crosses(p, q, r, s)));
            if (hit) {
                crossings++;
                if (component && component === componentFor.get(b.source)) component.crossings++;
                if (a.external && b.external) externalCrossings++;
                if (!a.external && !b.external) localCrossings++;
            }
        }
    }
    const activeGroups = [...graph.groups.values()].filter(item => (!scope || scope.has(item.id)) && item.visible !== false && graph.children.get(item.id).length > 2);
    const groupAspect = activeGroups.reduce((sum, item) => {
        const { w, h } = groupBounds.get(item.id) || item;
        return sum + Math.max(0, Math.log(Math.max(w / h, h / w) / 2));
    }, 0) / Math.max(1, activeGroups.length);
    const occupiedArea = layoutBoxes.reduce((sum, box) => sum + (box.x2 - box.x1) * (box.y2 - box.y1), 0);
    const emptySpace = Math.max(0, 1 - occupiedArea / Math.max(1, area.w * area.h));
    const percentile = values => {
        const ordered = values.sort((a, b) => a - b);
        return ordered.length ? ordered[Math.ceil(ordered.length * 0.95) - 1] : 0;
    };
    for (const component of componentGeometry) {
        component.p95Length = percentile(component.lengths);
        delete component.lengths;
    }
    const p95Length = percentile(lines.filter(line => line.affected).map(line => line.distance));
    return { overlaps, fixedOverlaps, labelOverlaps, deviceLabelOverlaps, groupOverlaps, boundary,
        crossings, localCrossings, crossingRate: tested ? crossings / tested : 0, tested, exact,
        externalCrossings, externalTested, edgeNode, edgeLabel, edgeForeignGroup, inspectedEdges, externalDiagonal,
        externalAverage: externalLength / Math.max(1, externalCount), gatewayDepth: gatewayDepth / Math.max(1, gatewayCount), groupAspect,
        balance: spatialBalance(layoutBoxes, area),
        length, maxLength, p95Length, physicalLinks, physicalLength, bends, connectedAspect, connectedCount, componentArea, componentGeometry, emptySpace, externalLength, area: area.w * area.h, width: area.w, height: area.h, displacement,
        aspect: Math.max(area.w / area.h, area.h / area.w),
        spread: mean > 0 ? Math.sqrt(lengthVariance / affectedCount) / mean : 0 };
}
