import assert from 'node:assert/strict';
import { detailLevel, linkLabelContent } from '../../static/js/src/map/linkLabels.js';

assert.deepEqual([.2, .4, .65, .9].map(zoom => detailLevel(zoom)), [0, 1, 2, 3]);
assert.equal(detailLevel(.79, 3), 3);
assert.equal(detailLevel(.76, 3), 2);

const values = {
    srcIface: '100GE1/0/1', tgtIface: '100GE1/0/49', label: 'custom',
};
let sample = null;
const edge = { data: key => values[key], scratch: () => sample };
assert.equal(linkLabelContent(edge, 0), null);
assert.equal(linkLabelContent(edge, 1), null);
assert.equal(linkLabelContent(edge, 2).ports, 'custom');
values.label = '';
assert.equal(linkLabelContent(edge, 2).ports, '100GE1/0/1 ↔ 100GE1/0/49');
sample = { utilization: 12.4, tx_bps: 12400000, rx_bps: 8200000, state: 'up', level: 'normal' };
assert.equal(linkLabelContent(edge, 1).detail, '12,4 %');
assert.match(linkLabelContent(edge, 3).detail, /TX 12,4 Мбит\/с.*RX 8,2 Мбит\/с/);
assert.equal(linkLabelContent(edge, 3, 'hide'), null);
sample = { utilization: null, tx_bps: null, rx_bps: null, state: 'stale', level: 'unknown' };
assert.equal(linkLabelContent(edge, 3).detail, 'Данные устарели');
console.log('Link label detail levels and metric states passed');
