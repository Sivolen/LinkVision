import assert from 'node:assert/strict';
import { initLinkSnmp } from '../../static/js/src/modal/snmpLink.js';
const dataKey = attribute => attribute.replace(/^data-/,'').replace(/-([a-z])/g,(_match,letter)=>letter.toUpperCase());
class Element extends EventTarget {
    constructor(tag='div'){super();this.tag=tag;this.children=[];this.dataset={};this.value='';this.options=[];this.disabled=false;this.checked=false;this.style={};}
    setAttribute(name,value){if(name.startsWith('data-'))this.dataset[dataKey(name)]=value;}
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=[...items];if(this.tag==='select')this.options=[...items];}
    add(option){this.options.push(option);}
    click(){if(!this.disabled)this.dispatchEvent(new Event('click'));}
    get selectedOptions(){return this.options.filter(option=>option.value===this.value);}
    querySelectorAll(selector){
        const selectors=selector.split(',');
        return this.children.filter(child=>child instanceof Element).flatMap(child=>[
            ...(selectors.some(s=>s===child.tag || (s.startsWith('[data-') && dataKey(s.slice(1,-1)) in child.dataset))?[child]:[]),
            ...child.querySelectorAll(selector),
        ]);
    }
    querySelector(selector){
        if(this.controls?.[selector])return this.controls[selector];
        return this.querySelectorAll(selector)[0] || new Element();
    }
}
const modal=new Element(), root=new Element(), endpoints=new Element(), status=new Element();
const access=new Element(), accessText=new Element(), filters=new Element();
const period=new Element('select');period.value='24';
const type=new Element('select');type.value='traffic';
root.controls={'[data-snmp-endpoints]':endpoints,'[data-snmp-status]':status,'[data-snmp-charts]':new Element(),
    '[data-snmp-period]':period,'[data-snmp-chart-type]':type,'[data-snmp-access]':access,
    '[data-snmp-access-text]':accessText,'[data-snmp-history-filters]':filters,
    '[data-snmp-history-status]':new Element(),'[data-snmp-autosave]':new Element()};
const generalTab=new Element('button'), monitoringTab=new Element('button');
let selectedTab=null;
root.classList={contains:()=>selectedTab===monitoringTab};
globalThis.bootstrap={Tab:{getOrCreateInstance:tab=>({show(){selectedTab=tab;tab.dispatchEvent(new Event('shown.bs.tab'));}})}};
const ids={linkGeneralTab:generalTab,linkMonitoringTab:monitoringTab,linkModal:modal,linkSnmpSection:root,link_id:{value:'link_1'},link_source:{value:'1'},link_target:{value:'2'}};
globalThis.document={documentElement:{lang:'en'},getElementById:id=>ids[id],querySelector:()=>null,
    createElement:tag=>new Element(tag),createTextNode:text=>({textContent:text})};
globalThis.Option=class {constructor(text,value){this.textContent=text;this.value=value;}};
globalThis.window=Object.assign(new EventTarget(),{canEditMap:true,dragLocked:false});
let scheduled=null;globalThis.setTimeout=callback=>{scheduled=callback;return 1;};globalThis.clearTimeout=()=>{};
let stored={},writes=0,fail=false,operational='up',historyQueries=0;
globalThis.fetch=async (url,options={})=>{
    let body;
    if(options.method==='PUT'){
        writes++;
        if(fail)return {ok:false,json:async()=>({error:'Save failed'})};
        stored=JSON.parse(options.body);body={endpoints:stored};
    }else if(url.includes('/history?')){historyQueries++;body={points:[],segments:[],aggregated:false};}
    else if(url.includes('/devices/'))body={interfaces:[{id:url.includes('/1/')?11:22,name:'Ethernet1',active:true,details:{}}]};
    else body={endpoints:Object.fromEntries(Object.entries(stored).map(([key,value])=>[key,{...value,metrics:{state:operational}}]))};
    return {ok:true,json:async()=>body};
};
const settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
initLinkSnmp();modal.dispatchEvent(new Event('show.bs.modal'));await settle();
assert.equal(selectedTab,generalTab,'Editing starts with link properties');
let side=endpoints.querySelectorAll('[data-side]')[0];
assert.equal(side.querySelector('input').disabled,true,'An interface is required before monitoring');
assert.equal(side.querySelector('[data-snmp-details]').hidden,true,'Unbound ports do not render empty metric rows');
side.querySelector('select').value='11';side.querySelector('select').dispatchEvent(new Event('change'));await settle();
const toggle=side.querySelector('input');assert.equal(toggle.disabled,false);
toggle.checked=true;toggle.dispatchEvent(new Event('change'));await settle();
assert.equal(stored.source.enabled,true,'Toggle must save without the separate monitoring button');
assert.equal(stored.source.interface_id,11);
modal.dispatchEvent(new Event('hidden.bs.modal'));modal.dispatchEvent(new Event('show.bs.modal'));await settle();
side=endpoints.querySelectorAll('[data-side]')[0];assert.equal(side.querySelector('input').checked,true);
bootstrap.Tab.getOrCreateInstance(monitoringTab).show();
bootstrap.Tab.getOrCreateInstance(generalTab).show();
assert.equal(side.querySelector('input').checked,true,'Switching tabs preserves monitoring settings');
bootstrap.Tab.getOrCreateInstance(monitoringTab).show();type.value='states';type.dispatchEvent(new Event('change'));await settle();
const beforeTransition=historyQueries;operational='down';scheduled();await settle();
assert.ok(historyQueries>beforeTransition,'UP/DOWN changes refresh the visible state history');
const unchanged=historyQueries;scheduled();await settle();
assert.equal(historyQueries,unchanged,'Unchanged states do not repeatedly query history');
fail=true;side.querySelector('input').checked=false;side.querySelector('input').dispatchEvent(new Event('change'));await settle();
assert.equal(side.querySelector('input').checked,true,'Failed save restores the last persisted checkbox state');
assert.equal(status.textContent,'Save failed');assert.ok(writes>=3);
modal.dispatchEvent(new Event('hidden.bs.modal'));
window.dragLocked=true;
modal.dataset.viewOnly='true';modal.dispatchEvent(new Event('show.bs.modal'));await settle();
assert.equal(selectedTab,monitoringTab,'Statistics opens directly on monitoring');
assert.equal(access.hidden,false);
assert.match(accessText.textContent,/map is locked.*unlock the map/);
side=endpoints.querySelectorAll('[data-side]')[0];
assert.equal(side.querySelector('[data-snmp-binding-controls]').hidden,true);
assert.equal(side.querySelector('[data-snmp-bound-port]').textContent,'Ethernet1');
assert.equal(filters.hidden,false,'History for a bound interface is available on a locked map');
const beforeFilter=historyQueries;
period.value='1';period.dispatchEvent(new Event('change'));await settle();
assert.ok(historyQueries>beforeFilter,'Read-only history filters still query the API');
window.dragLocked=false;window.canEditMap=false;
window.dispatchEvent(new Event('linkvision:edit-permission-changed'));
assert.match(accessText.textContent,/requires map edit access/);
modal.dispatchEvent(new Event('hidden.bs.modal'));
ids.link_id.value='';modal.dispatchEvent(new Event('show.bs.modal'));await settle();
assert.equal(monitoringTab.hidden,true,'New links have no monitoring tab until created');
assert.equal(selectedTab,generalTab);
console.log('Link monitoring: required interface, autosave, reload and failed-save rollback passed');
