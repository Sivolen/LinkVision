import assert from 'node:assert/strict';
import { detailLevel, linkLabelContent, linkLabelTypography } from '../../static/js/src/map/linkLabels.js';
import { setSnmpEdgeView } from '../../static/js/src/map/snmpEdgeView.js';

assert.deepEqual([.2, .4, .65, .9].map(zoom => detailLevel(zoom)), [0, 1, 2, 3]);
assert.equal(detailLevel(.79, 3), 3);
assert.equal(detailLevel(.76, 3), 2);

const values = {
    srcIface: '100GE1/0/1', tgtIface: '100GE1/0/49', label: 'custom',
};
let sample = null;
const edge = { data: key => values[key] };
assert.equal(linkLabelContent(edge, 0), null);
assert.equal(linkLabelContent(edge, 1), null);
assert.equal(linkLabelContent(edge, 2).ports, 'custom');
values.label = '';
assert.equal(linkLabelContent(edge, 2).ports, '100GE1/0/1 ↔ 100GE1/0/49');
sample = { utilization: 12.4, tx_bps: 12400000, rx_bps: 8200000, state: 'up', level: 'normal' };
setSnmpEdgeView(edge, sample);
assert.equal(linkLabelContent(edge, 1).detail, '12,4 %');
assert.equal(linkLabelContent(edge, 3).detail, 'TX 12,4 · RX 8,2 Мбит/с');
assert.equal(linkLabelContent(edge, 3, 'auto', 'en').detail, 'TX 12.4 · RX 8.2 Mbps');
sample.rx_bps = 8200;
assert.equal(linkLabelContent(edge, 3).detail, 'TX 12,4 Мбит/с · RX 8,2 Кбит/с');
sample.rx_bps = 0;
assert.equal(linkLabelContent(edge, 3).detail, 'TX 12,4 · RX 0 Мбит/с');
assert.equal(linkLabelContent(edge, 3, 'hide'), null);
sample = { utilization: null, tx_bps: null, rx_bps: null, state: 'stale', level: 'unknown' };
setSnmpEdgeView(edge, sample);
assert.equal(linkLabelContent(edge, 3).detail, 'Данные устарели');

const overview = linkLabelTypography(8, 12, 0.4);
const standard = linkLabelTypography(8, 12, 0.65);
const close = linkLabelTypography(8, 12, 1);
assert.equal(close.font, 10);
assert.ok(overview.font >= 7 && overview.font < standard.font && standard.font < close.font);
assert.ok(close.detailFont < close.font);
assert.ok(linkLabelTypography(8, 15, 1).font > close.font);
assert.ok(linkLabelTypography(12, 12, 1).font > close.font);
assert.equal(linkLabelTypography(30, 15, 3).font, 14);
console.log('Link label detail levels and metric states passed');

values.srcIface = 'GigabitEthernet0/1';
values.tgtIface = 'Ten-GigabitEthernet 1/0/2';
values.label = 'Ten-GigabitEthernet 1/0/2↔GigabitEthernet0/1';
assert.equal(linkLabelContent(edge, 2).ports, 'Te1/0/2 ↔ Gi0/1');
values.display_name = '  Floor uplink  ';
assert.equal(linkLabelContent(edge, 2).ports, 'Floor uplink');
assert.equal(values.srcIface, 'GigabitEthernet0/1');

values.source_display_name = 'Роутер';
assert.equal(linkLabelContent(edge, 2).ports, 'Te1/0/2 ↔ Роутер');
values.target_display_name = 'Коммутатор';
assert.equal(linkLabelContent(edge, 2).ports, 'Коммутатор ↔ Роутер');
values.source_display_name = null;
assert.equal(linkLabelContent(edge, 2).ports, 'Коммутатор ↔ Gi0/1');
values.target_display_name = null;
assert.equal(linkLabelContent(edge, 2).ports, 'Floor uplink');
