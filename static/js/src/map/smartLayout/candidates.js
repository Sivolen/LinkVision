import { calculateLayout } from './calculate.js';

function qualityDelta(result, mode) {
    const { fixed, moved, scoped } = result.metrics;
    const { before, after } = result.metrics.geometry || scoped || result.metrics;
    const relative = (key, floor = 1) => {
        const a = before[key], b = after[key];
        return (a - b) / Math.max(floor, a, b);
    };
    const movement = Math.min(1, after.displacement / Math.max(1, (scoped ? scoped.ids.length : moved + fixed) * Math.sqrt(before.area)));
    const local = 0.32 * relative('overlaps', 4) + 0.14 * relative('labelOverlaps', 4)
        + 0.14 * relative('deviceLabelOverlaps', 4) + 0.25 * relative('localCrossings', 12)
        + 0.05 * relative('crossings', 12) + 0.06 * relative('spread', 1) + 0.04 * relative('length');
    const global = 0.20 * relative('externalCrossings', 8) + 0.14 * relative('externalLength')
        + 0.16 * relative('edgeForeignGroup', 8) + 0.06 * relative('edgeNode', 10) + 0.03 * relative('edgeLabel', 8)
        + 0.06 * relative('externalDiagonal') + 0.09 * relative('balance', 0.4)
        + 0.05 * relative('aspect', 2) + 0.06 * relative('area')
        + 0.10 * relative('gatewayDepth', 0.2) + 0.05 * relative('groupAspect', 0.2);
    const engineering = result.metrics.engineering;
    const structuralGain = engineering?.after.measuredDevices ? ['alignment', 'symmetry', 'intervalIrregularity']
        .reduce((sum, key) => sum + (engineering.before[key] - engineering.after[key])
            / Math.max(1, engineering.before[key], engineering.after[key]), 0) / 3 : 0;
    const globalWeight = mode === 'preserve' ? 0.3 : 0.7;
    const excessCorridors = Math.max(0, after.edgeForeignGroup - before.edgeForeignGroup) / Math.max(8, after.edgeForeignGroup);
    return (1 - globalWeight) * local + globalWeight * global + 0.16 * structuralGain - 0.10 * excessCorridors
        - (mode === 'preserve' ? 0.35 : mode === 'hybrid' ? 0.10 : 0) * movement;
}

// A prepared graph has no meaningful source geometry. Compare actual
// applicable layouts against the first calculated plan instead of measuring
// improvement over coincident temporary coordinates.
function preparedQualityDelta(reference, result) {
    const base = reference.metrics.geometry?.after || reference.metrics.after;
    const next = result.metrics.geometry?.after || result.metrics.after;
    const relative = (key, floor = 1) => (base[key] - next[key]) / Math.max(floor, base[key], next[key]);
    return 0.16 * relative('overlaps', 4) + 0.10 * relative('labelOverlaps', 4)
        + 0.08 * relative('deviceLabelOverlaps', 4) + 0.20 * relative('crossings', 12)
        + 0.15 * relative('edgeNode', 8) + 0.08 * relative('edgeLabel', 8)
        + 0.08 * relative('edgeForeignGroup', 4) + 0.07 * relative('length')
        + 0.05 * relative('area') + 0.03 * relative('aspect', 2);
}

function composition(request, result) {
    // Equal group centres do not imply equal internal layouts. Include all
    // device centres in the comparison so that a better regional layout
    // cannot be discarded as a duplicate of a worse one.
    const sample = [...(request.topology.groups || []), ...request.topology.nodes]
        .filter(item => item.visible !== false && !item.shape);
    const scope = result.metrics.scoped && new Set(result.metrics.scoped.ids);
    const relevant = scope
        ? [...(request.topology.groups || []), ...request.topology.nodes].filter(item => scope.has(item.id) && item.visible !== false)
        : sample;
    const points = relevant.slice().sort((a, b) => String(a.id).localeCompare(String(b.id), 'en'))
        .map(item => result.groupBounds[item.id] || result.positions[item.id] || item);
    // The rest of the map is a fixed reference for partial layouts.
    if (scope) return points;
    const center = points.reduce((sum, point) => ({ x: sum.x + point.x / points.length, y: sum.y + point.y / points.length }), { x: 0, y: 0 });
    return points.map(point => ({ x: point.x - center.x, y: point.y - center.y }));
}

function equivalent(a, b, scoped) {
    if (a.length !== b.length) return false;
    if (scoped) return a.every((point, index) => Math.hypot(point.x - b[index].x, point.y - b[index].y) <= 1);
    const scale = Math.max(50, Math.sqrt(a.reduce((sum, point) => sum + point.x ** 2 + point.y ** 2, 0) / Math.max(1, a.length)));
    for (const swap of [false, true]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const error = b.reduce((sum, point, index) => sum + (a[index].x - (swap ? point.y : point.x) * sx) ** 2
            + (a[index].y - (swap ? point.x : point.y) * sy) ** 2, 0);
        if (error <= a.length * (scale * 0.028) ** 2) return true;
    }
    return !a.length;
}

export async function generateCandidates(request, alternatives, engines, onProgress = () => {}) {
    const started = performance.now();
    const hasOriginal = [...(request.topology.groups || []), ...request.topology.nodes].every(item =>
        item.visible === false || Number.isFinite(item.x) && Number.isFinite(item.y));
    const intelligent = ['hybrid', 'full'].includes(request.mode) && !['grid', 'circle'].includes(request.settings?.profile);
    const preserving = intelligent && request.mode === 'hybrid';
    const plans = [[preserving ? 'structure' : intelligent && request.topology.groups?.length > 1
        ? 'multi-center' : 'backbone-first', request.mode]];
    if (preserving || (alternatives && plans[0][0] === 'multi-center')) plans.push(['backbone-first', 'backbone']);
    if (intelligent && alternatives) {
        if (request.topology.groups?.length > 1) plans.push(['multi-center', 'crossings', undefined, false]);
        plans.push(['compound-layered', 'layered']);
        const { nodes, edges = [], groups = [] } = request.topology;
        if (groups.length > 1) plans.push(['multi-center', 'multiCenter', plans[0][0] === 'multi-center'
            ? request.settings?.orientation === 'horizontal' ? 'vertical' : 'horizontal' : undefined]);
        else if (edges.length > 1.5 * nodes.length) plans.push(['compound-force', 'force']);
    }
    const candidates = [], seen = [];
    let preferred = -1;
    let protectTopology = false, preparedReference;
    for (const [index, [strategy, variant, orientation, engineering]] of plans.entries()) {
        if (protectTopology && ['compound-force', 'compound-layered'].includes(strategy)) continue;
        if (candidates.length && performance.now() - started > 9000) break;
        const settings = { ...request.settings, ...(orientation && { orientation }), strategy, ...(engineering === false && { engineering }),
            intent: strategy === 'compound-layered' ? 'crossings' : 'balanced' };
        const result = await calculateLayout({ ...request, settings,
            onProgress: fraction => onProgress((index + fraction) / plans.length) }, engines);
        if (variant === 'full' && !request.scope?.ids && !request.topology.groups?.length) {
            const skeleton = result.strategies.find(run => run.scope === null && run.backbone
                && run.members?.length === request.topology.nodes.length - request.topology.nodes.filter(node => node.shape).length);
            protectTopology = Boolean(skeleton && ['ring', 'leaf-spine'].includes(skeleton.actual))
                || result.strategies.some(run => run.engineering && ['ring', 'leaf-spine', 'chain', 'hub', 'hierarchy'].includes(run.profile)
                    && run.nodes === request.topology.nodes.filter(node => !node.shape).length);
        }
        if (hasOriginal && !candidates.length) {
            const { before, fixed, moved, groups, scoped, geometry, engineering } = result.metrics;
            candidates.push({ variant: 'original', gain: 0, positions: {}, groupBounds: {}, applicable: true,
                metrics: { before, after: before, ...(scoped && { scoped: { ...scoped, after: scoped.before } }),
                    ...(geometry && { geometry: { before: geometry.before, after: geometry.before } }),
                    ...(engineering && { engineering: { before: engineering.before, after: engineering.before } }), moved: 0, fixed: moved + fixed, groups, pinned: result.metrics.pinned },
                strategies: [], detectedTopology: [], warnings: [], diagnostics: { totalMs: 0 } });
            preferred = 0;
        }
        if (!result.applicable && candidates.length > 1) continue;
        const fingerprint = result.applicable && composition(request, result);
        if (result.applicable && seen.some(previous => equivalent(previous, fingerprint, result.metrics.scoped))) continue;
        if (result.applicable) seen.push(fingerprint);
        if (!hasOriginal && result.applicable && !preparedReference) preparedReference = result;
        const gain = !hasOriginal && preparedReference && result.applicable
            ? preparedQualityDelta(preparedReference, result) : qualityDelta(result, request.mode);
        candidates.push({ ...result, variant, gain });
        const { before, after } = result.metrics.geometry || result.metrics.scoped || result.metrics;
        const degradesRoutes = after.edgeNode > before.edgeNode + Math.max(8, before.edgeNode * 0.35)
            || after.edgeLabel > before.edgeLabel + Math.max(8, before.edgeLabel * 0.35)
            || after.edgeForeignGroup > before.edgeForeignGroup + Math.max(3, before.edgeForeignGroup * 0.35)
            || after.crossingRate > before.crossingRate * 1.18
                && after.crossings > before.crossings + Math.max(12, before.crossings * 0.18);
        if (result.applicable && result.metrics.moved && (request.mode === 'incremental' || preferred < 0
            || (!hasOriginal || !degradesRoutes) && gain > candidates[preferred].gain + 0.002)) {
            preferred = candidates.length - 1;
        }
    }
    return { candidates, preferred: Math.max(0, preferred), elapsedMs: performance.now() - started };
}
