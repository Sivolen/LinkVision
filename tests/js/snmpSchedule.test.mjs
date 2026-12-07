import assert from 'node:assert/strict';
import {createScheduleFields, createAlertFields, ALERT_KEYS, filterDeviceOptions, profileChanges, settingValue, SCHEDULE_KEYS, GLOBAL_ONLY_KEYS} from '../../static/js/src/snmpScheduleForm.js';

class Element {
    children=[];
    listeners={};
    classList={add(){}};
    setAttribute(name,value){this[name]=value;}
    addEventListener(name,fn){this.listeners[name]=fn;}
    get options(){return this.children;}
    get selectedOptions(){return this.children.filter(option=>option.selected);}
    append(...items){this.children.push(...items);}
    add(option){this.children.push(option);}
}
globalThis.document={createElement:()=>new Element()};
globalThis.Option=class {constructor(text,value){this.text=text;this.value=value;}};
const defaults={interface_refresh_enabled:false,interface_refresh:86400,reconciliation_enabled:false,reconciliation_interval:86400,reconciliation_map_ids:[],reconciliation_device_ids:[]};
const targets={maps:[{id:7,name:'<Core>'}],devices:[{id:9,map_id:7,name:'Switch'}]};
for(const language of ['ru','en']){
    const root=createScheduleFields({defaults,options:{reconciliation_map_ids:[7]}},targets,(ru,en)=>language==='en'?en:ru);
    const inputs=root.children.slice(2).map(label=>label.children.find(child=>child.name));
    assert.equal(inputs.length,6);
    assert.deepEqual(inputs.map(input=>input.name),[...SCHEDULE_KEYS]);
    assert.equal(inputs[0].checked,false,'Automatic polling is opt-in');
    assert.equal(inputs[2].checked,false,'Automatic discovery is opt-in');
    assert.equal(inputs[4].multiple,true);
    assert.equal(inputs[4].children[0].selected,true,'Restore the stored scope');
    assert.equal(inputs[4].children[0].text,'<Core>','Names use text, never HTML');
    assert.equal(inputs[5].children[0].text,'<Core> / Switch');
    assert.deepEqual(settingValue(inputs[4]),[7],'Scope IDs must be JSON numbers');
    inputs[4].children.forEach(option=>option.selected=false);
    assert.deepEqual(settingValue(inputs[4]),[],'Allow clearing scope without stale IDs');
}
assert.deepEqual(settingValue({name:'allowed_networks',value:' 192.0.2.0/24, ,198.51.100.0/24 '}),['192.0.2.0/24','198.51.100.0/24']);
assert.equal(settingValue({type:'checkbox',checked:false}),false);
assert.equal(settingValue({type:'number',value:'300'}),300);
assert.ok(GLOBAL_ONLY_KEYS.has('reconciliation_map_ids'));
assert.ok(!GLOBAL_ONLY_KEYS.has('interface_refresh'),'Per-device refresh interval remains supported');
console.log('SNMP scheduling: opt-in, RU/EN fields, stored scope, safe names and typed requests passed');

const alerts=createAlertFields({defaults:{notifications_enabled:true,alert_samples:2,alert_min_seconds:60,alert_unreachable_seconds:180,alert_hysteresis:5},options:{}},(ru,en)=>en);
const alertFields=alerts.children.slice(2).map(label=>label.children[0]);
assert.deepEqual(alertFields.map(input=>input.name),[...ALERT_KEYS]);
assert.equal(alertFields[0].checked,true);
assert.equal(alertFields[1].min,'1');assert.equal(alertFields[1].max,'20');
assert.equal(settingValue(alertFields[2]),60);
for(const key of ALERT_KEYS)assert.ok(GLOBAL_ONLY_KEYS.has(key),'Notification policy belongs to administrators');

const searchRoot=createScheduleFields(
    {defaults,options:{reconciliation_device_ids:[9]}},
    {maps:[{id:7,name:'Core'},{id:8,name:'Branch'}],devices:[{id:9,map_id:7,name:'Spine-01'},{id:10,map_id:8,name:'Leaf-02'}]},
    (ru,en)=>en,
);
const deviceField=searchRoot.children.at(-1);
const deviceSelect=deviceField.children.find(child=>child.name==='reconciliation_device_ids');
const search=deviceField.children.find(child=>child.type==='search');
assert.equal(filterDeviceOptions(deviceSelect,'BRANCH leaf'),1,'Search matches map and device name without case sensitivity');
assert.equal(deviceSelect.options[0].hidden,true);
assert.equal(deviceSelect.options[0].selected,true,'Filtering must retain hidden selections');
assert.deepEqual(profileChanges([search,deviceSelect]).options,{reconciliation_device_ids:[9]},'Search text is not a setting and hidden selections are saved');
assert.equal(filterDeviceOptions(deviceSelect,'missing'),0);
assert.deepEqual(settingValue(deviceSelect),[9]);
assert.equal(filterDeviceOptions(deviceSelect,'  '),2,'Clearing search restores every device');
let prevented=false;
search.listeners.keydown({key:'Enter',preventDefault(){prevented=true;}});
assert.ok(prevented,'Enter in search must not submit SNMP settings');
console.log('SNMP device search: names, maps, hidden selections, empty results and Enter safety passed');
