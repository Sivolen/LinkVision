import assert from 'node:assert/strict';
import {createScheduleFields, createAlertFields, ALERT_KEYS, settingValue, SCHEDULE_KEYS, GLOBAL_ONLY_KEYS} from '../../static/js/src/snmpScheduleForm.js';

class Element {
    children=[];
    append(...items){this.children.push(...items);}
    add(option){this.children.push(option);}
}
globalThis.document={createElement:()=>new Element()};
globalThis.Option=class {constructor(text,value){this.text=text;this.value=value;}};
const defaults={interface_refresh_enabled:false,interface_refresh:86400,reconciliation_enabled:false,reconciliation_interval:86400,reconciliation_map_ids:[],reconciliation_device_ids:[]};
const targets={maps:[{id:7,name:'<Core>'}],devices:[{id:9,map_id:7,name:'Switch'}]};
for(const language of ['ru','en']){
    const root=createScheduleFields({defaults,options:{reconciliation_map_ids:[7]}},targets,(ru,en)=>language==='en'?en:ru);
    const inputs=root.children.slice(2).map(label=>label.children[0]);
    assert.equal(inputs.length,6);
    assert.deepEqual(inputs.map(input=>input.name),[...SCHEDULE_KEYS]);
    assert.equal(inputs[0].checked,false,'Automatic polling is opt-in');
    assert.equal(inputs[2].checked,false,'Automatic discovery is opt-in');
    assert.equal(inputs[4].multiple,true);
    assert.equal(inputs[4].children[0].selected,true,'Restore the stored scope');
    assert.equal(inputs[4].children[0].text,'<Core>','Names use text, never HTML');
    assert.equal(inputs[5].children[0].text,'<Core> / Switch');
    inputs[4].selectedOptions=inputs[4].children.filter(option=>option.selected);
    assert.deepEqual(settingValue(inputs[4]),[7],'Scope IDs must be JSON numbers');
    inputs[4].selectedOptions=[];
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
