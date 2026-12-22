import { calculateLayout } from './calculate.js';
import { canonicalRequest, layoutDiagnostic, layoutSettings } from './input.js';
import { normalize, components } from './topology.js';
import { score } from './packing.js';
import { redundantTier } from './engineering.js';
import { comparisonSegments, compactSegments, segmentGeometry } from './segments.js';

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
    const relative = (key, floor = 1) => {
        const a = Number(base[key]) || 0, b = Number(next[key]) || 0;
        return (a - b) / Math.max(floor, a, b);
    };
    const largest = metrics => [...(metrics.componentGeometry || [])].sort((a, b) => b.devices - a.devices)[0];
    const mainBefore = largest(base), mainAfter = largest(next);
    const mainDelta = mainBefore && mainAfter
        ? ['crossings', 'edgeNode', 'length', 'aspect'].reduce((sum, key) =>
            sum + (mainBefore[key] - mainAfter[key]) / Math.max(1, mainBefore[key], mainAfter[key]), 0) / 4 : 0;
    const structuralBefore = reference.metrics.engineering?.after, structuralAfter = result.metrics.engineering?.after;
    const structureDelta = structuralBefore?.measuredDevices && structuralBefore.measuredDevices === structuralAfter?.measuredDevices
        ? ['alignment', 'symmetry', 'intervalIrregularity'].reduce((sum, key) =>
            sum + (structuralBefore[key] - structuralAfter[key]) / Math.max(1, structuralBefore[key], structuralAfter[key]), 0) / 3 : 0;
    return 0.14 * relative('overlaps', 4) + 0.10 * relative('labelOverlaps', 4)
        + 0.08 * relative('deviceLabelOverlaps', 4) + 0.20 * relative('crossings', 12)
        + 0.15 * relative('edgeNode', 8) + 0.08 * relative('edgeLabel', 8)
        + 0.08 * relative('edgeForeignGroup', 4) + 0.07 * relative('length')
        + 0.04 * relative('area') + 0.12 * relative('aspect', 1.5)
        + 0.07 * relative('connectedAspect', 1.5) + 0.04 * relative('maxLength')
        + 0.04 * relative('emptySpace', 1) + 0.03 * relative('bends', 4) + 0.18 * mainDelta + 0.08 * structureDelta;
}

// Absolute dimensionless quality for a complete ungrouped map. Compute the
// connected part independently; a large isolate grid cannot dilute bad links.
// All candidates, including the original, use the same structural evidence.
function engineeringQuality(result, graph, tiers, topology, segments, gap) {
    const metrics = result.metrics.geometry?.after || result.metrics.after;
    const visible = [...graph.nodes.values()].filter(item => item.visible !== false && !item.shape);
    const size = item => Math.hypot(Math.max(item.w, item.label?.w || 0), item.h + (item.label?.h || 0));
    const scale = Math.max(1, visible.reduce((sum, item) => sum + size(item), 0) / Math.max(1, visible.length));
    const bounded = value => Math.max(0, value) / (1 + Math.max(0, value));
    const costs = (m, proportion = false) => {
        const links = Math.max(1, m.links || graph.pairs.length);
        const devices = Math.max(1, m.devices || visible.length);
        return {
            obstacles: bounded((m.crossings + 4 * m.edgeNode + 3 * m.edgeForeignGroup) / links),
            labels: bounded((m.edgeLabel * 2 + (m.labelOverlaps || 0) * 4 + (m.deviceLabelOverlaps || 0) * 4) / links),
            length: Math.log1p((0.55 * m.length / links + 0.35 * m.p95Length + 0.1 * m.maxLength) / (3 * scale)),
            compactness: bounded(m.area / (3 * devices * scale * scale)),
            proportions: Math.max(0, Math.log(m.aspect / (proportion ? 1.5 : 1.8))),
        };
    };
    const components = metrics.componentGeometry.map(component => ({ devices: component.devices, ...costs(component) }));
    const largest = components.slice().sort((a, b) => b.devices - a.devices)[0];
    const linkQuality = key => {
        if (!largest) return 0;
        const total = components.reduce((sum, part) => sum + part.devices, 0);
        const mean = components.reduce((sum, part) => sum + part.devices * part[key], 0) / total;
        return 0.65 * largest[key] + 0.35 * mean;
    };
    const current = id => result.positions[id] || graph.nodes.get(id);
    const structure = tiers.map(({ roots, shared }) => {
        const [a, b] = roots.map(current);
        const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        const center = shared.reduce((sum, id) => ({ x: sum.x + current(id).x / shared.length,
            y: sum.y + current(id).y / shared.length }), { x: 0, y: 0 });
        return bounded(Math.min(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) / scale
            + Math.hypot(center.x - (a.x + b.x) / 2, center.y - (a.y + b.y) / 2) / distance);
    });
    const global = costs(metrics, true);
    const positions = Object.fromEntries(visible.map(item => [item.id, result.positions[item.id] || item]));
    const regions = segmentGeometry(graph, topology, segments, positions, result.routes, gap);
    const actual = result.diagnostics.segments?.length && result.diagnostics.segments.length <= 180
        ? segmentGeometry(graph, topology, result.diagnostics.segments, positions, result.routes, gap) : null;
    const segmentPenalty = bounded((3 * regions.overlaps + regions.clearanceViolations) / Math.max(1, regions.segmentCount))
        + bounded(regions.foreignSegmentCrossings / Math.max(1, graph.pairs.length));
    const symmetry = structure.reduce((sum, value) => sum + value, 0) / Math.max(1, structure.length);
    const breakdown = {
        obstacles: 0.30 * linkQuality('obstacles'),
        structure: 0.25 * segmentPenalty / 2,
        labels: 0.16 * linkQuality('labels') + 0.04 * global.labels,
        alignment: 0.07 * symmetry + 0.03 * regions.backboneDiagonal / Math.max(1, regions.backboneLength),
        length: 0.10 * linkQuality('length'),
        compactness: 0.02 * linkQuality('compactness') + 0.02 * global.compactness + 0.01 * global.proportions,
    };
    return { cost: Object.values(breakdown).reduce((sum, value) => sum + value, 0), breakdown, components, segments: regions,
        ...(actual && { packingSegments: actual }) };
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
    const error = b.reduce((sum, point, index) => sum + (a[index].x - point.x) ** 2 + (a[index].y - point.y) ** 2, 0);
    return error <= a.length * (scale * 0.028) ** 2;
}

// Critical geometry has explicit gates before the scalar tie-break. In
// particular, a small area cannot compensate for sending a link through a
// device when another valid plan avoids every device.
export function rankFullCandidates(candidates) {
    const eligible = candidates.map((candidate, index) => ({ candidate, index,
        geometry: candidate.metrics.geometry?.after || candidate.metrics.after }))
        .filter(({ candidate }) => candidate.applicable && candidate.variant !== 'original');
    const keys = ['edgeNode', 'edgeLabel', 'edgeForeignGroup', 'crossings', 'length', 'area'];
    const frontier = eligible.filter(a => !eligible.some(b => a !== b
        && keys.every(key => b.geometry[key] <= a.geometry[key])
        && keys.some(key => b.geometry[key] < a.geometry[key])));
    let remaining = frontier;
    const gates = [];
    for (const key of keys.slice(0, 4)) {
        if (!remaining.length) break;
        const minimum = Math.min(...remaining.map(item => item.geometry[key]));
        const tolerance = minimum === 0 ? 0 : Math.max(key === 'crossings' ? 2 : 1,
            minimum * (key === 'crossings' ? .10 : .35));
        remaining = remaining.filter(item => item.geometry[key] <= minimum + tolerance);
        gates.push({ metric: key, minimum, tolerance, candidates: remaining.map(item => item.index) });
    }
    remaining.sort((a, b) => a.candidate.quality && b.candidate.quality
        ? a.candidate.quality.cost - b.candidate.quality.cost : b.candidate.gain - a.candidate.gain);
    return { preferred: remaining[0]?.index ?? -1, frontier: frontier.map(item => item.index), gates };
}

export async function generateCandidates(request, alternatives, engines, onProgress = () => {}) {
    // Keep caller IDs at the adapters. The solver uses deterministic semantic
    // ordering so changing temporary IDs cannot change the layout.
    const { request: canonical, restore } = canonicalRequest({ ...request, settings: layoutSettings(request.settings) });
    const result = await generateCanonicalCandidates(canonical, alternatives, engines, onProgress);
    return { ...restore(result), ...(request.diagnostic && { report: layoutDiagnostic({ ...canonical, alternatives }, result) }) };
}

async function generateCanonicalCandidates(request, alternatives, engines, onProgress) {
    const started = performance.now();
    const hasOriginal = [...(request.topology.groups || []), ...request.topology.nodes].every(item =>
        item.visible === false || Number.isFinite(item.x) && Number.isFinite(item.y));
    const full = ['full', 'backbone'].includes(request.mode);
    const topology = request.topology;
    const unrestricted = full && !request.scope?.ids && !request.constraints?.bounds && !request.constraints?.pinned?.length
        && !topology.groups?.length && topology.nodes.every(node => !node.fixed && !node.shape && node.visible !== false);
    const original = unrestricted && hasOriginal ? normalize(topology, { prepared: true }) : null;
    const originalMetrics = original && score(original, new Map());
    const solverTopology = unrestricted ? { ...topology, nodes: topology.nodes.map(({ x, y, ...node }) => node),
        edges: topology.edges.map(({ curve, ...edge }) => edge.manual?.origin === 'layout'
            ? { ...edge, manual: null } : edge) } : topology;
    const intelligent = ['hybrid', 'full'].includes(request.mode) && !['grid', 'circle'].includes(request.settings?.profile);
    const preserving = intelligent && request.mode === 'hybrid';
    const adj = normalize(solverTopology, { prepared: full || request.mode === 'incremental' });
    const parts = components([...adj.nodes.values()].filter(item => !item.shape && item.visible !== false).map(item => item.id), adj.adjacency);
    const segments = unrestricted ? comparisonSegments(adj, parts) : [];
    const tiers = unrestricted && request.settings?.profile === 'auto' ? parts.filter(part => part.length >= 8 && part.length <= 120)
        .flatMap(part => {
            const tier = redundantTier(part.map(id => adj.nodes.get(id)), adj.adjacency);
            return tier ? [{ ...tier, devices: part.length }] : [];
        }) : [];
    const compactEligible = tiers.length > 0 && tiers.reduce((sum, tier) => sum + tier.devices, 0) <= 180;
    const plans = [[preserving ? 'structure' : intelligent && request.topology.groups?.length > 1
        ? 'multi-center' : 'backbone-first', request.mode]];
    if (preserving || (alternatives && plans[0][0] === 'multi-center')) plans.push(['backbone-first', 'backbone']);
    if (intelligent && (alternatives || full)) {
        if (compactEligible) {
            plans.push(['backbone-first', 'segmented']);
            plans.push(['backbone-first', 'segmentedAlternate', request.settings.orientation === 'horizontal' ? 'vertical' : 'horizontal']);
            plans.push(['backbone-first', 'redundant']);
            plans.push(['backbone-first', 'redundantAlternate', request.settings.orientation === 'horizontal' ? 'vertical' : 'horizontal']);
            plans.push(['backbone-first', 'redundantRows']);
        }
        if (!request.topology.groups?.length && !['grid', 'circle'].includes(request.settings?.profile))
            plans.push(['backbone-first', 'multiCenter', request.settings?.orientation === 'horizontal' ? 'vertical' : 'horizontal']);
        if (request.topology.groups?.length > 1) plans.push(['multi-center', 'crossings', undefined, false]);
        plans.push(['compound-layered', 'layered']);
        const { nodes, edges = [], groups = [] } = request.topology;
        if (full && request.settings.profile === 'auto' && !request.scope?.ids && !request.constraints?.pinned?.length
            && !request.constraints?.bounds && parts.some(part => part.length >= 70)) plans.push(['spatial', 'spatial']);
        if (groups.length > 1) plans.push(['multi-center', 'multiCenter', plans[0][0] === 'multi-center'
            ? request.settings?.orientation === 'horizontal' ? 'vertical' : 'horizontal' : undefined]);
        else {
            if (full && nodes.length >= 100 && edges.length >= nodes.length)
                plans.push(['multi-center', 'regional', request.settings?.orientation === 'horizontal' ? 'vertical' : 'horizontal']);
            if (edges.length > 1.5 * nodes.length) plans.push(['compound-force', 'force']);
        }
    }
    const candidates = [], seen = [], evaluated = [];
    let preferred = -1;
    let protectTopology = false, preparedReference;
    for (const [index, [strategy, variant, orientation, engineering]] of plans.entries()) {
        if (protectTopology && ['compound-force', 'compound-layered', 'multi-center'].includes(strategy)) {
            evaluated.push({ variant, strategy, orientation, reason: 'protected-topology' });
            continue;
        }
        if (!full && candidates.length && performance.now() - started > 9000) {
            evaluated.push({ variant, strategy, orientation, reason: 'time-budget' });
            break;
        }
        const settings = { ...request.settings, ...(orientation && { orientation }), strategy, ...(engineering === false && { engineering }),
            ...(variant.startsWith('segmented') && { segmented: true }),
            ...(variant.startsWith('redundant') && { redundantGeometry: true, ...(variant === 'redundantRows' && { compactStyle: 'rows' }) }),
            intent: strategy === 'compound-layered' ? 'crossings' : 'balanced' };
        const result = await calculateLayout({ ...request, topology: solverTopology, settings,
            referencePositions: original && Object.fromEntries([...original.nodes].map(([id, node]) => [id, { x: node.x, y: node.y }])),

            onProgress: fraction => onProgress((index + fraction) / (plans.length + 1)) }, engines);
        if (original) {
            result.metrics.before = originalMetrics;
            if (result.metrics.geometry) {
                const edges = topology.edges.map(edge => ({ ...edge,
                    route: edge.manual?.points?.length ? edge.manual : edge.curve?.length ? { mode: 'bezier', points: edge.curve } : undefined }));
                result.metrics.geometry.before = score(original, new Map(), undefined, undefined, undefined, { edges });
            }
            const entries = Object.entries(result.positions);
            result.metrics.moved = entries.filter(([id, p]) => original.nodes.get(id).unplaced
                || Math.hypot(p.x - original.nodes.get(id).x, p.y - original.nodes.get(id).y) > 1e-6).length;
            result.metrics.fixed = original.nodes.size - result.metrics.moved;
            const displacement = entries.reduce((sum, [id, p]) => sum + Math.hypot(p.x - original.nodes.get(id).x, p.y - original.nodes.get(id).y), 0);
            result.metrics.after.displacement = displacement;
            if (result.metrics.geometry) result.metrics.geometry.after.displacement = displacement;
            if (result.applicable) {
                result.clearRoutes = topology.edges.filter(edge => edge.manual?.origin === 'layout' && !result.routes?.[edge.id])
                    .map(edge => edge.id);
            }
        }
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
            if (!full) preferred = 0;
            if (unrestricted) candidates[0].quality = engineeringQuality(candidates[0], original || adj, tiers, topology, segments, request.settings.gap);
        }
        const run = { variant, strategy, orientation: settings.orientation, elapsedMs: result.diagnostics.totalMs, warnings: result.warnings };
        if (unrestricted && (result.metrics.after.overlaps || Object.keys(result.positions).length !== adj.nodes.size)) {
            result.applicable = false;
            result.warnings.push({ code: 'invalid-position' });
        }
        if (!result.applicable && candidates.length > 1 && !variant.startsWith('redundant')) {
            evaluated.push({ ...run, reason: 'invalid-geometry' });
            continue;
        }
        const fingerprint = result.applicable && composition(request, result);
        if (result.applicable && seen.some(previous => equivalent(previous, fingerprint, result.metrics.scoped))) {
            evaluated.push({ ...run, reason: 'equivalent-geometry' });
            continue;
        }
        if (result.applicable) seen.push(fingerprint);
        if ((full || !hasOriginal) && result.applicable && !preparedReference) preparedReference = result;
        const gain = (full || !hasOriginal) && preparedReference && result.applicable
            ? preparedQualityDelta(preparedReference, result) : qualityDelta(result, request.mode);
        const quality = unrestricted && result.applicable ? engineeringQuality(result, adj, tiers, solverTopology, segments, request.settings.gap) : null;
        candidates.push({ ...result, variant, gain, ...(quality && { quality }) });
        evaluated.push({ ...run, candidateIndex: candidates.length - 1 });
        const { before, after } = result.metrics.geometry || result.metrics.scoped || result.metrics;
        const degradesRoutes = after.edgeNode > before.edgeNode + Math.max(8, before.edgeNode * 0.35)
            || after.edgeLabel > before.edgeLabel + Math.max(8, before.edgeLabel * 0.35)
            || after.edgeForeignGroup > before.edgeForeignGroup + Math.max(3, before.edgeForeignGroup * 0.35)
            || after.crossingRate > before.crossingRate * 1.18
                && after.crossings > before.crossings + Math.max(12, before.crossings * 0.18);
        if (result.applicable && (full || result.metrics.moved) && (request.mode === 'incremental' || preferred < 0
            || (full || !hasOriginal || !degradesRoutes) && (quality ? quality.cost < candidates[preferred].quality.cost - 0.0001
                : gain > candidates[preferred].gain + 0.002))) {
            preferred = candidates.length - 1;
        }
    }
    const ranking = full && !request.scope?.ids ? rankFullCandidates(candidates) : null;
    if (ranking) preferred = ranking.preferred;
    let compactPacking;
    if (unrestricted && intelligent && request.settings.profile === 'auto' && preferred >= 0) {
        const baseline = candidates[preferred];
        const began = performance.now();
        compactPacking = compactSegments(adj, solverTopology, baseline, request.settings, segments);
        const { best, ...audit } = compactPacking;
        compactPacking = { ...audit, reference: baseline.variant, elapsedMs: performance.now() - began };
        if (best) {
            const after = best.next;
            const moved = Object.entries(best.positions).filter(([id, point]) => !original || original.nodes.get(id).unplaced
                || Math.hypot(point.x - original.nodes.get(id).x, point.y - original.nodes.get(id).y) > 1e-6).length;
            if (original) {
                after.displacement = Object.entries(best.positions).reduce((sum, [id, point]) =>
                    sum + Math.hypot(point.x - original.nodes.get(id).x, point.y - original.nodes.get(id).y), 0);
                if (best.geometry) best.geometry.displacement = after.displacement;
            }
            const compact = { ...baseline, variant: 'compact', positions: best.positions, routes: best.routes,
                clearRoutes: topology.edges.filter(edge => edge.manual?.origin === 'layout' && !best.routes[edge.id]).map(edge => edge.id),
                metrics: { ...baseline.metrics, after, moved, fixed: adj.nodes.size - moved,
                    ...(best.geometry && { geometry: { before: baseline.metrics.geometry.before, after: best.geometry } }) },
                diagnostics: { ...baseline.diagnostics, compactPacking: { reference: baseline.variant, saving: best.saving,
                    internalGeometryDistortion: best.distortion, before: compactPacking.before, after: best.after },
                    ...(best.routing && { routing: { ...best.routing, routed: Object.keys(best.routes).length } }),
                    totalMs: baseline.diagnostics.totalMs + compactPacking.elapsedMs } };
            compact.quality = engineeringQuality(compact, adj, tiers, solverTopology, segments, request.settings.gap);
            compact.gain = preparedQualityDelta(preparedReference, compact);
            candidates.push(compact);
            if (compact.quality.cost < baseline.quality.cost - .0001) preferred = candidates.length - 1;
        }
    }
    onProgress(1);
    const finalRanking = ranking && rankFullCandidates(candidates);
    if (finalRanking) preferred = finalRanking.preferred;
    const diagnostics = { engineVersion: 'spatial-experimental', source: request.source || 'api', mode: request.mode,
        nodes: topology.nodes.filter(item => !item.shape && item.visible !== false).length,
        physicalLinks: topology.edges?.filter(edge => !edge.collapsedProxy && !edge.service).length || 0,
        connectedComponents: parts.filter(part => part.length > 1).length, isolated: parts.filter(part => part.length === 1).length,
        selectionReason: preferred < 0 ? 'no-applicable-candidate' : full ? 'best-valid-engineered-candidate' : 'quality-and-preservation',
        options: request.settings || {}, redundantTiers: tiers, evaluated, ...(finalRanking && { ranking: finalRanking }),
        ...(compactPacking && { compactPacking }),
        ...(tiers.length && !compactEligible && { compactSkipped: 'redundant-component-size-budget' }),
        candidates: candidates.map((candidate, index) => ({ variant: candidate.variant, applicable: candidate.applicable,
            quality: candidate.quality, gain: candidate.gain,
            reason: !candidate.applicable ? 'invalid-geometry' : index === preferred ? 'selected' : candidate.variant === 'original'
                && full ? 'comparison-only' : 'higher-cost' })) };
    return { candidates, preferred: Math.max(0, preferred), noApplicable: full && preferred < 0, diagnostics, elapsedMs: performance.now() - started };
}
