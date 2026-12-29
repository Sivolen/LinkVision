import {revealPath} from '../visibility.js';
import {withTemporaryPanning} from '../modes.js';
import {setTemporaryViewport} from '../viewport.js';

import {accents} from './styles.js';

export function overlay(cy) {
    let painted=new Map(), focus, visible=cy.collection(), revealed=new Set();
    function restore(el,item) {
        el.removeClass(item.classes);
        el.removeScratch('_paColor');
    }
    function paint(paths,selected,options) {
        const next=new Map();
        function mark(id,color,extra='') {
            const item=next.get(id);
            if (item) {
                item.shared=true;
                item.flags.add('pa-common');
                if (extra) item.flags.add(extra);
                return;
            }
            const el=cy.getElementById(id);
            if (el.length) next.set(id,{el,color,flags:new Set(['pa-route',extra])});
        }
        for (const i of selected) {
            const path=paths[i], color=accents[i];
            path.devices.forEach((n,index)=>mark(n.id,color,index===0 ? 'pa-start' :
                index===path.hops ? 'pa-end' : ''));
            for (const step of path.steps) {
                mark(step.id,color,step.forward ? 'pa-forward' : 'pa-back');
            }
        }
        visible=cy.collection([...next.values()].map(item=>item.el));
        const joined=visible.nodes().ancestors();
        const revealIds=new Set([...next.keys(),...joined.map(n=>n.id())]);
        if (options.dim && selected.size) cy.elements().forEach(el=>{
            if (!revealIds.has(el.id()) && !el.data('isGroup') && !el.data('isShape')) {
                next.set(el.id(),{el,flags:new Set(['pa-dim'])});
            }
        });
        cy.batch(()=>{
            for (const [id,item] of painted) if (!next.has(id)) restore(item.el,item);
            for (const [id,item] of next) {
                const old=painted.get(id);
                if ((options.emphasis==='shared' && !item.shared) || (options.emphasis==='unique' && item.shared)) {
                    item.flags.delete('pa-route');
                    item.flags.delete('pa-common');
                    item.flags.delete('pa-forward');
                    item.flags.delete('pa-back');
                }
                if (old && item.flags.has('pa-route')) {
                    for (const flag of ['pa-limit','pa-trouble']) if (old.flags.has(flag)) item.flags.add(flag);
                }
                item.classes=[...item.flags].filter(Boolean).join(' ');
                if (old?.classes===item.classes && old.color===item.color && old.el[0]===item.el[0]) continue;
                if (old) restore(old.el,old);
                if (item.color) item.el.scratch('_paColor',item.color);
                if (item.classes) item.el.addClass(item.classes);
            }
            painted=next;
            refresh(paths,selected,options.limits);
        });
        const shown=options.reveal ? revealIds : new Set();
        if (shown.size!==revealed.size || [...shown].some(id=>!revealed.has(id))) {
            revealed=shown;
            revealPath(shown);
        }
        return visible.some(el=>!el.visible());
    }
    // Monitoring can change extremes on other links of the same path.
    function refresh(paths,selected,limits) {
        const flags=new Map();
        for (const index of selected) {
            const path=paths[index];
            const pins=new Set(limits ? Object.values(path.bottlenecks).flat() : []);
            for (const step of path.steps) {
                const item=painted.get(step.id);
                if (!item?.flags.has('pa-route')) continue;
                if (!flags.has(item)) flags.set(item,new Set());
                if (step.problem) flags.get(item).add('pa-trouble');
                if (pins.has(step.id)) flags.get(item).add('pa-limit');
            }
        }
        cy.batch(()=>{
            for (const [item,current] of flags) {
                for (const name of ['pa-limit','pa-trouble']) {
                    if (current.has(name)===item.flags.has(name)) continue;
                    item.el.toggleClass(name,current.has(name));
                    if (current.has(name)) item.flags.add(name);
                    else item.flags.delete(name);
                }
                item.classes=[...item.flags].filter(Boolean).join(' ');
            }
        });
    }
    function center(id,panel) {
        const elements=id ? cy.getElementById(id) : visible;
        if (!elements.length || !elements.every(el=>el.visible())) return false;
        focus?.removeClass('pa-focus');
        focus=id ? elements : null;
        focus?.addClass('pa-focus');
        const box=elements.boundingBox({includeLabels:false});
        const bottom=panel.offsetWidth>cy.width()*.8;
        const width=bottom ? cy.width() : Math.max(120,cy.width()-panel.offsetWidth-28);
        const height=bottom ? Math.max(100,cy.height()-panel.offsetHeight-16) : cy.height();
        const zoom=Math.max(cy.minZoom(),Math.min(cy.maxZoom(),(width-56)/box.w,(height-56)/box.h,id ? Math.max(1,cy.zoom()) : 1.5));
        setTemporaryViewport(true);
        try {
            withTemporaryPanning(cy,()=>cy.viewport({zoom,pan:{
                x:width/2-(box.x1+box.x2)/2*zoom,y:height/2-(box.y1+box.y2)/2*zoom
            }}));
        } finally { setTemporaryViewport(false); }
        return true;
    }
    function clear() {
        focus?.removeClass('pa-focus');
        focus=null;
        paint([],new Set(),{});
    }
    return {paint,refresh,center,clear};
}
