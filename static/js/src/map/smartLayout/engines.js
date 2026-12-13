import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';

cytoscape.use(fcose);

function links(items, adjacency) {
    const result = [];
    for (const { id } of items) {
        for (const target of adjacency.get(id).keys()) {
            if (id < target) result.push({ id: `edge:${result.length}`, source: id, target });
        }
    }
    return result;
}

export function createHierarchy(elk) {
    return (items, adjacency, options, roles) => hierarchy(elk, items, adjacency, options, roles);
}

async function hierarchy(elk, items, adjacency, options, roles) {
    const preferred = items.filter(item => ['Core', 'Spine', 'Gateway'].includes(roles[item.id]?.role));
    const roots = preferred.length ? preferred : [items.reduce((best, item) =>
        adjacency.get(item.id).size > adjacency.get(best.id).size ? item : best)];
    const depth = new Map(roots.map(item => [item.id, 0])), queue = roots.map(item => item.id);
    for (let i = 0; i < queue.length; i++) {
        for (const peer of adjacency.get(queue[i]).keys()) {
            if (!depth.has(peer)) { depth.set(peer, depth.get(queue[i]) + 1); queue.push(peer); }
        }
    }
    const result = await elk.layout({
        id: 'layout',
        layoutOptions: {
            'elk.algorithm': 'layered', 'elk.direction': options.orientation === 'horizontal' ? 'RIGHT' : 'DOWN',
            'elk.spacing.nodeNode': String(options.gap),
            'elk.layered.spacing.nodeNodeBetweenLayers': String(options.levelGap),
            'elk.randomSeed': String(options.seed),
        },
        children: items.map(item => ({ id: item.id, width: item.w, height: item.h,
            ...(options.respectTiers && roots.includes(item)
                ? { layoutOptions: { 'elk.layered.layering.layerConstraint': 'FIRST' } } : {}) })),
        // FIRST nodes may not have incoming edges. Backbone links between
        // configured first-tier peers still exist in the map and preview.
        edges: links(items, adjacency).filter(({ source, target }) =>
            !options.respectTiers || depth.get(source) !== 0 || depth.get(target) !== 0).map(({ id, source, target }) =>
            depth.get(source) <= depth.get(target)
                ? { id, sources: [source], targets: [target] } : { id, sources: [target], targets: [source] }),
    });
    return new Map(result.children.map(item => [item.id, { x: item.x + item.width / 2, y: item.y + item.height / 2 }]));
}

export function mesh(items, adjacency, options) {
    const cy = cytoscape({
        headless: true, styleEnabled: true, layout: { name: 'preset', fit: false },
        elements: [
            ...items.map((item, index) => ({ data: { id: item.id, width: item.w, height: item.h },
                position: item.fixed ? { x: item.x, y: item.y } : {
                    x: index % 12 * (item.w + options.gap), y: Math.floor(index / 12) * (item.h + options.gap),
                } })),
            ...links(items, adjacency).map(data => ({ data })),
        ],
        style: [{ selector: 'node', style: { width: 'data(width)', height: 'data(height)' } }],
    });
    const random = Math.random;
    let seed = options.seed >>> 0;
    try {
        Math.random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
        cy.layout({ name: 'fcose', quality: 'proof', randomize: false, animate: false, fit: false,
            nodeDimensionsIncludeLabels: false, numIter: 650, nodeSeparation: options.gap,
            idealEdgeLength: () => options.levelGap + 45,
            fixedNodeConstraint: items.filter(item => item.fixed).map(({ id, x, y }) => ({ nodeId: id, position: { x, y } })),
        }).run();
        return new Map(cy.nodes().map(node => [node.id(), { ...node.position() }]));
    } finally {
        Math.random = random;
        cy.destroy();
    }
}
