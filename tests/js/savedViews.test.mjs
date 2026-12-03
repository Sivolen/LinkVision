import assert from 'node:assert/strict';
import { SavedViewSession } from '../../static/js/src/map/savedViewSession.js';
let camera = { zoom: 1, pan_x: 20, pan_y: 30 }, layers = [1, 2], personal = [...layers], temporary = false;
const original = structuredClone(camera);
const adapter = {
 capture: () => structuredClone(camera),
 temporary: enabled => { temporary = enabled; },
 layers: async (ids, current) => { if (current()) layers = [...ids]; },
 restoreLayers: () => { layers = [...personal]; },
 viewport: view => { camera = { zoom: view.zoom, pan_x: view.pan_x, pan_y: view.pan_y }; }
};
const session = new SavedViewSession(adapter);
const a = { id: 1, zoom: 2, pan_x: 100, pan_y: -50, visible_layer_ids: [1] };
const b = { id: 2, zoom: .5, pan_x: -10, pan_y: 2, visible_layer_ids: [] };
await session.select(async () => a);
assert.equal(temporary, true); assert.deepEqual(layers, [1]); assert.equal(camera.zoom, 2);
camera.pan_x = 999; layers = [2];
assert.equal(a.pan_x, 100, 'camera changes must not edit the saved bookmark');
await session.select(async () => b);
session.exit();
assert.deepEqual(camera, original, 'exit restores the state before the first view, not the preceding view');
assert.deepEqual(layers, personal); assert.equal(temporary, false);
let resolveOld;
const old = session.select(() => new Promise(resolve => { resolveOld = resolve; }));
await session.select(async () => b);
resolveOld(a); await old;
assert.equal(session.active.id, 2, 'latest selection wins even if the old response arrives last');
let resolvePending;
const pending = session.select(() => new Promise(resolve => { resolvePending = resolve; }));
session.exit(); resolvePending(a); await pending;
assert.equal(session.active, null, 'exit cancels pending requests'); assert.deepEqual(camera, original);
await assert.rejects(session.select(async () => { throw new Error('offline'); }));
assert.equal(session.active, null); assert.equal(temporary, false);
let releaseLayer;
const blocked = new SavedViewSession({ ...adapter, layers: (ids, current) => new Promise(resolve => { releaseLayer = () => { if (current()) layers = ids; resolve(); }; }) });
const selecting = blocked.select(async () => a);
await Promise.resolve(); blocked.exit(); releaseLayer(); await selecting;
assert.equal(blocked.active, null); assert.deepEqual(layers, personal);
console.log('Saved views: viewport restoration, explicit updates, request races, exit and errors passed');
