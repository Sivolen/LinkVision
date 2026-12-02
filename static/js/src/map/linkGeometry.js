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
