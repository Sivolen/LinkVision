import assert from 'node:assert/strict';

globalThis.window = {t:key=>key,getLocale:()=> 'en'};
const { renderMetricChart } = await import('../../static/js/src/modal/quality.js');
const container = {innerHTML:'',querySelectorAll:()=>[]};
const series=[{key:'rx',label:'RX'}];
renderMetricChart(container,[
    {timestamp:'2026-12-05T00:00:00',rx:10},
    {timestamp:'2026-12-05T00:01:00',rx:null},
    {timestamp:'2026-12-05T00:02:00',rx:20},
],series,'Traffic',' Gbps');
const path=container.innerHTML.match(/<path d="([^"]*)"/)[1];
assert.equal((path.match(/M/g)||[]).length,2,'A missing sample must split the line');
assert.equal((path.match(/L/g)||[]).length,0,'The chart must not bridge a missing sample');
assert.ok(!container.innerHTML.includes('NaN'),'Missing samples must not become SVG coordinates');
assert.ok(container.innerHTML.includes('RX: —'),'Missing measurements must remain unavailable');
renderMetricChart(container,[{timestamp:'2026-12-05T00:00:00',rx:null}],series,'Traffic',' Gbps');
assert.ok(!container.innerHTML.includes('<path'),'An unavailable series must not render a zero line');
renderMetricChart(container,[{timestamp:'2026-12-05T00:00:00',rx:0}],series,'<script>',' Gbps');
assert.ok(container.innerHTML.includes('&lt;script&gt;'));
assert.ok(container.innerHTML.includes('<circle'),'A real zero is a valid sample');
console.log('SNMP charts preserve missing samples, actual zero values and escaped labels');
const { metricHistoryItems } = await import('../../static/js/src/modal/snmpHistory.js');
const points = [0,1,2].map(index => ({timestamp:`2026-12-05T00:0${index}:00`,end:`2026-12-05T00:0${index}:30`,samples:3,metrics:{rx_bps:{avg:10,max:20,total:30,count:index===1?2:3}}}));
const projected = metricHistoryItems(points,['rx_bps'],'traffic',180000);
assert.equal(projected.filter(point=>point.v0===undefined).length,2,'A partially missing aggregate must have gaps on both sides');
assert.equal(projected.filter(point=>point.v0===10).length,3,'Valid average values must remain available as points');

const { renderTrafficChart } = await import('../../static/js/src/modal/quality.js');
renderTrafficChart(container,[
    {timestamp:'2026-12-05T00:00:00',v0:10,v1:4},
    {timestamp:'2026-12-05T00:01:00'},
    {timestamp:'2026-12-05T00:02:00',v0:20,v1:8},
], 'RX / TX', ' Mbps');
assert.ok(container.innerHTML.includes('opacity:.22'),'Traffic directions have filled areas');
assert.ok(container.innerHTML.includes('TX: 4'),'TX tooltip displays the positive traffic rate');
assert.ok(!container.innerHTML.includes('NaN'));
assert.ok(!container.innerHTML.includes('<circle'),'Dense traffic charts do not draw individual dots');
