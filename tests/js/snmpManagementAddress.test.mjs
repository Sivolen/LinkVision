import assert from 'node:assert/strict';
import { managementAddressOptions, createManagementAddressField } from '../../static/js/src/snmpManagementAddress.js';
import { profileChanges } from '../../static/js/src/snmpScheduleForm.js';
const t=(ru,en)=>en;
assert.deepEqual(managementAddressOptions(['192.0.2.1','2001:db8::1','192.0.2.1'],t).map(row=>row.value),['','192.0.2.1','2001:db8::1','__custom__']);
assert.ok(managementAddressOptions([],t)[0].label.includes('Primary'));
class Element {
    constructor(tag){this.tagName=tag;this.children=[];this.options=[];this.handlers={};this.dataset={};this.value='';}
    append(...children){this.children.push(...children);}
    add(option){this.options.push(option);}
    setAttribute(){}
    addEventListener(name,fn){this.handlers[name]=fn;}
    focus(){this.focused=true;}
}
globalThis.document={createElement:tag=>new Element(tag)};
globalThis.Option=class {constructor(label,value){this.label=label;this.value=value;}};
const {element,input}=createManagementAddressField('2001:db8::1',['192.0.2.1','2001:db8::1'],t);
const select=element.children[1];
assert.equal(select.value,'2001:db8::1');assert.equal(input.hidden,true);
select.value='__custom__';select.handlers.change();
assert.equal(input.hidden,false);assert.equal(input.focused,true);
input.value='192.0.2.99';input.handlers.input();
assert.deepEqual(profileChanges([select,input]),{options:{management_ip:'192.0.2.99'},secrets:{}});
select.value='';select.handlers.change();
assert.deepEqual(profileChanges([select,input]),{options:{management_ip:''},secrets:{}});
const other=createManagementAddressField('192.0.2.99',['192.0.2.1'],t);
assert.equal(other.input.hidden,false);assert.equal(other.input.value,'192.0.2.99');
assert.deepEqual(profileChanges([
    {name:'community',value:'',dataset:{}},
    {name:'clear_community',checked:false},
    {name:'auth_password',value:'hidden',disabled:true},
    {name:'port',type:'number',value:'161',dataset:{inherited:'true'}},
]),{options:{},secrets:{}},'Blank secrets and untouched inherited settings must be preserved');
assert.deepEqual(profileChanges([{name:'community',value:'changed'},{name:'clear_community',checked:true}]).secrets,{community:null},'Deletion must be explicit');
console.log('Management address: existing IPv4/IPv6, primary/custom choices; credential preservation and explicit deletion');
