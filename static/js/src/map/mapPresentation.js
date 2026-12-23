// A modal that covers the map can defer presentation without suspending
// topology or monitoring updates. Geometry remains available to preview.
const coveredMaps = new WeakSet();
const deferredRenderers = new WeakMap();
export const PRESENTATION_RESUMED = 'map:presentation-resumed';

export function isMapCovered(cy) {
    return coveredMaps.has(cy);
}

export function setMapCovered(cy, covered) {
    if (!cy || coveredMaps.has(cy) === covered) return;
    if (covered) coveredMaps.add(cy);
    else coveredMaps.delete(cy);
    if (cy.destroyed()) return;
    cy.container()?.classList.toggle('map-discovery-covered', covered);
    if (covered) {
        const renderer = cy.renderer?.();
        if (typeof renderer?.render !== 'function') return;
        const original = renderer.render;
        const own = Object.hasOwn(renderer, 'render');
        // Keep Cytoscape's geometry and renderer notifications intact. Skip
        // only its regular screen paint. Offscreen explicit renders can run.
        const deferred = function (options) {
            if (options?.forcedContext) return original.call(this, options);
        };
        renderer.render = deferred;
        deferredRenderers.set(cy, { renderer, original, own, deferred });
    } else {
        const pending = deferredRenderers.get(cy);
        if (pending && pending.renderer.render === pending.deferred) {
            if (pending.own) pending.renderer.render = pending.original;
            else delete pending.renderer.render;
        }
        deferredRenderers.delete(cy);
        cy.forceRender?.();
        cy.emit(PRESENTATION_RESUMED);
    }
}

/** Project model-space HTML overlays into the Cytoscape viewport. */
export function labelViewportTransform(cy) {
    const { x, y } = cy.pan();
    return `translate(${x}px, ${y}px) scale(${cy.zoom()})`;
}
