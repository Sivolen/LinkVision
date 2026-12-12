import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guideSegments, indexAlignmentBoxes, solveAlignment, translateBox } from '../../static/js/src/map/alignment/geometry.js';

const box = (id, x1, y1, width = 20, height = width) => ({ id, x1, y1, x2: x1 + width, y2: y1 + height });
const settings = { guides: true, magnet: true, spacing: true, sensitivity: 'standard' };
const solve = (moving, targets, extra = {}) => solveAlignment({
    box: moving, targets, settings, zoom: 1, locks: {}, ...extra,
});

test('both axes can align independently, using center or either corresponding edge', () => {
    const targetX = box('x', 100, 350, 20, 40);
    const targetY = box('y', 350, 120, 35, 40);
    const fixtures = [
        [box('m', 87, 113, 40, 60), 3, -3, 0],
        [box('m', 97, 117, 40, 60), 3, 3, 1],
        [box('m', 77, 97, 40, 60), 3, 3, 2],
    ];
    for (const [moving, x, y, rank] of fixtures) {
        const result = solve(moving, [targetX, targetY]);
        assert.deepEqual([result.x.delta, result.y.delta], [x, y]);
        assert.equal(result.x.guide.rank, rank);
        assert.equal(result.y.guide.rank, rank);
    }
});

test('snap, preview and release thresholds are in CSS pixels and Alt releases the lock', () => {
    for (const zoom of [0.5, 1, 2]) {
        const target = box('target', 100, 180);
        const at = distance => box('m', 100 + distance / zoom, 90);
        const initial = solve(at(5), [target], { zoom });
        assert.ok(initial.x.lock);
        const locks = { x: initial.x.lock };
        assert.ok(solve(at(10), [target], { zoom, locks }).x.lock);
        assert.equal(solve(at(12), [target], { zoom, locks }).x.guide, undefined);
        const preview = solve(at(7), [target], { zoom });
        assert.ok(preview.x.guide);
        assert.equal(preview.x.delta, 0);
        const bypass = solve(at(5), [target], { zoom, locks, bypass: true });
        assert.ok(bypass.x.guide);
        assert.equal(bypass.x.delta, 0);
    }
});

test('a lock releases outside its search area and spacing requires a shared row', () => {
    const target = box('target', 0, 0);
    const close = solve(box('m', 3, 20), [target]);
    assert.ok(close.x.lock);
    const far = solve(box('m', 3, 2100), [], { locks: { x: close.x.lock } });
    assert.equal(far.x.delta, 0);
    const spacing = solve(box('m', 52, 0, 20, 100),
        [box('left', 0, 0, 20, 12), box('right', 100, 88, 20, 12)],
        { settings: { ...settings, guides: false } });
    assert.equal(spacing.x.guide, undefined);
});

test('equal spacing uses outside edges, fills gaps and extends rows in both directions', () => {
    for (const vertical of [false, true]) {
        const b = (id, start, size) => vertical ? box(id, 50, start, 20, size) : box(id, start, 50, size, 20);
        const axis = vertical ? 'y' : 'x';
        const opts = { settings: { ...settings, guides: false } };
        const fixtures = [
            [b('m', 41, 30), [b('a', 0, 20), b('b', 100, 40)], 4, 25],
            [b('m', 98, 30), [b('a', 0, 20), b('b', 45, 30)], 2, 25],
            [b('m', 38, 40), [b('a', 100, 30), b('b', 155, 20)], -3, 25],
        ];
        for (const [moving, targets, delta, gap] of fixtures) {
            const result = solve(moving, targets, opts)[axis];
            assert.equal(result.delta, delta);
            assert.equal(result.lock.gap, gap);
            const placed = translateBox(moving, { x: vertical ? 0 : delta, y: vertical ? delta : 0 });
            assert.deepEqual(guideSegments(result.guide, placed, axis, 1).map(s => s.end - s.start), [gap, gap]);
        }
    }
});

test('nearest alignment, spacing, grid and bounds resolve once per axis', () => {
    const moving = box('m', 42, 48, 30, 30);
    const targets = [box('b', 100, 48, 40, 30), box('a', 0, 48), box('align', 42, 230, 29, 30)];
    const opts = { grid: { point: { x: 67, y: 63 }, step: 25 } };
    const align = solve(moving, targets, opts);
    assert.equal(align.x.lock.type, 'align');
    assert.equal(align.x.delta, 0);
    const spacing = solve(moving, targets.slice(0, 2), opts);
    assert.equal(spacing.x.lock.type, 'space');
    assert.equal(spacing.x.delta, 3);
    assert.deepEqual([solve(moving, [], opts).x.delta, solve(moving, [], opts).y.delta], [8, 12]);
    assert.equal(solve(moving, targets.slice(0, 2), { ...opts, limits: { x: [-4, 1], y: [-5, 5] } }).x.delta, 0);
});

test('equal candidates resolve deterministically and the spatial index returns unique intersecting boxes', () => {
    const a = box('a', -10, -10, 30), b = box('b', -10, 30, 30), c = box('huge', -150, -150, 300);
    const offscreen = box('off', 800, 800);
    const query = indexAlignmentBoxes([a, b, c, offscreen], 10);
    assert.deepEqual([...query(box('area', -15, -20, 40, 85))].map(item => item.id).sort(), ['a', 'b', 'huge']);
    const at = box('m', -9, 20, 30, 10);
    assert.equal(solve(at, [a, b]).x.guide.id, 'a');
    assert.equal(solve(at, [b, a]).x.guide.id, 'a');
});
