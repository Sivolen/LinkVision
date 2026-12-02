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
