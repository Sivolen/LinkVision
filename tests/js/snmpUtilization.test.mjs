import assert from 'node:assert/strict';
import cytoscape from '../../static/js/cytoscape.min.js';
import { initLinkUtilization, utilizationView } from '../../static/js/src/map/linkUtilization.js';
import { getSnmpEdgeView, setSnmpEdgeView } from '../../static/js/src/map/snmpEdgeView.js';

let theme = 'light';
globalThis.document = {documentElement:{getAttribute:()=>theme}};
const { CY_STYLE } = await import('../../static/js/src/map/styles.js');
const thresholds = {warning_percent:60,critical_percent:85,stale_seconds:180};
const endpoint = {source:{interface_id:1,enabled:true,name:'Ethernet1'},target:{interface_id:2,enabled:true,name:'Ethernet49'}};
const metrics = new Map([
    [1,{state:'up',utilization:65,rx_bps:100,tx_bps:200,observed_at:1000}],
    [2,{state:'up',utilization:90,rx_bps:200,tx_bps:100,observed_at:1000}],
]);
let view = utilizationView(endpoint,metrics,thresholds,1001);
assert.equal(view.level,'critical');
assert.equal(view.utilization,90,'Both endpoints must not be added together');
assert.equal(view.rx_bps,100,'Target TX corresponds to source RX');
assert.equal(view.tx_bps,200);
metrics.set(2,{state:'up',utilization:95,rx_bps:999,tx_bps:777,observed_at:1000});
view=utilizationView(endpoint,metrics,thresholds,1001);
assert.equal(view.level,'critical');
assert.equal(view.tx_bps,200,'Traffic remains on the source endpoint when the target has a different load');
assert.equal(view.statistics_side,'source');
const targetOnly=utilizationView({target:endpoint.target},metrics,thresholds,1001);
assert.equal(targetOnly.tx_bps,999,'Target RX is traffic sent by the link source');
assert.equal(targetOnly.rx_bps,777);
assert.equal(targetOnly.statistics_side,'target');
const stale = utilizationView(endpoint,metrics,thresholds,1300);
assert.equal(stale.level,'unknown','Stale data must lose its load classification');
assert.ok(stale.sides.every(side=>side.rx_bps===null && side.tx_bps===null),'Tooltip data must not expose stale rates as current');
metrics.set(2,{state:'administratively_down',observed_at:1000});
assert.equal(utilizationView(endpoint,metrics,thresholds,1001).level,'down');
assert.equal(utilizationView({},metrics,thresholds,1001),null);
metrics.set(1,{state:'degraded',utilization:10,observed_at:1000});
metrics.set(2,{state:'up',utilization:20,observed_at:1000});
assert.equal(utilizationView(endpoint,metrics,thresholds,1001).level,'warning','LAG degradation must remain visible below the traffic threshold');
metrics.set(2,{state:'up',utilization:95,observed_at:1000});
assert.equal(utilizationView(endpoint,metrics,thresholds,1001).level,'critical','Critical traffic takes priority over degradation');
assert.equal(utilizationView(endpoint,metrics,thresholds,1300).level,'unknown','Stale LAG degradation must not be shown as current');

const cy = cytoscape({headless:true,styleEnabled:true,style:CY_STYLE,elements:[
    {data:{id:'a',name:'Spine'}},{data:{id:'b',name:'Leaf'}},
    {data:{id:'link_1',source:'a',target:'b',color:'#123456',width:3,style:'dotted',label:'eth0 ↔ eth1',font_size:9,
        enabled:true,manual_route:{mode:'segments',points:[{weight:.5,distance:70}]}}},
]});
const edge = cy.getElementById('link_1');
edge.style('transition-duration','0s');
const before = structuredClone(edge.data());
const pan = cy.pan();
const zoom = cy.zoom();
let changes = 0;
cy.on('data','edge',()=>changes++);
setSnmpEdgeView(edge,{color:{light:'#dc2626',dark:'#fb7185'},label:'90 %'});
edge.updateStyle();
assert.equal(edge.style('label'),'90 %');
assert.equal(edge.style('line-color'),'rgb(220,38,38)');
assert.deepEqual(edge.data(),before,'Display mode must leave saved edge data intact');
assert.ok(!JSON.stringify(cy.json()).includes('_snmpUtilization'),'Serialized topology must exclude the visual overlay');
assert.equal(edge.style('line-style'),'dotted');
assert.equal(edge.style('curve-style'),'segments');
theme = 'dark';
edge.updateStyle();
assert.equal(edge.style('line-color'),'rgb(251,113,133)');
setSnmpEdgeView(edge,null);
theme='light';
edge.updateStyle();
assert.equal(edge.style('label'),before.label);
assert.equal(edge.style('line-color'),'rgb(18,52,86)');
assert.equal(changes,0,'Statistics must not emit topology data changes');
assert.deepEqual(cy.pan(),pan);
assert.equal(cy.zoom(),zoom);
// Drive the timer and socket without waiting for wall-clock time.
const toggle = new EventTarget();
toggle.classList = {toggle() {}};
toggle.setAttribute = (key,value) => {if(key==='aria-pressed')toggle.pressed=value;};
const labels = new EventTarget();
labels.value='percent';labels.style={};
const controls = {linkUtilizationToggle: toggle, linkUtilizationLabels: labels, linkUtilizationStatus: {}};
document.getElementById = id => controls[id];
document.documentElement.lang = 'en';
let tooltip;
document.createElement = () => (tooltip={style:{},offsetWidth:260,offsetHeight:180,setAttribute() {}, remove() {}});
const originalContainer = cy.container;
cy.container = () => ({append() {},getBoundingClientRect:()=>({left:0,top:0,width:900,height:600})});
const handlers = new Map();
const preferences=new Map();
globalThis.localStorage={getItem:key=>preferences.get(key),setItem:(key,value)=>preferences.set(key,value)};
globalThis.window = {currentUserId:7,socket: {
    on: (event, handler) => handlers.set(event, handler),
    off: event => handlers.delete(event),
}};
let now = 1001;
Date.now = () => now * 1000;
let expire;
globalThis.setInterval = callback => { expire = callback; return 1; };
globalThis.clearInterval = () => {};
let draw;
globalThis.requestAnimationFrame = callback => { draw = callback; return 1; };
globalThis.cancelAnimationFrame = () => { draw = null; };
const runFrame = () => { const callback = draw; draw = null; callback?.(); };
const snapshot = {
    ...thresholds,
    links: [{id: 1, endpoints: {source: endpoint.source}}],
    interfaces: [{interface_id: 1, metrics: {state: 'up', utilization: 90, observed_at: 1000}}],
};
globalThis.fetch = async () => ({ok: true, json: async () => snapshot});
const dispose = initLinkUtilization(cy, 1);
toggle.dispatchEvent(new Event('click'));
await new Promise(resolve => setImmediate(resolve));
runFrame();
assert.equal(JSON.parse(preferences.get('linkvision:link-utilization:7:1')).enabled,true);
assert.equal(controls.linkUtilizationStatus.textContent,'Monitored links: 1');
assert.ok(toggle.title.includes('Monitored links: 1'),'The link count is available in the button tooltip');
assert.equal(labels.style.width,'calc(1ch + 34px)','The percent selector fits the short value');
assert.equal(edge.style('line-color'), 'rgb(220,38,38)');
assert.equal(edge.style('label'), `${before.label} · 90 %`, 'Utilization is appended to the port label');
expire();
assert.equal(draw, null, 'A timer tick before expiration must not schedule drawing');
now = 1181;
expire();
runFrame();
assert.equal(edge.style('line-color'), 'rgb(137,145,156)');
expire();
assert.equal(draw, null, 'An already expired metric must not redraw again');
handlers.get('snmp_metrics')({map_id: 1, interfaces: [
    {interface_id: 1, metrics: {state: 'up', utilization: 90, observed_at: now}},
]});
runFrame();
assert.equal(edge.style('line-color'), 'rgb(220,38,38)');
labels.value='traffic';labels.dispatchEvent(new Event('change'));runFrame();
assert.equal(edge.style('label'),`${before.label}\nNo data`,'Unavailable counters are shown as missing, not zero');
handlers.get('snmp_metrics')({map_id:1,interfaces:[{interface_id:1,metrics:{state:'up',utilization:12,rx_bps:12e6,tx_bps:84e6,observed_at:now}}]});runFrame();
assert.equal(edge.style('label'),`${before.label}\nTX 84 Mbps · RX 12 Mbps`);
assert.equal(JSON.parse(preferences.get('linkvision:link-utilization:7:1')).labels,'traffic');
assert.equal(labels.style.width,'calc(7ch + 34px)','Traffic mode gets room for TX/RX and the dropdown arrow');
const graphFont=parseFloat(edge.style('font-size'));
assert.equal(graphFont,before.font_size,'Monitoring preserves the configured label size');
cy.zoom(.2);runFrame();
assert.equal(parseFloat(edge.style('font-size')),graphFont,'Zoom does not rewrite the graph font size');
assert.ok(Math.abs(parseFloat(edge.style('font-size'))*cy.zoom()-graphFont*.2)<1e-6,'Traffic scales naturally with the map');
await new Promise(resolve=>setTimeout(resolve,180));
assert.equal(draw,null,'There is no delayed font resize after zoom stops');
handlers.get('snmp_metrics')({map_id:1,interfaces:[{interface_id:1,metrics:{state:'up',utilization:12,rx_bps:12e6,tx_bps:84e6,observed_at:now}}]});runFrame();
assert.equal(parseFloat(edge.style('font-size')),graphFont,'A metrics update cannot resize the label at another zoom');
cy.zoom(zoom);runFrame();
assert.equal(edge.style('text-wrap'),'wrap','The traffic caption is a separate line on the edge');
edge.emit({type:'mouseover',originalEvent:{clientX:100,clientY:100}});
assert.ok(tooltip.textContent.includes('TX / RX relative to: Spine'));
assert.ok(tooltip.textContent.includes('Statistics source: Spine · Ethernet1'));
edge.addClass('lv-html-link-label');
let styleEvents = 0;
const onStyle = () => styleEvents++;
edge.on('style',onStyle);
handlers.get('snmp_metrics')({map_id:1,interfaces:[{interface_id:1,metrics:{state:'up',utilization:12,rx_bps:24e6,tx_bps:84e6,observed_at:now}}]});runFrame();
assert.equal(getSnmpEdgeView(edge).rx_bps,24e6,'Traffic-only updates reach the HTML layer');
assert.equal(styleEvents,0,'Traffic-only updates do not invalidate Cytoscape');
handlers.get('snmp_metrics')({map_id:1,interfaces:[{interface_id:1,metrics:{state:'up',utilization:92,rx_bps:24e6,tx_bps:84e6,observed_at:now}}]});runFrame();
assert.equal(styleEvents,1,'A change in color invalidates the style once');
edge.off('style',onStyle);
edge.removeClass('lv-html-link-label');
edge.emit({type:'mouseover',originalEvent:{clientX:100,clientY:100}});
const canvasTooltip = tooltip.textContent;
const attributes = new Map();
const anchor = {
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: name => attributes.delete(name),
    getBoundingClientRect: () => ({left:760, top:550, bottom:570}),
};
cy.emit('linklabel:show', [edge, anchor]);
assert.equal(tooltip.textContent, canvasTooltip, 'The same tooltip serves the edge and its HTML label');
assert.equal(attributes.get('aria-describedby'), tooltip.id);
assert.equal(tooltip.style.left, '632px');
assert.equal(tooltip.style.top, '358px');
edge.emit('mouseout');
assert.equal(tooltip.hidden, false, 'A canvas mouseout must not dismiss the label tooltip');
cy.emit('linklabel:hide', [anchor]);
assert.equal(tooltip.hidden, true);
assert.equal(attributes.has('aria-describedby'), false);
handlers.get('snmp_metrics')({map_id:1,interfaces:[{interface_id:1,metrics:{state:'down',rx_bps:12e6,tx_bps:84e6,observed_at:now}}]});runFrame();
assert.equal(edge.style('label'),`${before.label}\nDOWN`,'A down port never retains its old traffic label');
now+=181;expire();runFrame();
assert.equal(edge.style('label'),`${before.label}\nNo data`,'Expired traffic must disappear');
assert.deepEqual(edge.data(),before,'Live captions never change topology data or manual geometry');
assert.equal(changes,0);
assert.deepEqual(cy.pan(),pan);assert.equal(cy.zoom(),zoom);
dispose();
assert.equal(edge.style('label'),before.label,'Disabling restores the original port label');
assert.equal(edge.style('text-wrap'),'none');
assert.equal(edge.style('line-color'), 'rgb(18,52,86)');
assert.equal(JSON.parse(preferences.get('linkvision:link-utilization:7:1')).enabled,true,'Cleanup must not overwrite the user preference');
labels.value='percent';
const restoredDispose=initLinkUtilization(cy,1);
await new Promise(resolve=>setImmediate(resolve));runFrame();
assert.equal(toggle.pressed,'true','Enabled mode is restored on reload');
assert.equal(labels.value,'traffic','Caption choice is restored too');
restoredDispose();
window.currentUserId=8;
const analysis={};
const otherUserDispose=initLinkUtilization(cy,1,analysis);
await analysis.open();
runFrame();
assert.equal(analysis.read('link_1').sides[0].state,'stale');
const updated=[];
analysis.changed=ids=>updated.push([...ids]);
handlers.get('snmp_metrics')({map_id:1,interfaces:[
    {interface_id:1,metrics:{state:'up',observed_at:now,tx_bps:95e6,rx_bps:75e6}}
]});
runFrame();
assert.deepEqual(updated,[['link_1']]);
assert.equal(analysis.read('link_1').sides[0].tx_bps,95e6);
assert.equal(edge.style('label'),before.label);
assert.deepEqual(edge.data(),before);
analysis.close();
assert.equal(analysis.read('link_1').sides,undefined);
assert.equal(toggle.pressed,'false','Preferences belong to a user and map');
otherUserDispose();
window.currentUserId=7;
const otherMapDispose=initLinkUtilization(cy,2);
assert.equal(toggle.pressed,'false','Enabling one map does not enable another map');
otherMapDispose();
snapshot.links=[];snapshot.interfaces=[];
const emptyDispose=initLinkUtilization(cy,1);
await new Promise(resolve=>setImmediate(resolve));runFrame();
assert.ok(controls.linkUtilizationStatus.textContent.includes('No links have SNMP monitoring enabled'),'An empty response is explained rather than silently ignored');
toggle.dispatchEvent(new Event('click'));
assert.equal(JSON.parse(preferences.get('linkvision:link-utilization:7:1')).enabled,false,'Explicit disabling is saved');
cy.emit('linklabel:show', [edge, anchor]);
assert.equal(tooltip.hidden, false);
assert.ok(tooltip.textContent.includes('Spine'));
assert.ok(!tooltip.textContent.includes('Statistics source'), 'Unmonitored links show only their endpoints');
emptyDispose();
assert.equal(attributes.has('aria-describedby'), false, 'Cleanup removes the tooltip association');
cy.container = originalContainer;
cy.destroy();
console.log('SNMP utilization thresholds, stale data, reverse direction, themes and appearance restoration passed');
