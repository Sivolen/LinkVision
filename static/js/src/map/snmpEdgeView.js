// Keep live numbers out of Cytoscape scratch: writing scratch implicitly calls
// updateStyle(), even when the visible Canvas style has not changed.
const views = new WeakMap();

export function getSnmpEdgeView(edge) {
    return views.get(edge[0] ?? edge);
}

export function setSnmpEdgeView(edge, view) {
    const element = edge[0] ?? edge;
    if (view) views.set(element, view);
    else views.delete(element);
}
