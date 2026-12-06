import assert from 'node:assert/strict';
class Element extends EventTarget {
    children=[];hidden=false;disabled=false;value='';
    append(...items){this.children.push(...items);}
    replaceChildren(){this.children=[];}
    querySelector(selector){return this.controls?.[selector] || null;}
}
const controls=Object.fromEntries(['scope','start','cancel','status','preview','note','progress','summary','items','scope-label'].map(key=>[`[data-batch-${key}]`,new Element()]));
controls['[data-batch-scope]'].options=[new Element(),new Element()];
const root=Object.assign(new Element(),{controls}),title=new Element();
const open=Object.assign(new Element(),{controls:{'[data-snmp-batch-menu]':new Element()}});
globalThis.document=Object.assign(new EventTarget(),{documentElement:{lang:'en'},getElementById:id=>({snmpBatchModal:root,snmpBatchOpen:open,snmpBatchTitle:title})[id] || null,querySelector:()=>null,createElement:()=>new Element()});
const listeners=new Map();
const socket={on:(name,fn)=>listeners.set(name,fn),off:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}};
globalThis.window=Object.assign(new EventTarget(),{canEditMap:true,dragLocked:false,socket,bootstrap:{Modal:{getOrCreateInstance:()=>({show(){},hide(){root.dispatchEvent(new Event('hidden.bs.modal'));}})}}});
globalThis.CustomEvent ??= class extends Event {constructor(type,options){super(type);this.detail=options.detail;}};
const node=(id,kind='',visible=true)=>({id:()=>String(id),data:key=>key===kind,visible:()=>visible,length:1});
const device=node(1),selected=[device,node(2,'isGroup'),node(3,'',false)];
const cy={nodes:selector=>selector?selected:[device],getElementById:id=>{assert.equal(id,'1');return device;},viewport(){assert.fail('Discovery must not change the viewport');}};
const requests=[];
globalThis.fetch=(url,options)=>new Promise(resolve=>requests.push({url,options,resolve}));
const reply=async(request,body)=>{request.resolve({ok:true,json:async()=>body});for(let i=0;i<8;i++)await Promise.resolve();};
const batch={id:'fixture',map_id:1,status:'queued',total:1,pending:1,processed:0,success:0,failed:0,cancelled:0,skipped:[],neighbors:0,new_links:0,new_devices:0,discrepancies:0,items:[{device_id:1,name:'Leaf',status:'queued',available:true}],can_cancel:true};
const {initSnmpBatch}=await import('../../static/js/src/map/snmpBatch.js');
const cleanup=initSnmpBatch(cy,1);
open.dispatchEvent(new Event('click'));assert.equal(requests.length,1);
assert.equal(controls['[data-batch-scope]'].value,'selected');
controls['[data-batch-start]'].dispatchEvent(new Event('click'));
assert.deepEqual(JSON.parse(requests[1].options.body),{device_ids:[1]},'Use existing visible-device selection semantics');
await reply(requests[1],batch);await reply(requests[0],{batch:null});
assert.equal(controls['[data-batch-status]'].textContent,'Queued','A late initial read must not overwrite a new batch');
assert.equal(controls['[data-batch-start]'].disabled,true);
const originalRow=controls['[data-batch-items]'].children[0];
controls['[data-batch-cancel]'].dispatchEvent(new Event('click'));
assert.equal(requests[2].options.method,'DELETE');assert.ok(requests[2].url.endsWith('/fixture'));
await reply(requests[2],{...batch,status:'cancelled',pending:0,cancelled:1,items:[{device_id:1,name:'Leaf',status:'cancelled',available:true}]});
assert.equal(controls['[data-batch-start]'].disabled,false);
assert.equal(controls['[data-batch-items]'].children[0],originalRow,'Progress updates must reuse existing rows');
root.dispatchEvent(new Event('hidden.bs.modal'));
open.dispatchEvent(new Event('click'));
await reply(requests[3],{batch:{...batch,status:'complete',success:1,processed:1,pending:0,items:[{device_id:1,name:'Leaf',status:'complete',available:true,neighbors:2}]}});
let inspected;
window.addEventListener('linkvision:inspect-device',event=>{inspected=event.detail;});
controls['[data-batch-items]'].children[0].dispatchEvent(new Event('click'));
assert.equal(inspected.node,device);assert.equal(inspected.tab,'links');
open.dispatchEvent(new Event('click'));
const before=controls['[data-batch-status]'].textContent;
cleanup();await reply(requests[4],{batch});
assert.equal(controls['[data-batch-status]'].textContent,before);
assert.equal(listeners.size,0);
open.dispatchEvent(new Event('click'));assert.equal(requests.length,5,'Cleanup must remove UI listeners');
console.log('SNMP batches: selection, explicit start, request races, cancel, reopen and cleanup passed');
