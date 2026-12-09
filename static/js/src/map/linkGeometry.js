export function controlPosition(source, target, point) {
    const dx = target.x - source.x, dy = target.y - source.y;
    const length = Math.hypot(dx, dy) || 1;
    return { x: source.x + dx * point.weight - dy / length * point.distance,
        y: source.y + dy * point.weight + dx / length * point.distance };
}

export function relativeControl(source, target, position) {
    const dx = target.x - source.x, dy = target.y - source.y;
    const length = Math.hypot(dx, dy);
    if (length < 0.001) throw new Error('coincident-endpoints');
    const x = position.x - source.x, y = position.y - source.y;
    return { weight: Math.max(-5, Math.min(5, (x * dx + y * dy) / (length * length))),
        distance: Math.max(-100000, Math.min(100000, (y * dx - x * dy) / length)) };
}

// Cytoscape joins quadratic Bezier spans at midpoints of adjacent controls.
// Expose the middle of each visible span, rather than its off-curve control.
export function curveHandlePosition(source, target, controls, index) {
    const control = controls[index];
    const start = index === 0 ? source : midpoint(controls[index - 1], control);
    const end = index === controls.length - 1 ? target : midpoint(control, controls[index + 1]);
    return { x: start.x * 0.25 + control.x * 0.5 + end.x * 0.25,
        y: start.y * 0.25 + control.y * 0.5 + end.y * 0.25 };
}

export function controlForHandle(source, target, controls, index, position) {
    const current = curveHandlePosition(source, target, controls, index);
    const influence = 0.5 + (index > 0 ? 0.125 : 0) + (index < controls.length - 1 ? 0.125 : 0);
    return { x: controls[index].x + (position.x - current.x) / influence,
        y: controls[index].y + (position.y - current.y) / influence };
}

function midpoint(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

/** Read the direction of the rendered path at Cytoscape's label midpoint. */
export function linkLabelAngle(edge) {
    const source = edge.sourceEndpoint();
    const target = edge.targetEndpoint();
    if (!source || !target) return 0;
    let start = source, end = target;
    const bends = edge.segmentPoints();
    const controls = bends?.length ? null : edge.controlPoints();
    if (bends?.length) {
        const index = Math.floor(bends.length / 2);
        if (bends.length % 2 === 0) {
            [start, end] = [bends[index - 1], bends[index]];
        } else {
            // A corner has two directions. Follow the longer incident segment.
            const corner = bends[index];
            const before = bends[index - 1] ?? source;
            const after = bends[index + 1] ?? target;
            const incoming = Math.hypot(corner.x - before.x, corner.y - before.y);
            const outgoing = Math.hypot(after.x - corner.x, after.y - corner.y);
            [start, end] = incoming >= outgoing ? [before, corner] : [corner, after];
        }
    } else if (controls?.length) {
        const index = Math.floor(controls.length / 2);
        if (controls.length % 2 === 0) {
            // At the join, the tangent follows the two adjacent controls.
            [start, end] = [controls[index - 1], controls[index]];
        } else {
            const control = controls[index];
            // At t = 0.5 of a quadratic span, its tangent equals end − start.
            start = index === 0 ? source : midpoint(controls[index - 1], control);
            end = index === controls.length - 1 ? target : midpoint(control, controls[index + 1]);
        }
    }
    const dx = end.x - start.x, dy = end.y - start.y;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
    // Keep the text upright for reversed edges and orient vertical text consistently.
    return dx < 0 || (dx === 0 && dy < 0) ? Math.atan2(-dy, -dx) : Math.atan2(dy, dx);
}

export function visibleHandlePosition(preferred, bounds, occupied) {
    const clamp = p => ({ x: Math.max(bounds.left, Math.min(bounds.right, p.x)),
        y: Math.max(bounds.top, Math.min(bounds.bottom, p.y)) });
    const clearance = p => Math.min(...occupied.map(other => Math.hypot(p.x - other.x, p.y - other.y)));
    const origin = clamp(preferred);
    let best = origin, bestClearance = clearance(origin);
    if (bestClearance >= 36) return best;
    for (const radius of [48, 80, 120]) {
        for (let direction = 0; direction < 8; direction++) {
            const angle = direction * Math.PI / 4;
            const candidate = clamp({ x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius });
            const space = clearance(candidate);
            if (space >= 36) return candidate;
            if (space > bestClearance) { best = candidate; bestClearance = space; }
        }
    }
    return best;
}
