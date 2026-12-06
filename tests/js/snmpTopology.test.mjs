import assert from 'node:assert/strict';
class Element extends EventTarget{
    children=[];hidden=false;disabled=false;textContent='';classList={add(){}};
    append(...items){this.children.push(...items);}
    replaceChildren(){this.children=[];}
    querySelector(key){return this.controls?.[key] || null;}
}
const confirm=new Element(),summary=new Element(),title=new Element(),dialog=new Element();
const modal=Object.assign(new Element(),{controls:{'[data-discovery-confirm]':confirm,'[data-discovery-summary]':summary,'.modal-title':title,'.modal-dialog':dialog}});
const deviceModal=new Element(),status=new Element();
const handlers=new Map(),forms=[],shows=[];
globalThis.document=Object.assign(new EventTarget(),{documentElement:{lang:'en'},getElementById:id=>id==='deviceModal'?deviceModal:null,querySelector:()=>null,createElement:()=>new Element()});
globalThis.window={socket:{on:(name,fn)=>handlers.set(name,fn),off:name=>handlers.delete(name)},
    bootstrap:{Modal:{getOrCreateInstance:root=>({show(){shows.push(root);},hide(){root.dispatchEvent(new Event('hidden.bs.modal'));}})}},
    openDeviceModal:(node,options)=>{assert.equal(node,null);forms.push(options);}};
globalThis.localStorage={getItem:()=>null};
const requests=[];
globalThis.fetch=(url,options)=>new Promise(resolve=>requests.push({url,options,resolve}));
const reply=async(request,body)=>{request.resolve({ok:true,json:async()=>body});for(let i=0;i<8;i++)await Promise.resolve();};
const {discoveryIdentity,createTopologyFlow}=await import('../../static/js/src/map/discoveryTopology.js');
const row=(index,mac)=>({key:String(index),system_name:'Leaf',chassis_type:4,chassis_id:mac,management_ips:[],local_port:`p${index}`,remote_port:`p${index}`,target_device_id:null});
const job={token:'fixture',neighbors:[row(0,'00:11:22:33:44:55'),row(1,'001122334455'),row(2,'00:11:22:33:44:66')]};
assert.equal(discoveryIdentity(job.neighbors[0]),discoveryIdentity(job.neighbors[1]));
assert.notEqual(discoveryIdentity({...row(1,''),chassis_type:7}),discoveryIdentity({...row(2,''),chassis_type:7}),'Names alone must not combine devices');
let changes=0;
const flow=createTopologyFlow(1,modal,status,()=>changes++);
await flow.start(9,job,[{index:0},{index:1},{index:2}]);
assert.equal(forms.length,1);assert.equal(requests.length,0,'Opening the wizard must not mutate topology');
assert.equal(forms[0].initialData.monitoring_enabled,false);
const draft=(name)=>({name,ips:[],type_id:1,group_id:null,font_size:null,quality_profile_id:null,monitoring_enabled:false,discovery:{create_link:true,layer_ids:[7]}});
await forms[0].onDraft(draft('First'),()=>true);
assert.equal(forms.length,2,'Parallel ports on one chassis share one device form');
const pending=forms[1].onDraft(draft('Second'),()=>true);
assert.equal(requests.length,1);assert.ok(requests[0].url.endsWith('/preview'));
const submitted=JSON.parse(requests[0].options.body);
assert.equal(submitted.selections[0].device.name,'First');assert.equal(submitted.selections[1].device.name,'First');
await reply(requests[0],{summary:{devices:2,links:3,existing_devices:0,existing_links:0,ambiguous:0,monitored_interfaces:0},review:'checked'});await pending;
assert.equal(shows.at(-1),modal);assert.equal(requests.length,1,'A summary must require a separate confirmation');
confirm.dispatchEvent(new Event('click'));assert.equal(requests.length,2);
assert.ok(requests[1].url.endsWith('/confirm'));
assert.equal(JSON.parse(requests[1].options.body).review,'checked');
await reply(requests[1],{devices:[],links:[],request_id:submitted.request_id});
assert.equal(changes,1);
await flow.start(9,job,[{index:0}]);
const canceled=forms.at(-1).onDraft(draft('Canceled'),()=>true);
flow.cancel();const shown=shows.length;
await reply(requests[2],{summary:{},review:'late'});await canceled;
assert.equal(shows.length,shown,'Late previews must not reopen a canceled workflow');
flow.cleanup();assert.equal(handlers.size,0);

const updates=createTopologyFlow(1,modal,status,()=>changes++);
const oldForms=forms.length;
const updatePreview=updates.start(9,{token:'update',neighbors:[{...job.neighbors[0],target_device_id:2}]},[{index:0,target_device_id:2,update_link_id:99,rebind_snmp:true}]);
assert.equal(forms.length,oldForms,'Updating ports must not open a new device form');
const updateRequest=JSON.parse(requests[3].options.body);
assert.deepEqual(updateRequest.selections,[{index:0,target_device_id:2,update_link_id:99,rebind_snmp:true}]);
console.log('Topology batches: grouped forms, no pre-confirm writes, explicit review, races and cleanup passed');

await reply(requests[3],{summary:{devices:0,links:0,existing_devices:1,existing_links:0,ambiguous:0,monitored_interfaces:0,updated_links:1,detached_bindings:1,rebound_bindings:0},review:'update-checked',updates:[{id:99,before:{source_device_id:2,target_device_id:9,source_interface:'old-remote',target_interface:'old-local'},after:{source_interface:'remote-new',target_interface:'local-new'},bindings:[{side:'source',old_name:'old-remote',enabled:true,action:'detach'}]}]});
await updatePreview;
assert.equal(title.textContent,'Update connections');
assert.equal(confirm.textContent,'Apply');
assert.ok(summary.children.some(row=>row.textContent?.includes('#99: old-local ↔ old-remote → local-new ↔ remote-new')));
assert.ok(summary.children.some(row=>row.textContent?.includes('Remote port: Detach from this connection')));
confirm.dispatchEvent(new Event('click'));
assert.equal(JSON.parse(requests[4].options.body).review,'update-checked');
await reply(requests[4],{devices:[],links:[],updated_links:[],request_id:updateRequest.request_id});
updates.cleanup();assert.equal(handlers.size,0);
console.log('Topology reconciliation: explicit connection, transfer choice, old/new ports, reverse direction and review passed');
