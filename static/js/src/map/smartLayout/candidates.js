import { calculateLayout } from './calculate.js';
import { canonicalRequest, layoutDiagnostic, layoutSettings } from './input.js';
import { calculateLibrary, libraryModes } from './library.js';
import { normalize, components } from './topology.js';
import { score } from './packing.js';
import { routeDiagram, routeGeometry } from './routing.js';

function routeOnly({ topology, scope, settings }, graph) {
    const started = performance.now();
    const selected = scope?.ids && new Set(scope.ids);
    if (selected) {
        for (const item of graph.postorder.slice().reverse()) {
            if (selected.has(item.parent)) selected.add(item.id);
        }
    }
    const positions = new Map(), frames = new Map();
    const routing = routeDiagram(topology, graph, positions, frames, {}, { reroute: true, selected, blockedOnly: settings.blockedOnly });
    const geometry = routeGeometry(topology, graph, positions, frames, routing.routes);
    return { positions: {}, groupBounds: {}, routes: routing.routes, applicable: true,
        metrics: { ...geometry, moved: 0, fixed: graph.nodes.size, groups: graph.groups.size },
        strategies: [], detectedTopology: [], warnings: [],
        diagnostics: { totalMs: performance.now() - started, routing: { ...routing.metrics,
            failures: routing.failures, preservedRoutes: routing.preserved } } };
}

export async function generateCandidates(request, alternatives, engines, onProgress = () => {}) {
    const { request: canonical, restore } = canonicalRequest({ ...request, settings: layoutSettings(request.settings) });
    const started = performance.now();
    let result;
    if (libraryModes.includes(canonical.mode)) result = await calculateLibrary(canonical, engines);
    else {
        const mode = canonical.mode === 'segmented' ? 'full' : canonical.mode || 'full';
        const settings = { ...canonical.settings,
            strategy: mode === 'hybrid' ? 'structure' : mode === 'full' && canonical.topology.groups?.length > 1 ? 'multi-center' : 'backbone-first',
            segmented: canonical.mode === 'segmented' };
        const topology = canonical.topology;
        const graph = normalize(topology, { prepared: true });
        const parts = components([...graph.nodes.values()].filter(n => !n.shape && n.visible !== false).map(n => n.id), graph.adjacency);
        const unrestricted = mode === 'full' && !canonical.scope?.ids && !canonical.constraints?.bounds
            && !canonical.constraints?.pinned?.length && !topology.groups?.length
            && topology.nodes.every(n => !n.fixed && !n.shape && n.visible !== false);
        const original = unrestricted && topology.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))
            ? normalize(topology, { prepared: true }) : null;
        const recalculateRoutes = unrestricted && settings.routing === 'orthogonal';
        const solverTopology = unrestricted ? { ...topology, nodes: topology.nodes.map(({ x, y, ...n }) => n),
            edges: topology.edges.map(({ curve, ...e }) => recalculateRoutes && e.manual?.origin === 'layout' ? { ...e, manual: null } : e) } : topology;
        const plan = mode === 'routing' ? routeOnly(canonical, graph) : await calculateLayout({ ...canonical, topology: solverTopology, mode, settings, onProgress,
            referencePositions: original && Object.fromEntries([...original.nodes].map(([id, n]) => [id, { x: n.x, y: n.y }])) }, engines);
        if (original) {
            plan.metrics.before = score(original, new Map());
            plan.metrics.moved = Object.entries(plan.positions).filter(([id,p]) => original.nodes.get(id).unplaced
                || Math.hypot(p.x-original.nodes.get(id).x,p.y-original.nodes.get(id).y)>1e-6).length;
            plan.metrics.fixed = original.nodes.size - plan.metrics.moved;
            const displacement = Object.entries(plan.positions).reduce((sum, [id, p]) => sum + Math.hypot(p.x - original.nodes.get(id).x, p.y - original.nodes.get(id).y), 0);
            plan.metrics.after.displacement = displacement;
            if (plan.metrics.geometry) {
                const edges = topology.edges.map(e => ({ ...e, route: e.manual?.points?.length ? e.manual
                    : e.curve?.length ? { mode: 'bezier', points: e.curve } : undefined }));
                plan.metrics.geometry.before = score(original, new Map(), undefined, undefined, undefined, { edges });
                plan.metrics.geometry.after.displacement = displacement;
            }
            if (plan.applicable && recalculateRoutes) plan.clearRoutes = topology.edges.filter(e => e.manual?.origin === 'layout' && !plan.routes?.[e.id]).map(e => e.id);
        }
        const candidates = [];
        const hasOriginal = [...canonical.topology.nodes, ...(canonical.topology.groups || [])]
            .every(n => n.visible === false || Number.isFinite(n.x) && Number.isFinite(n.y));
        if (hasOriginal) candidates.push({ variant: 'original', positions: {}, groupBounds: {}, applicable: true,
            gain: 0, roles: {}, strategies: [], detectedTopology: [], warnings: [], diagnostics: { totalMs: 0 },
            metrics: { ...plan.metrics, after: plan.metrics.before, moved: 0, fixed: plan.metrics.fixed + plan.metrics.moved,
                ...(plan.metrics.scoped && { scoped: { ...plan.metrics.scoped, after: plan.metrics.scoped.before } }),
                ...(plan.metrics.geometry && { geometry: { before: plan.metrics.geometry.before, after: plan.metrics.geometry.before } }),
                ...(plan.metrics.engineering && { engineering: { before: plan.metrics.engineering.before, after: plan.metrics.engineering.before } }) } });
        candidates.push({ ...plan, variant: canonical.mode || 'full', gain: 0 });
        result = { candidates, preferred: candidates.length - 1, noApplicable: !plan.applicable,
            elapsedMs: performance.now() - started,
            diagnostics: { engineVersion: 'user-selected-1', mode: canonical.mode, source: canonical.source || 'api',
                selectionReason: 'user-selected', nodes: canonical.topology.nodes.length,
                physicalLinks: canonical.topology.edges?.length || 0,
                connectedComponents: parts.filter(p => p.length > 1).length, isolated: parts.filter(p => p.length === 1).length } };
    }
    onProgress(1);
    return { ...restore(result), ...(request.diagnostic && { report: layoutDiagnostic(canonical, result) }) };
}
