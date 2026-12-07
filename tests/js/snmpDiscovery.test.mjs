import assert from 'node:assert/strict';

class Element extends EventTarget {
    constructor(tag='div') {super();this.tag=tag;this.children=[];this.dataset={};this.hidden=false;this.value='';this.classList={add(){},toggle(){}};}
    append(...items) {this.children.push(...items);}
    add(item) {this.children.push(item);}
    replaceChildren(...items) {this.children=[...items];}
    setAttribute() {}
    querySelector(selector) {return this.controls?.[selector] || null;}
    querySelectorAll() {return [];}
}
const controls=Object.fromEntries(['[data-discovery-results]','[role="status"]','[data-discovery-start]','[data-discovery-cancel]','[data-discovery-create]'].map(key=>[key,new Element()]));
const root=Object.assign(new Element(),{controls});
const modal=Object.assign(new Element(),{controls:{'[data-discovery-confirm]':new Element(),'[data-discovery-summary]':new Element()}});
globalThis.document=Object.assign(new EventTarget(),{
    documentElement:{lang:'en'},
    getElementById:id=>id==='inspectorDiscovery'?root:id==='discoveryConfirmModal'?modal:null,
    querySelector:()=>null,
    querySelectorAll:()=>[],
    createElement:tag=>new Element(tag),
});
const listeners=new Map();
const socket={on:(name,fn)=>{listeners.set(name,fn);},off:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}};
globalThis.window=Object.assign(new EventTarget(),{canEditMap:true,socket});
globalThis.localStorage={getItem:()=>null};
globalThis.Option=class {};
globalThis.CustomEvent ??= class extends Event {constructor(type,options){super(type);this.detail=options.detail;}};
const requests=[];
globalThis.fetch=(url,options)=>new Promise(resolve=>requests.push({url,options,resolve}));
const reply=async(request,body)=>{
    request.resolve({ok:true,json:async()=>body});
    for(let i=0;i<6;i++)await Promise.resolve();
};
const all=element=>[element,...element.children.flatMap(child=>child instanceof Element?all(child):[])];
const row={system_name:'Leaf',chassis_id:'001122334455',management_ips:['192.0.2.2'],local_port:'p1',remote_port:'p2',protocols:['LLDP'],status:'new_link',link_ids:[],related_link_ids:[],target_device_id:2};
const body=ignored=>({status:'complete',token:'fixture',neighbors:[{...row,ignored}],unconfirmed_links:[{id:7,local_port:'old1',remote_port:'old2'}]});
const {initNeighborDiscovery}=await import('../../static/js/src/map/neighborDiscovery.js');
const cleanup=initNeighborDiscovery(1);
document.dispatchEvent(new CustomEvent('linkvision:inspector-device',{detail:{id:1}}));
assert.equal(requests.length,1);
listeners.get('snmp_discovery_updated')({map_id:2,device_id:1});
assert.equal(requests.length,1,'Another map must not trigger a request');
listeners.get('snmp_discovery_updated')({map_id:1,device_id:1});
await reply(requests[1],body(true));
await reply(requests[0],body(false));
assert.equal(controls['[data-discovery-create]'].hidden,true,'Old responses must not restore ignored results');
assert.ok(controls['[data-discovery-results]'].children.some(el=>el.className==='discovery-summary small'),'Discovery counts use the theme-aware summary style');
const restore=all(controls['[data-discovery-results]']).find(el=>el.textContent==='Restore result');
assert.ok(restore,'Ignored results remain recoverable');
assert.ok(!all(controls['[data-discovery-results]']).some(el=>el.textContent?.startsWith('#7')),'Manual links must not be repeated in discovery results');
restore.dispatchEvent(new Event('click'));
assert.equal(requests[2].options.method,'PUT');
assert.equal(JSON.parse(requests[2].options.body).ignored,false);
await reply(requests[2],{ignored:false});
await reply(requests[3],body(false));
assert.equal(controls['[data-discovery-create]'].hidden,false);
assert.ok(all(controls['[data-discovery-results]']).some(el=>el.textContent==='Create link'),'New discoveries offer an individual create action');
listeners.get('connect')();
const count=controls['[data-discovery-results]'].children.length;
cleanup();
await reply(requests[4],body(true));
assert.equal(controls['[data-discovery-results]'].children.length,count,'Disposed requests must not modify the panel');
assert.equal(listeners.size,0,'Map cleanup must remove Socket.IO listeners');
document.dispatchEvent(new CustomEvent('linkvision:inspector-device',{detail:{id:2}}));
assert.equal(requests.length,5,'Cleanup must remove the inspector event handler');
let prefill;
window.openDeviceModal=(node,options)=>{assert.equal(node,null);prefill=options;};
const cleanupCreation=initNeighborDiscovery(1);
document.dispatchEvent(new CustomEvent('linkvision:inspector-device',{detail:{id:9}}));
await reply(requests[5],{...body(false),neighbors:[{...row,target_device_id:null,candidates:[],ignored:false}]});
const addDevice=all(controls['[data-discovery-results]']).find(el=>el.textContent==='Create device…');
assert.ok(addDevice);
addDevice.dispatchEvent(new Event('click'));
assert.deepEqual(prefill.discovery,{device_id:9,token:'fixture',index:0});
assert.equal(prefill.initialData.name,'Leaf');
assert.deepEqual(prefill.initialData.ips,['192.0.2.2']);
assert.equal(prefill.initialData.monitoring_enabled,false,'Monitoring needs explicit confirmation');
assert.equal(requests.length,6,'Opening the form must not create topology');
cleanupCreation();
console.log('SNMP discovery request races, map isolation, ignore/restore and listener cleanup passed');

const manualButton=new Element('button');
const badges=new Set();
const card={dataset:{linkId:'7'},classList:{toggle(name,on){if(on)badges.add(name);else badges.delete(name);}},
    querySelector(selector){
        if(selector==='.snmp-neighbor-open')return manualButton;
        if(selector==='[data-discovery-badge]')return {remove(){manualButton.replaceChildren();}};
        return null;
    }};
const originalGet=document.getElementById;
document.getElementById=id=>id==='inspectorNeighbors'?{querySelectorAll:()=>[card]}:originalGet(id);
const stopReconciliation=initNeighborDiscovery(1);
document.dispatchEvent(new CustomEvent('linkvision:inspector-device',{detail:{id:1}}));
await reply(requests.at(-1),body(false));
assert.equal(manualButton.children.length,0,'Missing LLDP/CDP data must not mark the manual link as unconfirmed');
listeners.get('snmp_discovery_updated')({map_id:1,device_id:1});
await reply(requests.at(-1),{...body(false),unconfirmed_links:[],neighbors:[{...row,status:'confirmed',link_ids:[7]}]});
assert.ok(badges.has('snmp-link-confirmed'));
assert.equal(manualButton.children.at(-1).textContent,'Link confirmed by LLDP/CDP');
assert.ok(all(controls['[data-discovery-results]']).some(el=>el.dataset.result===''),'All discovered neighbors remain visible below the existing links');
assert.ok(!all(controls['[data-discovery-results]']).some(el=>el.textContent==='Create link'),'A confirmed neighbor must not offer duplicate creation');
assert.ok(!all(controls['[data-discovery-results]']).some(el=>el.textContent==='Ignore'),'Confirmed neighbors have no ignore action');
const matchedGroup=controls['[data-discovery-results]'].children.find(el=>el.className==='discovery-confirmed');
assert.ok(matchedGroup && !matchedGroup.open,'Confirmed observations are collapsed by default');
listeners.get('snmp_discovery_updated')({map_id:1,device_id:1});
await reply(requests.at(-1),{...body(false),neighbors:[]});
assert.equal(controls['[role="status"]'].textContent,'No LLDP/CDP data for comparison');
assert.ok(!badges.has('snmp-link-confirmed'));
assert.ok(!badges.has('snmp-link-discrepancy'),'Missing neighbor data must remain a neutral state');
assert.equal(manualButton.children.length,0,'Missing LLDP/CDP data must not mark the manual link as unconfirmed');
listeners.get('snmp_discovery_updated')({map_id:1,device_id:1});
await reply(requests.at(-1),{...body(false),status:'running',unavailable_protocols:['LLDP'],error:'Old failure'});
assert.equal(controls['[role="status"]'].textContent,'Discovering neighbors…','A running job must not display errors from the previous result');
assert.equal(controls['[data-discovery-results]'].children.length,0);
listeners.get('snmp_discovery_updated')({map_id:1,device_id:1});
await reply(requests.at(-1),{...body(false),neighbors:[{...row,related_link_ids:[7],reversed_port_link_ids:[7],
    related_links:[{id:7,local_port:'p2',remote_port:'p1'}]}]});
assert.equal(manualButton.children.at(-1).textContent,'Ports assigned to opposite devices');
assert.ok(all(controls['[data-discovery-results]']).some(el=>el.textContent==='Correct port assignments'));
stopReconciliation();

const stopSuggested=initNeighborDiscovery(1);
document.dispatchEvent(new CustomEvent('linkvision:inspector-device',{detail:{id:1}}));
await reply(requests.at(-1),{...body(false),neighbors:[{...row,status:'needs_matching',target_device_id:null,
    management_ips:[],candidates:[{id:2,name:'Leaf',ips:['192.0.2.2']}]}]});
const suggestedItems=all(controls['[data-discovery-results]']);
assert.equal(suggestedItems.find(element=>element.dataset.targetDevice==='').value,'2');
assert.ok(suggestedItems.some(element=>element.textContent?.includes('LLDP did not advertise a management address')));
assert.ok(suggestedItems.some(element=>element.textContent?.includes('Device on the map: Leaf · 192.0.2.2')));
stopSuggested();
