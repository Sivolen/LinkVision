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
section.dataset={snmpScope:'device',deviceId:'1'};
section.controls={'form':form,'output':output,'.snmp-fields':fields,'.snmp-interface-list':list,'[data-snmp-interface-search]':search};
form.controls={'[type="submit"]':submit};
const root={querySelectorAll:()=>[section]};
globalThis.window={};
globalThis.document={documentElement:{lang:'ru'},querySelector:()=>null,createElement:tag=>new Element(tag),createTextNode:text=>({textContent:text})};
let enabled=false,fail=false;
const rows=()=>[
    {id:1,name:'100GE1/0/1',description:'physical',mac:'',details:{alias:'uplink',speed_bps:100e9},active:true,monitoring_enabled:enabled,metrics:{state:'disabled'}},
    {id:2,name:'Eth-Trunk1',description:'aggregate',mac:'',details:{lag:{is_aggregate:true,member_ids:[1]}},active:true,monitoring_enabled:false,metrics:{state:'disabled'}},
];
globalThis.fetch=async (url,options={})=>{
    if(options.method==='PUT'){
        if(fail)return {ok:false,json:async()=>({error:'Save failed'})};
        enabled=JSON.parse(options.body).enabled;
        return {ok:true,json:async()=>({})};
    }
    return {ok:true,json:async()=>url.endsWith('/interfaces')?{interfaces:rows()}:{defaults:{},options:{},configured_secrets:[]}};
};
const settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
initSnmpSettings(root);section.dispatchEvent(new Event('snmp-device-changed'));await settle();
assert.equal(list.children.length,2);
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
assert.equal(output.textContent,'Save failed');
console.log('Interface inventory: labelled monitoring, alias search, aggregate ordering and persisted selection passed');
