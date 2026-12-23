import assert from 'node:assert/strict';
import { initSnmpSettings } from '../../static/js/src/snmpSettings.js';
class Element extends EventTarget {
    constructor(tag='div'){super();this.tagName=tag.toUpperCase();this.children=[];this.dataset={};this.value='';this.checked=false;this.disabled=false;this.classList={add(){},toggle(){}};this.elements={};this.attributes={};}
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=[...items];}
    setAttribute(key,value){this.attributes[key]=value;}
    querySelector(selector){return this.controls?.[selector] || null;}
    querySelectorAll(){return [];}
    contains(){return false;}
}
const section=new Element(),form=new Element('form'),fields=new Element(),list=new Element(),search=new Element('input'),submit=new Element('button'),output=new Element();
const searchLabel=new Element(),help=new Element(),count=new Element(),refresh=new Element('button');
section.tagName='DETAILS';section.open=false;
section.dataset={snmpScope:'device',deviceId:'1'};
section.controls={'form':form,'output':output,'.snmp-fields':fields,'.snmp-interface-list':list,'[data-snmp-interface-search]':search,'[data-snmp-interface-search-label]':searchLabel,'#snmpInventoryHelp':help,'[data-snmp-interface-count]':count,'.snmp-interfaces':refresh};
form.controls={'[type="submit"]':submit};
const root={querySelectorAll:()=>[section]};
globalThis.window={};
globalThis.document={documentElement:{lang:'ru'},querySelector:()=>null,createElement:tag=>new Element(tag),createTextNode:text=>({textContent:text})};
let enabled=false,fail=false,canEdit=true,profileDenied=false,profileRequests=0,writes=0,inventory=[];
const rows=()=>[
    {id:1,name:'100GE1/0/1',description:'physical',mac:'',details:{alias:'uplink',speed_bps:100e9},active:true,monitoring_enabled:enabled,metrics:{state:'disabled'}},
    {id:2,name:'Eth-Trunk1',description:'aggregate',mac:'',details:{lag:{is_aggregate:true,member_ids:[1]}},active:true,monitoring_enabled:false,metrics:{state:'disabled'}},
];
globalThis.fetch=async (url,options={})=>{
    if(options.method==='PUT'){writes++;
        if(fail)return {ok:false,json:async()=>({error:'Не удалось сохранить настройки.'})};
        enabled=JSON.parse(options.body).enabled;
        return {ok:true,json:async()=>({})};
    }
    if(url.endsWith('/interfaces'))return {ok:true,json:async()=>({interfaces:inventory,can_edit:canEdit})};
    profileRequests++;
    if(profileDenied)return {ok:false,json:async()=>({error:'Доступ запрещён'})};
    return {ok:true,json:async()=>({defaults:{},options:{},configured_secrets:[]})};
};
const settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
initSnmpSettings(root);section.dispatchEvent(new Event('snmp-device-changed'));await settle();
assert.equal(profileRequests,0,'Collapsed SNMP settings do not load configuration');
section.open=true;section.dispatchEvent(new Event('toggle'));await settle();
assert.equal(search.hidden,true,'Empty inventory has no search field');
assert.equal(searchLabel.hidden,true);assert.equal(help.hidden,true);assert.equal(count.hidden,true);
inventory=rows();section.dispatchEvent(new Event('snmp-device-changed'));await settle();
assert.equal(search.hidden,false);assert.equal(help.hidden,false);
assert.equal(list.children.length,2);
const loadedProfileRequests=profileRequests, existingFields=fields.children[0];
section.open=false;section.dispatchEvent(new Event('toggle'));
section.open=true;section.dispatchEvent(new Event('toggle'));await settle();
assert.equal(profileRequests,loadedProfileRequests,'Reopening the settings does not overwrite unsaved profile fields');
assert.equal(fields.children[0],existingFields);
assert.equal(list.children[0].children[0].children[0].textContent,'Eth-Trunk1 · LAG','Aggregates are shown first');
search.value='uplink';search.dispatchEvent(new Event('input'));
assert.equal(list.children.length,1,'Search includes the port alias');
const checkbox=()=>list.children[0].children[0].children[3].children[0];
assert.equal(list.children[0].children[0].children[3].children[1].textContent,'Мониторинг интерфейса');
checkbox().checked=true;checkbox().dispatchEvent(new Event('change'));await settle();
assert.equal(enabled,true);
search.value='100GE';search.dispatchEvent(new Event('input'));
assert.equal(checkbox().checked,true,'Search repaint preserves a successfully saved selection');
fail=true;checkbox().checked=false;checkbox().dispatchEvent(new Event('change'));await settle();
assert.equal(checkbox().checked,true,'Failed save restores the persisted selection');
search.dispatchEvent(new Event('input'));
assert.equal(checkbox().checked,true);
assert.equal(output.textContent,'Не удалось сохранить настройки.');
const beforeLock=profileRequests;canEdit=false;profileDenied=true;
section.dispatchEvent(new Event('snmp-device-changed'));await settle();
assert.equal(profileRequests,beforeLock,'Viewing cached ports on a locked map does not request protected configuration');
assert.equal(list.children.length,2,'Interfaces remain visible when configuration editing is denied');
assert.equal(form.hidden,true);assert.equal(refresh.disabled,true);
assert.equal(checkbox().disabled,true,'Port monitoring is read-only on a locked map');
const previousWrites=writes;checkbox().dispatchEvent(new Event('change'));await settle();
assert.equal(writes,previousWrites,'Read-only controls never submit monitoring changes');
canEdit=true;section.dispatchEvent(new Event('snmp-device-changed'));await settle();
assert.equal(list.children.length,2,'An independent profile failure cannot hide successfully fetched ports');
assert.equal(output.textContent,'Доступ запрещён');
inventory=[];section.dispatchEvent(new Event('snmp-device-changed'));await settle();
assert.equal(search.hidden,true);assert.equal(help.hidden,true);assert.equal(count.hidden,true);
console.log('Interface inventory: labelled monitoring, alias search, aggregate ordering and persisted selection passed');
