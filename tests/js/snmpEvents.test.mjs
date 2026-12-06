import assert from 'node:assert/strict';
import {eventDescription,initSnmpEvents} from '../../static/js/src/map/snmpEvents.js';
class Element extends EventTarget{
    children=[];dataset={};hidden=false;disabled=false;textContent='';
    append(...items){this.children.push(...items);}
    replaceChildren(){this.children=[];}
    querySelector(key){return this.controls?.[key] || null;}
}
const controls=Object.fromEntries(['list','status','refresh','older','note'].map(key=>[`[data-events-${key}]`,new Element()]));
const root=Object.assign(new Element(),{controls}),title=new Element(),badge=new Element(),caption=new Element();
const open=Object.assign(new Element(),{controls:{'[data-snmp-events-badge]':badge,'[data-snmp-events-menu]':caption}});
globalThis.document={documentElement:{lang:'en'},getElementById:id=>({snmpEventsModal:root,snmpEventsOpen:open,snmpEventsTitle:title})[id],createElement:()=>new Element()};
const listeners=new Map();
globalThis.window={socket:{on:(name,fn)=>listeners.set(name,fn),off:(name)=>listeners.delete(name)},bootstrap:{Modal:{getOrCreateInstance:()=>({show(){},hide(){}})}}};
const requests=[];
globalThis.fetch=(url,options)=>new Promise(resolve=>requests.push({url,options,resolve}));
const reply=async(request,body)=>{request.resolve({ok:true,json:async()=>body});for(let i=0;i<8;i++)await Promise.resolve();};
const event={id:2,device_id:1,device_name:'<script>Switch</script>',interface_name:'eth0',kind:'utilization',state:'critical',details:{utilization:90.345},created_at:1700000000,severity:'critical'};
assert.match(eventDescription(event,(ru,en)=>en),/90.3%/);
assert.match(eventDescription({...event,kind:'availability',state:'unreachable'},(ru,en)=>en),/^SNMP unreachable$/);
assert.match(eventDescription({...event,kind:'availability',state:'available'},(ru,en)=>ru),/снова доступен/);
const cleanup=initSnmpEvents({},7);
open.dispatchEvent(new Event('click'));assert.equal(requests.length,1);
await reply(requests[0],{events:[event],next_before:2});
assert.equal(controls['[data-events-list]'].children[0].children[0].textContent,'<script>Switch</script> · eth0','Names must be plain text');
assert.equal(controls['[data-events-older]'].hidden,false);
controls['[data-events-older]'].dispatchEvent(new Event('click'));
assert.match(requests[1].url,/before=2/);
await reply(requests[1],{events:[{...event,id:1}],next_before:null});
assert.equal(controls['[data-events-list]'].children.length,1,'Pagination replaces rows rather than growing the DOM');
listeners.get('snmp_events_updated')({map_id:8,latest_id:5,count:4});assert.equal(badge.hidden,true);
listeners.get('snmp_events_updated')({map_id:7,latest_id:5,count:4});assert.equal(badge.textContent,'4');
assert.equal(requests.length,2,'A signal must not replace the older page being read');
listeners.get('snmp_events_updated')({map_id:7,latest_id:5,count:4});assert.equal(badge.textContent,'4','Duplicate socket signals are ignored');
controls['[data-events-refresh]'].dispatchEvent(new Event('click'));
root.dispatchEvent(new Event('hidden.bs.modal'));
await reply(requests[2],{events:[event],next_before:null});
assert.equal(controls['[data-events-list]'].children[0].dataset.eventId,'1','A closed view ignores late replies');
open.dispatchEvent(new Event('click'));
requests[3].resolve({redirected:true,status:200});for(let i=0;i<8;i++)await Promise.resolve();
assert.match(controls['[data-events-status]'].textContent,/Session expired/,'Expired sessions must not show a JSON parser error');
cleanup();assert.equal(listeners.size,0);
open.dispatchEvent(new Event('click'));assert.equal(requests.length,4,'Cleanup removes UI listeners');
console.log('SNMP events: RU/EN, escaping, bounded pagination, isolation, races, deduplication and cleanup passed');
