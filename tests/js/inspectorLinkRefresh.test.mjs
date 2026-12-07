import assert from 'node:assert/strict';
import cytoscape from '../../static/js/cytoscape.min.js';
class Element extends EventTarget {
    constructor(tag='div'){super();this.tag=tag;this.children=[];this.dataset={};this.hidden=false;this.style={};this.parentElement={dataset:{}};this.classList={add(){},remove(){},toggle(){}};}
    append(...items){for(const item of items){this.children.push(item);if(item instanceof Element)item.parentElement=this;}}
    appendChild(item){this.append(item);}
    replaceChildren(...items){this.children=[];this.append(...items);}
    setAttribute(){} getAttribute(){return null;}
    querySelectorAll(){return [];}
    querySelector(selector){
        const match=selector.match(/data-link-id="([^"]+)"/);
        if(match)return this.children.find(child=>child.dataset.linkId===match[1]) || null;
        return null;
    }
}
const omitted=new Set(['inspectorSettingsForm','inspectorEditIps','inspectorAddIp','inspectorHistoryPagination','inspectorHistoryPrev','inspectorHistoryNext','inspectorHistoryPage']);
const fields=new Map();
globalThis.document=Object.assign(new EventTarget(),{documentElement:{lang:'en'},
    getElementById(id){if(omitted.has(id))return null;if(!fields.has(id))fields.set(id,new Element());return fields.get(id);},
    querySelector:()=>null,querySelectorAll:()=>[],createElement:tag=>new Element(tag)});
globalThis.window=Object.assign(new EventTarget(),{canEditMap:true,currentMode:'pan'});
const cy=cytoscape({headless:true,elements:[{data:{id:'1',name:'Source'}},{data:{id:'2',name:'Target'}},{data:{id:'3'}},
    {data:{id:'link_1',source:'1',target:'2',srcIface:'old',tgtIface:'remote'}}]});
window.cy=cy;
let local='old',requests=0,historyRequests=0,historyItems=[];
globalThis.fetch=async url=>{if(url.includes('/history?')){historyRequests++;return {ok:true,json:async()=>({items:historyItems,page:1,pages:1})};}requests++;return {ok:true,json:async()=>({name:'Source',ips:[],quality_history:{items:[]},history:{items:[]},
    neighbors:[{link_id:1,device_id:2,device_name:'Target',interface:local,neighbor_interface:'remote'}]})};};
const settle=()=>new Promise(resolve=>setTimeout(resolve,150));
const { initDeviceInspector }=await import('../../static/js/src/map/deviceInspector.js');
const cleanup=initDeviceInspector(cy);
window.dispatchEvent(new CustomEvent('linkvision:inspect-device',{detail:{node:cy.getElementById('1'),tab:'links'}}));
await settle();
const panel=document.getElementById('inspectorNeighbors');
assert.equal(panel.children[0]?.dataset.localPort,'old','Initial links must render');
assert.equal(historyRequests,1);
const historyBox=document.getElementById('inspectorHistory');
historyItems=[{old_status:'up',new_status:'down',timestamp:'2026-12-07T10:00:00'}];
cy.getElementById('1').data('status','down');await settle();
assert.equal(historyRequests,2,'Availability changes refresh history without reopening');
assert.equal(historyBox.children.length,1);
cy.getElementById('1').data('quality_latency_ms',12);await settle();
assert.equal(historyRequests,2,'Quality-only changes must not reload availability history');
const viewport={pan:cy.pan(),zoom:cy.zoom()};
let refreshed=0;document.addEventListener('linkvision:inspector-topology-changed',()=>refreshed++);
local='corrected';cy.getElementById('link_1').data('srcIface',local);
await settle();
assert.equal(panel.children[0]?.dataset.localPort,'corrected','Open card updates after saved edge data changes');
assert.equal(refreshed,1,'Discovery reconciliation is refreshed too');
const count=requests;cy.getElementById('link_1').data('color','#123456');await settle();
assert.equal(requests,count,'Appearance changes do not reload device details');
assert.deepEqual({pan:cy.pan(),zoom:cy.zoom()},viewport);
cleanup();cy.getElementById('1').data('status','up');cy.getElementById('link_1').data('srcIface','after-close');await settle();
assert.equal(requests,count,'Disposed inspector removes edge listeners');
assert.equal(historyRequests,2,'Closed inspector has no pending history refresh');
cy.destroy();
console.log('Inspector links: saved ports refresh live, reconciliation, appearance filtering and cleanup passed');
