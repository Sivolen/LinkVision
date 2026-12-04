import assert from 'node:assert/strict';
const handlers=new Map();
globalThis.window={__mapLoadedOnce:false,addEventListener:(key,fn)=>handlers.set(key,fn),removeEventListener:key=>handlers.delete(key)};
let badge;
let onMenuClick;
const root={
    set innerHTML(html) { this.html=html; badge={hidden:true}; },
    get innerHTML() { return this.html; },
    querySelector:()=>badge,
    addEventListener(name, fn) { if (name==='click') onMenuClick=fn; },
    removeEventListener() { onMenuClick=null; }
};
const toggle={title:'',setAttribute(){},querySelector:()=>({textContent:''}),classList:{toggle(){}}};
globalThis.document={documentElement:{getAttribute:()=> 'light'},querySelector:()=>null,getElementById:id=>id==='savedViewsPanel'?root:id==='savedViewsToggle'?toggle:null};
let camera={zoom:1,pan:{x:0,y:0}};
let onViewport;
const canvas={dataset:{}};
const cy={container:()=>canvas,zoom:()=>camera.zoom,pan:()=>camera.pan,minZoom:()=>.1,maxZoom:()=>5,panningEnabled:()=>true,
    on(name, fn) { assert.equal(name,'viewport'); onViewport=fn; },
    off(name, fn) { assert.equal(name,'viewport'); assert.equal(fn,onViewport); onViewport=null; },
    viewport(value) { camera=value; onViewport?.(); }
};
const view={id:1,name:'Default Core',zoom:.8,pan_x:60,pan_y:40,visible_layer_ids:[],is_shared:false,can_edit:true};
globalThis.fetch=async url=>({ok:true,headers:{get:()=> 'application/json'},json:async()=>url.endsWith('/views')?{views:[view],default_view_id:1,can_share:true}:view});
const {initSavedViews}=await import('../../static/js/src/map/savedViews.js');
const cleanup=initSavedViews(cy,1,async () => {});
for(let i=0;i<3;i++)await new Promise(setImmediate);
assert.equal(camera.zoom,1,'wait for topology readiness');
handlers.get('elements:loaded')();
for(let i=0;i<3;i++)await new Promise(setImmediate);
assert.equal(camera.zoom,.8,'default must apply without requiring an optional viewport-ready event');
assert.deepEqual(camera.pan,{x:60,y:40});
assert.ok(root.innerHTML.includes('Default Core'));
assert.equal(badge.hidden,true,'the applied camera matches the bookmark');
const renderedBadge=badge;
cy.viewport({zoom:.8,pan:{x:80,y:40}});
assert.equal(badge.hidden,false,'panning marks the saved view as modified');
cy.viewport({zoom:1,pan:{x:60,y:40}});
assert.equal(badge.hidden,false,'zooming also marks the saved view as modified');
cy.viewport({zoom:.8,pan:{x:60,y:40}});
assert.equal(badge.hidden,true,'returning to the saved camera clears the mark');
assert.equal(badge,renderedBadge,'viewport changes do not rebuild the menu');
cleanup(); assert.equal(handlers.has('elements:loaded'),false);
assert.equal(onViewport,null);
console.log('Saved views initialization: default applies after elements and layer readiness, listeners cleaned');
// A reconnect may supersede the first list request before it completes.
const socketHandlers = new Map();
window.socket = {on:(key,fn)=>socketHandlers.set(key,fn),off:key=>socketHandlers.delete(key)};
window.__mapLoadedOnce=false; camera={zoom:1,pan:{x:0,y:0}};
let firstList, secondList, count=0;
const response = data => ({ok:true,headers:{get:()=> 'application/json'},json:async()=>data});
fetch=async url=> {
 if (!url.endsWith('/views')) return response(view);
 return new Promise(resolve=> { if (++count===1)firstList=resolve; else secondList=resolve; });
};
const cleanRace=initSavedViews(cy,1,async () => {});
socketHandlers.get('connect')();
firstList(response({views:[view],default_view_id:1,can_share:true}));
for(let i=0;i<3;i++)await new Promise(setImmediate);
handlers.get('elements:loaded')();
secondList(response({views:[view],default_view_id:1,can_share:true}));
for(let i=0;i<3;i++)await new Promise(setImmediate);
assert.equal(camera.zoom,.8,'latest list response must still initialize default after reconnect supersedes the first request');
cleanRace();
console.log('Saved views default survives reconnect/list-response race');

window.__mapLoadedOnce=true;
camera={zoom:1,pan:{x:0,y:0}};
fetch=async url=>response(url.endsWith('/views')?{views:[view],default_view_id:1,can_share:true}:view);
let attempts=0;
const errors=[];
globalThis.alert=message=>errors.push(message);
const cleanRetry=initSavedViews(cy,1,async () => {
    if (++attempts === 1) throw new Error('Layer request failed');
});
await new Promise(setImmediate);
assert.equal(camera.zoom,1);
assert.equal(errors.length,1);
socketHandlers.get('connect')();
await new Promise(setImmediate);
assert.equal(camera.zoom,.8,'a successful reconnect must recover from the initial layer failure');
cleanRetry();

canvas.dataset.restoreExactView='true';
const resumedCamera={zoom:1,pan:{x:100,y:0}};
camera=resumedCamera;
let viewReads=0;
fetch=async url=>{
    if (url.endsWith('/views')) return response({views:[view],default_view_id:1,can_share:true});
    viewReads++;
    return response(view);
};
const cleanResume=initSavedViews(cy,1,async () => {});
await new Promise(setImmediate);
socketHandlers.get('connect')();
await new Promise(setImmediate);
assert.deepEqual(camera,resumedCamera,'portal return must keep the explicit camera even after reconnect');
assert.equal(viewReads,0,'skip automatic application when returning through a portal');
await onMenuClick({
    target:{closest:()=>({dataset:{command:'apply',id:'1'}})},
    stopPropagation(){}
});
assert.equal(camera.zoom,view.zoom,'manual selection still works after returning');
assert.equal(viewReads,1);
cleanResume();
