import assert from 'node:assert/strict';
import { stateLabel, rateLabel, formatMetric, renderLiveMetrics, renderStateTimeline, renderConnectionResult } from '../../static/js/src/modal/snmpPresentation.js';
const t=(ru,en)=>en;
assert.equal(rateLabel(800e9,t),'800 Gbps');
assert.equal(rateLabel(null,t),'N/A');
assert.equal(formatMetric(NaN),'N/A');
assert.equal(stateLabel('testing',t),'Testing');
assert.equal(stateLabel('no_data',(ru)=>ru),'Нет данных');
class Element {
    constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.style={};this.handlers={};}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    setAttribute(){}
    addEventListener(name,fn){this.handlers[name]=fn;}
}
globalThis.document={createElement:tag=>new Element(tag)};
const output=new Element('dl');
renderLiveMetrics(output,{state:'stale',rx_bps:null,tx_bps:null,in_errors:null,out_errors:0},t);
assert.ok(output.children.some(row=>row.textContent==='N/A / 0'),'Missing error counts must differ from a real zero');
assert.ok(output.children.some(row=>row.textContent==='Stale data'));
renderLiveMetrics(output,{state:'up',speed_bps:100e9,rx_bps:80e9,tx_bps:40e9,admin_status:1,oper_status:1},t);
assert.ok(output.children.some(row=>row.textContent==='80 Gbps / 40 Gbps'),'Full-duplex directions must remain separate');
const chart=new Element('div');
renderStateTimeline(chart,{aggregated:false,segments:[{start:0,end:60,state:'up'},{start:60,end:120,state:'no_data'}]},t);
const bands=chart.children[1].children;
assert.equal(bands.length,2);
assert.equal(bands[1].dataset.state,'no_data');
bands[0].handlers.focus();
assert.ok(chart.children[2].textContent.startsWith('Up ·'));
assert.equal(bands[0].style.flexGrow,'60');
renderStateTimeline(chart,{aggregated:true,segments:[{start:0,end:60,state:'mixed',observations:{up:20,down:10}}]},t);
assert.ok(chart.children[0].textContent.includes('Gaps may exist'));
assert.ok(chart.children[1].children[0].title.includes('Down: 10'));
renderConnectionResult(output,{success:true,version:'3',source:'individual',response_ms:1.2345,sysName:'<device>',community:'secret-not-for-ui'},t);
assert.ok(output.children[0].children.some(row=>row.textContent==='3 / Individual'));
assert.ok(output.children[0].children.some(row=>row.textContent==='<device>'));
assert.ok(!output.children[0].children.some(row=>row.textContent==='secret-not-for-ui'));
console.log('SNMP cards: missing metrics, duplex directions, localized states, timeline gaps and accessible detail');
