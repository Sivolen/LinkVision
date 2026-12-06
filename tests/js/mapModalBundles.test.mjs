import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { reloadMapWithViewportRestore } from '../../static/js/src/modal/mapIntegration.js';

const window = {};
const document = {
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
};
const context = createContext({ window, document, console, setTimeout, clearTimeout });
const loadBundle = name => {
    const file = new URL(`../../static/js/dist/${name}.min.js`, import.meta.url);
    runInContext(readFileSync(file, 'utf8'), context, { filename: file.pathname });
};

loadBundle('map');
const handlers = ['setMode', 'startLinkMode', 'resetLinkMode', 'withViewportRestore'];
const original = handlers.map(name => window[name]);
original.forEach(handler => assert.equal(typeof handler, 'function'));
loadBundle('modal');
handlers.forEach((name, index) => {
    assert.equal(window[name], original[index], `modal bundle replaced ${name}`);
});

const calls = [];
globalThis.window = {
    reloadMapElements: async () => {
        await Promise.resolve();
        calls.push('reload');
    },
    withViewportRestore: async callback => {
        calls.push('save viewport');
        await callback();
        calls.push('restore viewport');
    },
};
try {
    await reloadMapWithViewportRestore();
    assert.deepEqual(calls, ['save viewport', 'reload', 'restore viewport']);
} finally {
    delete globalThis.window;
}
console.log('Map and modal bundles preserve map handlers and share viewport restoration');

// Viewer templates deliberately omit edit/delete buttons. Statistics must
// still open through the real compiled modal bundle without a null dereference.
let statisticsOpened=0;
const ids=new Map();
document.getElementById=id=>{
    if(id==='linkDeleteBtn' || id==='saveLinkBtn')return null;
    if(!ids.has(id))ids.set(id,{value:'',checked:false,style:{},dataset:{}});
    return ids.get(id);
};
const viewerFields=[{disabled:false}];
document.querySelectorAll=()=>viewerFields;
document.documentElement={lang:'en'};
context.bootstrap={Modal:class {show(){statisticsOpened++;}}};
window.canEditMap=false;
window.dragLocked=false;
const edgeData={id:'link_9',source:'1',target:'2',srcIface:'E1',tgtIface:'E2',label:'E1 ↔ E2'};
window.openLinkSnmpStatistics({data:key=>key?edgeData[key]:edgeData});
assert.equal(statisticsOpened,1,'A viewer must be able to open link statistics');
assert.equal(ids.get('linkModal').dataset.viewOnly,'true');
assert.equal(ids.get('linkSnmpSection').open,true);
assert.equal(viewerFields[0].disabled,true,'Link properties must remain read-only');
window.canEditMap=true;window.dragLocked=true;
window.openLinkSnmpStatistics({data:key=>key?edgeData[key]:edgeData});
assert.equal(statisticsOpened,2,'A locked-map owner can view statistics');
assert.equal(viewerFields[0].disabled,true);
console.log('Viewer and locked-map SNMP statistics open without missing edit controls');
