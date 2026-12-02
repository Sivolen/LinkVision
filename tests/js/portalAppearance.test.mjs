import assert from 'node:assert/strict';

const fields = new Map();
const field = id => {
    if (!fields.has(id)) fields.set(id, { value: '', style: {}, dataset: {}, hidden: false });
    return fields.get(id);
};
globalThis.window = { canEditMap: true };
globalThis.document = { getElementById: field, querySelectorAll: () => [], querySelector: () => field('save') };
globalThis.bootstrap = { Modal: class { show() {} } };
const { openShapeModal } = await import('../../static/js/src/modal/shape.js');
const node = data => ({ id: () => 'shape_1', position: () => ({ x: 10, y: 20 }), data: key => data[key] });
openShapeModal(node({ shape_type: 'map_link', portal_shape: 'rectangle', width: 240, height: 160 }));
assert.equal(field('shape_width').value, 240, 'opening preserves saved custom size');
for (const [appearance, width, height] of [['circle', 96, 96], ['triangle', 100, 90], ['diamond', 100, 100]]) {
    field('shape_portal_shape').value = appearance;
    field('shape_portal_shape').onchange();
    assert.equal(field('shape_width').value, width);
    assert.equal(field('shape_height').value, height);
}
openShapeModal(node({ shape_type: 'map_link', portal_shape: 'ellipse', width: 110, height: 110 }));
assert.equal(field('shape_portal_shape').value, 'circle', 'legacy ellipse remains editable');
openShapeModal();
field('shape_type').value = 'ellipse'; field('shape_type').onchange();
assert.equal(field('shape_width').value, field('shape_height').value);
console.log('Portal appearance changes reset dimensions and preserve saved sizes on opening');
