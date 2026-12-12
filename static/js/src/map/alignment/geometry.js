const AXES = [
    { key: 'x', min: 'x1', max: 'x2', crossMin: 'y1', crossMax: 'y2' },
    { key: 'y', min: 'y1', max: 'y2', crossMin: 'x1', crossMax: 'x2' },
];
const SENSITIVITY = {
    low: { show: 6, snap: 4, release: 8 },
    standard: { show: 8, snap: 6, release: 11 },
    high: { show: 11, snap: 8, release: 14 },
};

export const alignmentRadius = zoom => Math.min(256 / zoom, 640);

export function translateBox(box, { x, y }) {
    return { x1: box.x1 + x, y1: box.y1 + y, x2: box.x2 + x, y2: box.y2 + y };
}

// Keep large regions out of the cell lists so compound groups do not fill the grid.
export function indexAlignmentBoxes(boxes, step) {
    const cells = new Map(), large = [];
    const range = ({ x1, y1, x2, y2 }) => [x1, y1, x2, y2].map(value => Math.floor(value / step));
    const intersects = (a, b) => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
    for (const box of boxes) {
        const [left, top, right, bottom] = range(box);
        if ((right - left + 1) * (bottom - top + 1) > 16) {
            large.push(box);
            continue;
        }
        for (let x = left; x <= right; x++) {
            for (let y = top; y <= bottom; y++) {
                const key = `${x}:${y}`;
                if (!cells.has(key)) cells.set(key, []);
                cells.get(key).push(box);
            }
        }
    }
    return area => {
        const [left, top, right, bottom] = range(area);
        if ((right - left + 1) * (bottom - top + 1) > Math.max(36, cells.size)) {
            return boxes.filter(box => intersects(box, area));
        }
        const found = new Set(large.filter(box => intersects(box, area)));
        for (let x = left; x <= right; x++) {
            for (let y = top; y <= bottom; y++) {
                for (const box of cells.get(`${x}:${y}`) || []) {
                    if (intersects(box, area)) found.add(box);
                }
            }
        }
        return found;
    };
}

function isBetter(candidate, best) {
    if (!best) return true;
    return Math.abs(candidate.delta) < Math.abs(best.delta)
        || Math.abs(candidate.delta) === Math.abs(best.delta) && (
            candidate.distance < best.distance
            || candidate.distance === best.distance && (
                candidate.rank < best.rank
                || candidate.rank === best.rank && candidate.id < best.id
            )
        );
}

function anchor(box, { min, max }, rank) {
    if (rank === 0) return (box[min] + box[max]) / 2;
    return box[rank === 1 ? min : max];
}

function bestAlignment(box, targets, axis, tolerance, canMove) {
    let best;
    const { crossMin, crossMax } = axis;
    for (const target of targets) {
        const distance = Math.max(0, target[crossMin] - box[crossMax], box[crossMin] - target[crossMax]);
        for (let rank = 0; rank < 3; rank++) {
            const value = anchor(target, axis, rank);
            const delta = value - anchor(box, axis, rank);
            if (Math.abs(delta) > tolerance || !canMove(delta)) continue;
            const candidate = { type: 'align', value, delta, rank, distance, id: target.id, target };
            if (isBetter(candidate, best)) best = candidate;
        }
    }
    return best;
}

function bestSpacing(box, targets, axis, tolerance, canMove) {
    const { min, max, crossMin, crossMax } = axis;
    let left, right, outerLeft, outerRight;
    const sharesRow = (a, b) => Math.min(box[crossMax], a[crossMax], b[crossMax])
        > Math.max(box[crossMin], a[crossMin], b[crossMin]);
    const inRow = target => Math.min(box[crossMax], target[crossMax]) >= Math.max(box[crossMin], target[crossMin]);
    const before = (target, best) => !best || target[max] > best[max] || target[max] === best[max] && target.id < best.id;
    const after = (target, best) => !best || target[min] < best[min] || target[min] === best[min] && target.id < best.id;
    for (const target of targets) {
        if (!inRow(target)) continue;
        if (target[max] <= box[min] + tolerance && before(target, left)) left = target;
        if (target[min] >= box[max] - tolerance && after(target, right)) right = target;
    }
    for (const target of targets) {
        if (!inRow(target)) continue;
        if (left && sharesRow(left, target) && target !== left && target[max] <= left[min] && before(target, outerLeft)) outerLeft = target;
        if (right && sharesRow(right, target) && target !== right && target[min] >= right[max] && after(target, outerRight)) outerRight = target;
    }
    let best;
    const consider = (first, last, rank, value, gap) => {
        const delta = value - box[min];
        if (gap < 0 || Math.abs(delta) > tolerance || !canMove(delta)) return;
        const candidate = { type: 'space', first, last, value, delta, rank, gap,
            distance: Math.abs(first[max] - box[min]) + Math.abs(last[min] - box[max]),
            id: `${first.id}:${last.id}` };
        if (isBetter(candidate, best)) best = candidate;
    };
    if (left && right && left !== right && sharesRow(left, right)) {
        const gap = (right[min] - left[max] - (box[max] - box[min])) / 2;
        consider(left, right, 0, left[max] + gap, gap);
    }
    if (outerLeft) {
        const gap = left[min] - outerLeft[max];
        consider(outerLeft, left, 1, left[max] + gap, gap);
    }
    if (outerRight) {
        const gap = outerRight[min] - right[max];
        consider(right, outerRight, 2, right[min] - gap - (box[max] - box[min]), gap);
    }
    return best;
}

export function solveAlignment({ box, targets, zoom, settings, locks, bypass, grid, limits }) {
    const { show, snap, release } = SENSITIVITY[settings.sensitivity];
    const magnet = settings.magnet && !bypass;
    const next = {};
    const inRange = (target, axis) => {
        const { min, max, crossMin, crossMax } = axis;
        const radius = alignmentRadius(zoom);
        return target[max] >= box[min] - radius && target[min] <= box[max] + radius
            && target[crossMax] >= box[crossMin] - radius && target[crossMin] <= box[crossMax] + radius;
    };
    for (const axis of AXES) {
        const { key, min } = axis;
        const canMove = delta => !limits || delta >= limits[key][0] - 1e-8 && delta <= limits[key][1] + 1e-8;
        const lock = magnet && locks[key];
        if (lock && (lock.type === 'align' ? settings.guides && inRange(lock.target, axis)
            : settings.spacing && inRange(lock.first, axis) && inRange(lock.last, axis))) {
            const current = lock.type === 'align' ? anchor(box, axis, lock.rank) : box[min];
            const delta = lock.value - current;
            if (Math.abs(delta) <= release / zoom && canMove(delta)) {
                next[key] = { guide: lock, lock, delta };
                continue;
            }
        }
        const align = settings.guides ? bestAlignment(box, targets, axis, show / zoom, canMove) : undefined;
        const space = settings.spacing ? bestSpacing(box, targets, axis, show / zoom, canMove) : undefined;
        const isMagnetic = candidate => magnet && candidate && Math.abs(candidate.delta) <= snap / zoom;
        const chosen = isMagnetic(align) ? align : isMagnetic(space) ? space : undefined;
        const fallback = grid ? Math.round(grid.point[key] / grid.step) * grid.step - grid.point[key] : 0;
        next[key] = {
            guide: chosen || align || space,
            lock: chosen,
            delta: chosen ? chosen.delta : canMove(fallback) ? fallback : 0,
        };
    }
    return next;
}

export function guideSegments(guide, box, key, zoom) {
    if (!guide) return [];
    const axis = key === 'x' ? AXES[0] : AXES[1];
    const { min, max, crossMin, crossMax } = axis;
    if (guide.type === 'align') {
        return [{
            axis: key === 'x' ? 'y' : 'x',
            start: Math.min(box[crossMin], guide.target[crossMin]),
            end: Math.max(box[crossMax], guide.target[crossMax]),
            at: guide.value,
        }];
    }
    const { first, last, rank, gap } = guide;
    const objects = rank === 0 ? [first, box, last] : rank === 1 ? [first, last, box] : [box, first, last];
    const at = Math.min(...objects.map(item => item[crossMin])) - 10 / zoom;
    return objects.slice(0, 2).map((item, index) => ({
        axis: key, start: item[max], end: objects[index + 1][min], at, gap,
    })).filter(segment => segment.end > segment.start);
}
