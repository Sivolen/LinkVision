import assert from 'node:assert/strict';

let reads = 0;
globalThis.window = { canEditMap: true, dragLocked: true,
    confirmAction() { throw new Error('Locked link deletion must not ask for confirmation'); } };
globalThis.document = { getElementById() { reads++; return null; } };
const { openLinkModal, openLinkModalForEdit, confirmCreateLink, deleteLink } = await import('../../static/js/src/modal/link.js');
const edge = { data: () => false };
for (const state of [{ canEditMap: true, dragLocked: true }, { canEditMap: false, dragLocked: false }]) {
    Object.assign(window, state);
    openLinkModal(1, 2);
    openLinkModalForEdit(edge);
    confirmCreateLink();
    deleteLink('link_1');
    assert.equal(reads, 0, 'locked or read-only actions must stop before opening or reading the form');
}
Object.assign(window, { canEditMap: true, dragLocked: false });
openLinkModal(1, 2);
assert.equal(reads, 1, 'unlocking must allow modal initialization again');
console.log('Link modal lock and read-only guards passed');
