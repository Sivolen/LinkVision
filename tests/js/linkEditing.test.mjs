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
const cy = cytoscape({ headless: true, styleEnabled: true, layout: { name: 'preset' },
    elements: [{ data: { id: 'a' }, position: { x: 0, y: 0 } },
        { data: { id: 'b' }, position: { x: 100, y: 0 } },
        { data: { id: 'link_1', source: 'a', target: 'b', enabled: true } }] });
const originalContainer = cy.container;
cy.container = () => container;
const edge = cy.$id('link_1');
const { startLinkEditing, saveLinkAppearance } = await import('../../static/js/src/map/linkEditing.js');
const cancel = () => listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} });
startLinkEditing(edge);
assert.equal(cy.userZoomingEnabled(), false);
assert.equal(window.linkGeometryEditing, true);
assert.ok(edge.data('manual_route'));
cancel();
assert.equal(edge.data('manual_route'), null);
assert.equal(cy.userZoomingEnabled(), true);
assert.equal(container.children.length, 0);
assert.equal(requests.length, 0, 'cancel must not save a preview');
startLinkEditing(edge);
const panel = container.children[0].children[1];
const handle = container.children[0].children[0].children[0];
assert.equal(Number.parseFloat(handle.style.top), 15 * cy.zoom() + cy.pan().y, 'smooth handle must sit on the curve, not its control point');
panel.children[0].value = 'segments'; panel.children[0].onchange();
assert.equal(Number.parseFloat(handle.style.top), 30 * cy.zoom() + cy.pan().y, 'changing mode must reposition the handle');
panel.children[1].onclick();
assert.equal(edge.data('manual_route').points.length, 2);
await panel.children[3].onclick();
assert.equal(requests[0].body.manual_route.mode, 'segments');
assert.equal(edge.data('manual_route').points.length, 2);
assert.equal(snapshots, 1);
assert.equal(container.children.length, 0);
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
window.canEditMap = false;
const before = requests.length;
await saveLinkAppearance(edge, { enabled: true });
startLinkEditing(edge);
assert.equal(requests.length, before);
assert.equal(container.children.length, 0);
cy.container = originalContainer;
cy.destroy();
console.log('Route preview cancellation, saving, link state undo/redo and edit permissions passed');
