import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const listeners = new Map();
let snapshots = 0;
globalThis.window = { canEditMap: true, currentMapId: 1, saveState: () => snapshots++,
    t: key => key, addEventListener() {}, removeEventListener() {} };
class Element {
    children = []; style = {}; classList = { toggle() {} };
    append(...items) { items.forEach(item => { item.parent = this; this.children.push(item); }); }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    setAttribute() {} addEventListener() {} focus() {}
    setPointerCapture(id) { this.pointerId = id; }
    hasPointerCapture(id) { return this.pointerId === id; }
    releasePointerCapture() { this.pointerId = undefined; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this); }
    querySelectorAll() { return this.children; }
}
const container = new Element();
globalThis.document = { documentElement: { getAttribute: () => 'light' },
    createElement: () => new Element(), getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key) };
globalThis.Option = class extends Element { constructor(text, value) { super(); this.value = value; } };
const requests = [];
globalThis.fetch = async (url, options) => {
    if (url === '/api/links/appearance') {
        JSON.parse(options.body).forEach(change => assert.equal(typeof change.id, 'number'));
    }
    requests.push({ url, body: JSON.parse(options.body) });
    return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
};
const cytoscape = createRequire(import.meta.url)('../../static/js/cytoscape.min.js');
const { CY_STYLE } = await import('../../static/js/src/map/styles.js');
const cy = cytoscape({ headless: true, styleEnabled: true, style: CY_STYLE, layout: { name: 'preset' },
    elements: [{ data: { id: 'a' }, position: { x: 0, y: 0 } },
        { data: { id: 'b' }, position: { x: 100, y: 0 } },
        { data: { id: 'link_1', source: 'a', target: 'b', enabled: true } }] });
const originalContainer = cy.container;
cy.container = () => container;
cy.width = () => 800; cy.height = () => 600;
container.getBoundingClientRect = () => ({ left: 20, top: 30, width: 800, height: 600 });
const edge = cy.$id('link_1');
const { startLinkEditing, saveLinkAppearance } = await import('../../static/js/src/map/linkEditing.js');
const { recomputeEdgeCurves } = await import('../../static/js/src/map/edgeBundling.js');
const cancel = () => listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
startLinkEditing(edge);
assert.equal(cy.userZoomingEnabled(), true);
assert.equal(window.linkGeometryEditing, true);
assert.ok(edge.data('manual_route'));
const overlay = container.children[0];
const savedPositions = cy.nodes().map(node => ({ ...node.position() }));
const startPan = { ...cy.pan() };
const initialRoute = structuredClone(edge.data('manual_route'));
overlay.onpointerdown({ button: 0, target: overlay, pointerId: 1, clientX: 100, clientY: 100, preventDefault() {} });
overlay.onpointermove({ pointerId: 1, clientX: 130, clientY: 120 });
overlay.onpointermove({ pointerId: 1, clientX: 160, clientY: 140 });
overlay.onpointerup();
assert.deepEqual(cy.pan(), { x: startPan.x + 60, y: startPan.y + 40 });
overlay.onpointerdown({ button: 0, target: overlay.children[1], pointerId: 2 });
overlay.onpointermove({ pointerId: 2, clientX: 300, clientY: 300 });
assert.deepEqual(cy.pan(), { x: startPan.x + 60, y: startPan.y + 40 }, 'editor controls must not start panning');
assert.deepEqual(cy.nodes().map(node => node.position()), savedPositions, 'panning must not move devices');
assert.deepEqual(edge.data('manual_route'), initialRoute, 'panning must not change the route');
cy.zoom(2);
const firstHandle = overlay.children[0].children[0];
assert.equal(Number.parseFloat(firstHandle.style.top), cy.pan().y, 'zoom must update handle positions');
cancel();
assert.equal(edge.data('manual_route'), null);
assert.equal(cy.userZoomingEnabled(), true);
assert.equal(container.children.length, 0);
assert.equal(requests.length, 0, 'cancel must not save a preview');
cy.add([{ data: { id: 'c' }, position: { x: 100, y: 4 } },
    { data: { id: 'link_2', source: 'a', target: 'c' } }]);
recomputeEdgeCurves(cy);
const curveStyle = () => ['curve-style', 'control-point-distances', 'control-point-weights'].map(name => edge.style(name));
const automaticCurve = curveStyle();
assert.equal(edge.style('curve-style'), 'unbundled-bezier');
startLinkEditing(edge); cancel();
assert.equal(edge.style('curve-style'), 'unbundled-bezier', 'cancel must restore the automatic fan without reloading');
assert.deepEqual(curveStyle(), automaticCurve);
for (const mode of ['segments', 'bezier']) {
    await saveLinkAppearance(edge, { manual_route: { mode, points: [{ weight: .4, distance: 80 }] } });
    assert.equal(edge.style('curve-style'), mode === 'segments' ? 'segments' : 'unbundled-bezier');
    await saveLinkAppearance(edge, { manual_route: null });
    assert.deepEqual(curveStyle(), automaticCurve, 'automatic reset must restore the same geometry immediately');
    startLinkEditing(edge);
    assert.deepEqual(edge.data('manual_route').points.map(p => p.distance), automaticCurve[1].split(/\s+/).map(Number.parseFloat), 'reopening must use current automatic geometry, not old edits or a default bend');
    cancel();
}
requests.length = 0; snapshots = 0;
cy.$id('c').remove(); recomputeEdgeCurves(cy);
cy.userPanningEnabled(false); cy.panningEnabled(false);
startLinkEditing(edge);
assert.equal(cy.panningEnabled(), true);
cancel();
assert.equal(cy.panningEnabled(), false, 'restore selection mode after editing');
assert.equal(cy.userPanningEnabled(), false);
cy.userPanningEnabled(true); cy.panningEnabled(true);
startLinkEditing(edge);
const panel = container.children[0].children[1];
const handle = container.children[0].children[0].children[0];
assert.equal(Number.parseFloat(handle.style.top), cy.pan().y, 'straight automatic line must stay straight when editing starts');
panel.children[0].value = 'segments'; panel.children[0].onchange();
assert.equal(Number.parseFloat(handle.style.top), cy.pan().y, 'changing mode must preserve the initial straight route');
panel.children[1].onclick();
assert.equal(edge.data('manual_route').points.length, 2);
const secondHandle = container.children[0].children[0].children[1];
assert.ok(Number.parseFloat(secondHandle.style.left) >= 24 && Number.parseFloat(secondHandle.style.left) <= 776);
assert.ok(Number.parseFloat(secondHandle.style.top) >= 24 && Number.parseFloat(secondHandle.style.top) <= 500);
await panel.children[3].onclick();
assert.equal(requests[0].body.manual_route.mode, 'segments');
assert.equal(edge.data('manual_route').points.length, 2);
assert.equal(snapshots, 1);
assert.equal(container.children.length, 0);
// Long edges and off-screen selected points must still create visible handles.
cy.$id('b').position({ x: 100000, y: 0 });
cy.pan({ x: -20000, y: -5000 });
startLinkEditing(edge);
const distantPanel = container.children[0].children[1];
distantPanel.children[0].value = 'bezier'; distantPanel.children[0].onchange();
distantPanel.children[1].onclick();
const visibleHandle = container.children[0].children[0].children[1];
assert.ok(Number.parseFloat(visibleHandle.style.left) >= 23.9 && Number.parseFloat(visibleHandle.style.left) <= 776.1);
assert.ok(Number.parseFloat(visibleHandle.style.top) >= 23.9 && Number.parseFloat(visibleHandle.style.top) <= 500.1);
cancel();
const { initUndoRedo } = await import('../../static/js/src/map/undoRedo.js');
const history = initUndoRedo(cy);
window.saveState = history.saveState;
history.saveState('initial');
await saveLinkAppearance(edge, { enabled: false });
assert.equal(edge.data('enabled'), false);
await window.undo();
assert.equal(edge.data('enabled'), true);
await window.redo();
assert.equal(edge.data('enabled'), false);
assert.ok(requests.some(r => r.url === '/api/links/appearance'));
const savedRoute = structuredClone(edge.data('manual_route'));
await saveLinkAppearance(edge, { manual_route: null });
await window.undo();
assert.deepEqual(edge.data('manual_route'), savedRoute);
await window.redo();
assert.equal(edge.data('manual_route'), null);
const realFetch = globalThis.fetch;
const movedNode = cy.$id('b');
const oldPosition = { ...movedNode.position() };
const newPosition = { x: oldPosition.x + 30, y: oldPosition.y };
const recordMove = history.prepareState('move', [{ id: 'b', before: oldPosition, after: newPosition }]);
movedNode.position(newPosition);
recordMove();
const writes = [];
let notifyWrite;
globalThis.fetch = (_, options) => new Promise(resolve => {
    writes.push({ body: JSON.parse(options.body), resolve });
    notifyWrite?.();
});
const firstWrite = new Promise(resolve => { notifyWrite = resolve; });
const undo = window.undo();
const redo = window.redo();
await firstWrite;
assert.deepEqual(writes.map(write => write.body), [[{ id: 'b', ...oldPosition }]]);
const secondWrite = new Promise(resolve => { notifyWrite = resolve; });
writes[0].resolve({ ok: true, headers: new Headers() });
await secondWrite;
assert.deepEqual(writes[1].body, [{ id: 'b', ...newPosition }]);
writes[1].resolve({ ok: true, headers: new Headers() });
await Promise.all([undo, redo]);
assert.deepEqual(movedNode.position(), newPosition);
globalThis.fetch = realFetch;
window.canEditMap = false;
const before = requests.length;
await saveLinkAppearance(edge, { enabled: true });
startLinkEditing(edge);
assert.equal(requests.length, before);
assert.equal(container.children.length, 0);
cy.container = originalContainer;
cy.destroy();
console.log('Route preview cancellation, saving, link state undo/redo and edit permissions passed');
