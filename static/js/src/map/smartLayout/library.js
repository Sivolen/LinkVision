import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import cise from 'cytoscape-cise';
import coseBilkent from 'cytoscape-cose-bilkent';
import { normalize, components, communities } from './topology.js';
import { routeDiagram, routeGeometry } from './routing.js';
import { bounds, rectangle, score, visualRectangle } from './packing.js';

cytoscape.use(fcose);
cytoscape.use(cise);
cytoscape.use(coseBilkent);

export { libraryModes } from './libraryOptions.js';

const numeric = (settings, key, fallback, min, max) =>
    Math.max(min, Math.min(max, Number.isFinite(Number(settings[key])) ? Number(settings[key]) : fallback));

/** No topology inference or geometry optimisation: only engine input/output adaptation. */
export async function calculateLibrary(request, engines = {}) {
    const started = performance.now();
    const { topology, mode, settings = {}, constraints = {}, scope } = request;
    const graph = normalize(topology, { prepared: true });
    const selected = scope?.ids && new Set(scope.ids.map(String));
    const pins = new Set((constraints.pinned || []).map(String));
    const selectedGroups = new Set(), frozenGroups = new Set();
    for (const item of [...graph.postorder].reverse()) {
        if (item.group) {
            if (selected?.has(item.id) || selectedGroups.has(item.parent)) selectedGroups.add(item.id);
            if (item.fixed || pins.has(item.id) || item.collapsed || item.visible === false || frozenGroups.has(item.parent)) frozenGroups.add(item.id);
        } else item.fixed = Boolean(item.fixed || pins.has(item.id) || item.shape || item.visible === false
            || frozenGroups.has(item.parent) || selected && !selected.has(item.id) && !selectedGroups.has(item.parent));
    }
    const nodes = [...graph.nodes.values()].filter(item => item.visible !== false && !item.shape);
    const fixed = nodes.filter(item => item.fixed);
    const gap = numeric(settings, 'gap', 28, 12, 300);
    const edgeLength = numeric(settings, 'edgeLength', 180, 30, 1000);
    const repulsion = numeric(settings, 'repulsion', 4500, 100, 100000);
    const gravity = numeric(settings, 'gravity', 0.25, 0, 10);
    const componentGap = numeric(settings, 'componentGap', 120, 12, 1000);
    const warnings = [], positions = new Map(), groupBounds = new Map();
    // These engines do not expose reliable fixed-node constraints. Never undo
    // their movement afterwards: that would silently invalidate the solution.
    const unsupported = fixed.length && mode !== 'fcose' || constraints.bounds
        || frozenGroups.size || selected && graph.groups.size || fixed.some(n => n.coordinateMissing);
    if (unsupported) warnings.push({ code: 'library-constraints', engine: mode });
    const footprint = item => ({ ...item,
        w: Math.max(item.w, item.label ? 2 * Math.abs(item.label.x) + item.label.w : 0),
        h: Math.max(item.h, item.label ? 2 * Math.abs(item.label.y) + item.label.h : 0) });
    const items = nodes.map(footprint);
    const ids = new Set(items.map(n => n.id));
    // Keep parallel physical edges, with their original IDs. Never write edges.
    const edges = (topology.edges || []).filter(e => e.visible !== false && !e.service && !e.collapsedProxy
        && ids.has(String(e.source)) && ids.has(String(e.target)) && String(e.source) !== String(e.target));
    const clusters = [];
    if (mode === 'cise') {
        const byGroup = new Map();
        for (const item of items) if (item.parent) {
            if (!byGroup.has(item.parent)) byGroup.set(item.parent, []);
            byGroup.get(item.parent).push(item.id);
        }
        clusters.push(...[...byGroup.values()].filter(part => part.length > 1));
        // A connected network can span hundreds of devices. Only infer
        // temporary memberships for devices outside the user's hierarchy.
        const free = items.filter(item => !item.parent).map(item => item.id);
        for (const part of communities(free, graph.adjacency, {})) {
            if (part.length >= 3) clusters.push(part);
        }
        // Unclustered devices are supported by CiSE. No DB/visual groups are created.
    }
    if (!unsupported && items.length) {
        if (mode === 'elk-stress') {
            if (!engines.stress) throw new Error('ELK Stress unavailable');
            const result = await engines.stress({ id: 'root', layoutOptions: {
                'elk.algorithm': 'stress', 'elk.randomSeed': String(request.seed || 42),
                'elk.stress.desiredEdgeLength': String(edgeLength),
                'elk.spacing.componentComponent': String(componentGap),
                'elk.separateConnectedComponents': 'true',
            }, children: items.map(({ id, w, h }) => ({ id, width: w, height: h })),
            edges: edges.map((e, i) => ({ id: 'edge-' + i, sources: [String(e.source)], targets: [String(e.target)] })) });
            for (const n of result.children) positions.set(n.id, { x: n.x + n.width / 2, y: n.y + n.height / 2 });
        } else {
            const compounds = ['fcose', 'cose-bilkent', 'cose'].includes(mode);
            // Reserve the frame and border. Spectral placement also needs
            // clearance for both sides of a nested frame.
            const nested = mode === 'fcose' && [...graph.groups.values()].some(group => group.parent);
            const frame = 25;
            const parentPadding = frame + (nested ? 2 * frame : 0) + numeric(settings, 'groupGap', 95, 12, 300);
            const cy = cytoscape({ headless: true, styleEnabled: true, layout: { name: 'preset' },
                elements: [...(compounds ? [...graph.groups.values()].map(n => ({ data: { id: n.id,
                    parent: n.parent || undefined, w: n.w, h: n.h } })) : []),
                    ...items.map((n, i) => ({ data: { id: n.id, w: n.w, h: n.h, parent: compounds ? n.parent || undefined : undefined },
                    position: n.fixed ? { x: n.x, y: n.y } : { x: i % 32 * (n.w + gap), y: Math.floor(i / 32) * (n.h + gap) } })),
                    ...edges.map((e, i) => ({ data: { id: 'edge-' + i, source: String(e.source), target: String(e.target) } }))],
                style: [{ selector: 'node', style: { width: 'data(w)', height: 'data(h)' } },
                    { selector: ':parent', style: { padding: parentPadding } }] });
            const random = Math.random;
            let seed = request.seed || 42;
            try {
                Math.random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
                // Fresh fCoSE runs need the spectral phase. Incremental solving
                // from the supplied coordinates is reserved for anchored maps.
                const options = { name: mode, animate: false, fit: false,
                    randomize: mode === 'fcose' && !fixed.length && items.length > 2,
                    nodeDimensionsIncludeLabels: false, numIter: 2500, componentSpacing: componentGap };
                if (graph.groups.size && (mode === 'fcose' || mode === 'cose-bilkent')) options.nestingFactor = 1;
                if (mode === 'fcose') Object.assign(options, { quality: 'proof', nodeSeparation: gap,
                    idealEdgeLength: () => edgeLength, nodeRepulsion: () => repulsion, gravity,
                    tilingPaddingHorizontal: componentGap, tilingPaddingVertical: componentGap,
                    fixedNodeConstraint: fixed.map(n => ({ nodeId: n.id, position: { x: n.x, y: n.y } })) });
                if (mode === 'cise') Object.assign(options, { clusters, nodeSeparation: gap,
                    idealInterClusterEdgeLengthCoefficient: edgeLength / 50,
                    nodeRepulsion: () => repulsion, gravity, packComponents: false });
                if (mode === 'cose-bilkent') Object.assign(options, { idealEdgeLength: edgeLength, nodeRepulsion: repulsion,
                    gravity, tilingPaddingHorizontal: componentGap, tilingPaddingVertical: componentGap });
                if (mode === 'cose') Object.assign(options, { idealEdgeLength: () => edgeLength,
                    nodeRepulsion: () => repulsion, gravity });
                const layout = cy.layout(options);
                await new Promise((resolve, reject) => { layout.one('layoutstop', resolve); try { layout.run(); } catch (e) { reject(e); } });
                for (const n of cy.nodes()) if (ids.has(n.id())) positions.set(n.id(), { ...n.position() });
            } finally { Math.random = random; cy.destroy(); }
        }
        // Allowed packing of independent components, by translation only. No
        // packing of user groups or anchored components is attempted.
        if (!graph.groups.size && !fixed.length) {
            const parts = components([...ids], graph.adjacency).map(part => ({ part,
                box: bounds(part.map(id => visualRectangle(graph.nodes.get(id), positions.get(id)))) }));
            const width = Math.sqrt(parts.reduce((sum, { box }) => sum + (box.w + componentGap) * (box.h + componentGap), 0)) * 1.5;
            let x = 0, y = 0, height = 0;
            for (const { part, box } of parts) {
                if (x && x + box.w > width) { x = 0; y += height + componentGap; height = 0; }
                for (const id of part) {
                    const p = positions.get(id);
                    positions.set(id, { x: p.x + x - box.x + box.w / 2, y: p.y + y - box.y + box.h / 2 });
                }
                x += box.w + componentGap; height = Math.max(height, box.h);
            }
        }
        // Group membership is never changed. Frames follow the calculated cards,
        // bottom-up, without translating or optimising any calculated position.
        for (const group of graph.postorder.filter(n => n.group)) {
            const children = graph.children.get(group.id);
            if (children.length) groupBounds.set(group.id, bounds(children.map(n => n.group
                ? rectangle(groupBounds.get(n.id) || n) : visualRectangle(n, positions.get(n.id))), 24));
        }
    }
    let valid = !unsupported && items.every(n => {
        const p = positions.get(n.id);
        return p && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) <= 1e7 && Math.abs(p.y) <= 1e7
            && (!n.fixed || Math.hypot(p.x - n.x, p.y - n.y) < 1e-6);
    });
    for (const shape of graph.nodes.values()) if (shape.shape && shape.visible !== false) {
        const obstacle = rectangle(shape);
        if (items.some(n => {
            const box = visualRectangle(n, positions.get(n.id));
            return box.x1 < obstacle.x2 && box.x2 > obstacle.x1 && box.y1 < obstacle.y2 && box.y2 > obstacle.y1;
        })) { valid = false; warnings.push({ code: 'library-group-conflict' }); }
    }
    const oldConflicts = new Set(), newConflicts = new Set();
    const before = score(graph, new Map(), undefined, oldConflicts), after = score(graph, positions, groupBounds, newConflicts);
    // Report poor library geometry as-is; only structural constraints block Apply.
    if ([...newConflicts].some(entry => {
        const ids = JSON.parse(entry);
        return !oldConflicts.has(entry) && (ids[0] === 'boundary' || graph.groups.has(ids[0]));
    })) {
        valid = false; warnings.push({ code: 'library-group-conflict' });
    }
    if (!valid && !warnings.length) warnings.push({ code: 'invalid-position' });
    const movedPositions = new Map([...positions].filter(([id]) => !graph.nodes.get(id).fixed));
    const moved = [...movedPositions].filter(([id, p]) => graph.nodes.get(id).coordinateMissing
        || Math.hypot(p.x - graph.nodes.get(id).x, p.y - graph.nodes.get(id).y) > 1e-6).length;
    if (graph.pairs.some(edge => edge.manual && (movedPositions.has(edge.source) || movedPositions.has(edge.target)))) {
        warnings.push({ code: 'manual-routes' });
    }
    const routingStarted = performance.now();
    const routing = valid && settings.routing === 'orthogonal'
        ? routeDiagram(topology, graph, movedPositions, groupBounds, {}, { local: Boolean(selected), blockedOnly: settings.blockedOnly }) : null;
    const geometry = routing && routeGeometry(topology, graph, movedPositions, groupBounds, routing.routes);
    const result = { variant: mode, positions: Object.fromEntries(movedPositions),
        ...(routing && { routes: routing.routes }),
        groupBounds: Object.fromEntries(groupBounds), applicable: valid, gain: 0, roles: {}, strategies: [], detectedTopology: [], warnings,
        metrics: { before, after, ...(geometry && { geometry }), moved, fixed: graph.nodes.size - moved, pinned: fixed.length, groups: graph.groups.size },
        diagnostics: { totalMs: performance.now() - started, engine: mode, clusters,
            ...(routing && { routing: { ...routing.metrics, failures: routing.failures, preservedRoutes: routing.preserved,
                elapsedMs: performance.now() - routingStarted } }),
            postprocessing: ['card-footprints', 'independent-component-translation', 'group-envelopes'], physicalLinks: edges.length } };
    return { candidates: [result], preferred: 0, noApplicable: !valid,
        diagnostics: { engineVersion: 'library-layout-1', source: request.source || 'api', mode,
            nodes: nodes.length, physicalLinks: edges.length, selectionReason: 'user-selected',
            connectedComponents: components([...ids], graph.adjacency).length }, elapsedMs: performance.now() - started };
}
