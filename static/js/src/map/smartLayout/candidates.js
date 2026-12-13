import { calculateLayout } from './calculate.js';

function qualityDelta(result, mode) {
    const { before, after, fixed, moved } = result.metrics;
    const relative = (key, floor = 1) => {
        const a = before[key], b = after[key];
        return (a - b) / Math.max(floor, a, b);
    };
    const movement = Math.min(1, after.displacement / Math.max(1, (moved + fixed) * Math.sqrt(before.area)));
    const local = 0.32 * relative('overlaps', 4) + 0.14 * relative('labelOverlaps', 4)
        + 0.14 * relative('deviceLabelOverlaps', 4) + 0.30 * relative('crossings', 12) + 0.10 * relative('spread', 1);
    const global = 0.25 * relative('externalCrossings', 8) + 0.15 * relative('externalLength')
        + 0.16 * relative('edgeForeignGroup', 8) + 0.06 * relative('edgeNode', 10) + 0.03 * relative('edgeLabel', 8)
        + 0.10 * relative('externalDiagonal') + 0.10 * relative('balance', 0.4)
        + 0.06 * relative('aspect', 2) + 0.09 * relative('area');
    const globalWeight = mode === 'preserve' ? 0.3 : 0.7;
    return (1 - globalWeight) * local + globalWeight * global
        - (mode === 'preserve' ? 0.35 : mode === 'hybrid' ? 0.10 : 0.025) * movement;
}

export async function generateCandidates(request, alternatives, engines) {
    const started = performance.now();
    const plans = [[request.mode, 'balanced', request.mode]];
    if (alternatives && ['hybrid', 'full'].includes(request.mode) && !['grid', 'circle'].includes(request.settings?.profile)) {
        plans.push([request.mode, 'crossings', 'crossings'], [request.mode, 'structure', 'structure'], [request.mode, 'compact', 'compact']);
    }
    const candidates = [], seen = new Set();
    let preferred = 0;
    for (const [mode, intent, variant] of plans) {
        const settings = { ...request.settings, intent };
        if (intent === 'compact') {
            settings.gap = (settings.gap || 28) * 0.75;
            settings.levelGap = (settings.levelGap || 75) * 0.8;
            settings.groupGap = (settings.groupGap || 95) * 0.8;
        }
        const result = await calculateLayout({ ...request, mode, settings }, engines);
        if (!candidates.length) {
            const { before, fixed, moved, groups } = result.metrics;
            candidates.push({ variant: 'original', gain: 0, positions: {}, groupBounds: {}, applicable: true,
                metrics: { before, after: before, moved: 0, fixed: moved + fixed, groups },
                strategies: [], detectedTopology: [], warnings: [], diagnostics: { totalMs: 0 } });
        }
        if (!result.applicable && candidates.length > 1) continue;
        const step = Math.max(10, Math.sqrt(result.metrics.before.area) / 125);
        const fingerprint = JSON.stringify(Object.entries(result.positions).sort().map(([id, { x, y }]) =>
            [id, Math.round(x / step), Math.round(y / step)]));
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        const gain = qualityDelta(result, request.mode);
        candidates.push({ ...result, variant, gain });
        if (result.applicable && result.metrics.moved && gain > candidates[preferred].gain + 0.002) {
            preferred = candidates.length - 1;
        }
        if (performance.now() - started > 16000) break;
    }
    return { candidates, preferred, elapsedMs: performance.now() - started };
}
