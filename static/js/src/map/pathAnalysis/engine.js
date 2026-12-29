import {direction, describe} from './snapshot.js';

const fields = {speed:'speed', free:'free', load:'load', cost:'weight'};
const stop = Symbol('budget');

function linkScore(e, mode) {
    const value=e[fields[mode]];
    if (value==null || e.uncertain) return Infinity;
    return mode==='load' || mode==='cost' ? value : -value;
}

function score(steps, mode) {
    if (steps.some(e=>e.uncertain)) return Infinity;
    if (!fields[mode]) return steps.length;
    const values = steps.map(e=>e[fields[mode]]);
    if (values.includes(null)) return Infinity;
    if (mode==='cost') return values.reduce((sum,n)=>sum+n,0);
    return mode==='load' ? Math.max(...values) : -Math.min(...values);
}

function compare(a,b,mode) {
    return score(a,mode)-score(b,mode) || a.length-b.length;
}

function allowed(e,o) {
    if ((o.down && e.failed) || (o.stale && e.stale)) return false;
    if (o.strict && (e.uncertain || e[fields[o.mode]]===null)) return false;
    if (o.mode==='cost' && !(Number.isFinite(e.weight) && e.weight>=0)) return false;
    return !(o.minimum && e.speed!=null && e.speed<o.minimum)
        && !(o.maximum!=null && e.load!=null && e.load>o.maximum);
}

// The threshold search below reduces each bottleneck objective to reachability.
// BFS at the best feasible threshold also minimizes hops, including after a Yen spur.
function searchGraph(nodes, edges, o, check) {
    const blocked = new Set(o.excludeNodes);
    const omitted = new Set(o.excludeEdges);
    const adj = new Map();
    for (const n of nodes) if (!blocked.has(n.id) && !(o.icmp && n.problem)) adj.set(n.id,[]);
    const levels = new Set();
    for (const edge of edges) {
        if (edge.source===edge.target) continue;
        if (!adj.has(edge.source) || !adj.has(edge.target) || omitted.has(edge.id)) continue;
        for (const from of [edge.source,edge.target]) {
            const e = direction(edge,from);
            e.uncertain = Boolean((o.minimum && e.speed==null) || (o.maximum!=null && e.load==null));
            if (!allowed(e,o)) continue;
            adj.get(from).push(e);
            if (fields[o.mode] && e[fields[o.mode]]!=null) levels.add(linkScore(e,o.mode));
        }
    }
    for (const list of adj.values()) list.sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
    const limit = Math.min(o.maxHops || adj.size,adj.size-1);
    const thresholds = [...levels].sort((a,b)=>a-b);
    const via = o.via || [];

    function best(prefix=[], excluded=new Set()) {
        const start = prefix.at(-1)?.to ?? o.start;
        const banned = new Set(prefix.map(e=>e.from));
        const budget = limit-prefix.length;
        const pending = via.filter(id=>!banned.has(id) && id!==start);
        function run(threshold, known) {
            const usable = e=>!banned.has(e.to) && !(e.from===start && excluded.has(e.id))
                && (!known || (!e.uncertain && (!fields[o.mode] || linkScore(e,o.mode)<=threshold)));
            if (pending.length || (o.mode==='cost' && budget<adj.size-1)) {
                return constrained(start, o.end, pending, budget, adj, usable, o.mode, check);
            }
            if (o.mode==='cost') return dijkstra(start,o.end,adj,usable,check);
            const queue = [start], previous = new Map([[start,null]]);
            for (let i=0; i<queue.length; i++) {
                check();
                const u = queue[i];
                for (const e of adj.get(u)) {
                    if (previous.has(e.to) || !usable(e)) continue;
                    previous.set(e.to,e);
                    if (e.to===o.end) {
                        const path = unwind(previous,o.end);
                        return path.length<=budget ? path : null;
                    }
                    queue.push(e.to);
                }
            }
            return null;
        }
        if (budget<1) return null;
        let suffix;
        if (score(prefix,o.mode)!==Infinity) {
            if (['speed','free','load'].includes(o.mode)) {
                let low=0, high=thresholds.length;
                const base=score(prefix,o.mode);
                while (low<high) {
                    const mid=Math.floor((low+high)/2);
                    const candidate=run(Math.max(base,thresholds[mid]),true);
                    if (candidate) {
                        suffix=candidate;
                        high=mid;
                    } else low=mid+1;
                }
            } else suffix=run(Infinity,true);
        }
        if (!suffix && !o.strict) suffix=run(Infinity,false);
        return suffix ? prefix.concat(suffix) : null;
    }
    return {adj,best,limit};
}

function unwind(previous,v) {
    const result=[];
    while (previous.get(v)) {
        const edge=previous.get(v);
        result.push(edge);
        v=edge.from;
    }
    return result.reverse();
}

function dijkstra(start,end,adj,usable,check) {
    const distance=new Map([[start,0]]), previous=new Map(), settled=new Set();
    while (true) {
        check();
        let next, min=Infinity;
        for (const [id,value] of distance) {
            if (!settled.has(id) && value<min) { next=id; min=value; }
        }
        if (next===undefined) return null;
        if (next===end) return unwind(previous,end);
        settled.add(next);
        for (const edge of adj.get(next)) {
            if (!usable(edge) || min+edge.weight >= (distance.get(edge.to) ?? Infinity)) continue;
            previous.set(edge.to,edge);
            distance.set(edge.to,min+edge.weight);
        }
    }
}

// Ordered waypoints require tracking the visited set. Reverse distances prune
// prefixes that cannot fit the remaining depth even without the loop constraint.
function constrained(start,end,via,limit,adj,usable,mode,check) {
    const back=new Map([...adj.keys()].map(id=>[id,[]]));
    for (const edges of adj.values()) for (const e of edges) if (usable(e)) back.get(e.to).push(e.from);
    const targets=[...via,end];
    const distances=targets.map(target=>{
        const queue=[target], d=new Map([[target,0]]);
        for (let i=0;i<queue.length;i++) {
            check();
            for (const v of back.get(queue[i]) || []) if (!d.has(v)) {
                d.set(v,d.get(queue[i])+1);
                queue.push(v);
            }
        }
        return d;
    });
    const tail=targets.map(()=>0);
    for (let i=targets.length-2;i>=0;i--) tail[i]=tail[i+1]+(distances[i+1].get(targets[i]) ?? Infinity);
    const used=new Set([start]), path=[];
    let answer=null;
    function visit(id,index,depth) {
        check();
        if (id===targets[index]) index++;
        if (id===end) {
            if (index===targets.length && (!answer || compare(path,answer,mode)<0)) answer=path.slice();
            return;
        }
        if (path.length+tail[index]+(distances[index].get(id) ?? Infinity)>depth) return;
        for (const e of adj.get(id) || []) {
            if (used.has(e.to) || !usable(e)) continue;
            used.add(e.to);
            path.push(e);
            visit(e.to,index,depth);
            path.pop();
            used.delete(e.to);
            if (answer && mode!=='cost') break;
        }
    }
    if (mode==='cost') visit(start,0,limit);
    else for (let depth=(distances[0].get(start) ?? Infinity)+tail[0];depth<=limit && !answer;depth++) visit(start,0,depth);
    return answer;
}

function* yen(best,mode,check) {
    const accepted=[], candidates=new Map();
    let path=best();
    while (path) {
        yield path;
        accepted.push(path);
        const matches=accepted.slice();
        for (let i=0;i<path.length;i++) {
            check();
            const blocked=new Set(matches.map(p=>p[i].id));
            const next=best(path.slice(0,i),blocked);
            if (next) candidates.set(JSON.stringify(next.map(e=>e.id)),next);
            for (let j=matches.length-1;j>=0;j--) if (matches[j][i].id!==path[i].id) matches.splice(j,1);
        }
        path=null;
        for (const p of candidates.values()) if (!path || compare(p,path,mode)<0) path=p;
        if (path) candidates.delete(JSON.stringify(path.map(e=>e.id)));
    }
}

// One capacity gate per physical ID, shared by both directions. Residual
// reverse arcs let a later augmentation reroute an earlier path.
function flow(adj,o,k,check,save) {
    const input=new Map(), output=new Map(), gates=new Map();
    function arc(u,v,capacity,step) {
        const a={to:v,capacity,step,original:true}, b={to:u,capacity:0};
        a.reverse=b;
        b.reverse=a;
        u.push(a);
        v.push(b);
    }
    for (const id of adj.keys()) {
        const entry=[], exit=[];
        input.set(id,entry);
        output.set(id,exit);
        arc(entry,exit,o.mode==='node' && id!==o.start && id!==o.end ? 1 : k);
    }
    for (const list of adj.values()) for (const e of list) {
        if (!gates.has(e.id)) {
            const left=[],right=[];
            arc(left,right,1);
            gates.set(e.id,{left,right});
        }
        const gate=gates.get(e.id);
        arc(output.get(e.from),gate.left,1,e);
        arc(gate.right,input.get(e.to),1);
    }
    const start=output.get(o.start), end=input.get(o.end);
    function walk(residual) {
        const queue=[start], prev=new Map([[start,null]]);
        for (let i=0;i<queue.length;i++) {
            check();
            for (const a of queue[i]) {
                if (prev.has(a.to) || !(residual ? a.capacity : a.used)) continue;
                prev.set(a.to,a);
                if (a.to===end) {
                    const result=[];
                    for (let v=end;v!==start;) {
                        const step=prev.get(v);
                        result.push(step);
                        v=step.reverse.to;
                    }
                    return result.reverse();
                }
                queue.push(a.to);
            }
        }
        return null;
    }
    const resources=[...input.values(),...output.values(),...[...gates.values()].flatMap(g=>[g.left,g.right])];
    for (let i=1;i<=k;i++) {
        const augment=walk(true);
        if (!augment) break;
        for (const a of augment) {
            a.capacity--;
            a.reverse.capacity++;
        }
        for (const list of resources) for (const a of list) a.used=a.original && a.reverse.capacity;
        const paths=[];
        for (let j=0;j<i;j++) {
            const route=walk(false);
            for (const a of route) a.used--;
            paths.push(route.flatMap(a=>a.step ? [a.step] : []));
        }
        save(paths);
    }
}

// A hop bound is not preserved by residual rerouting. Combine bounded Yen
// candidates exactly, stopping at K or the common computation budget.
function boundedSets(paths,o,k,check,save) {
    const candidates=[];
    for (const path of paths) {
        const keys=path.flatMap(e=>o.mode==='node' && e.to!==o.end ? [e.id,'node:'+e.to] : [e.id]);
        function extend(i,chosen,used) {
            check();
            if (chosen.length>=k) return;
            if (chosen.length>=1) save(chosen);
            for (let j=i;j<candidates.length;j++) {
                check();
                const p=candidates[j];
                if (!p.keys.some(id=>used.has(id))) extend(j+1,[...chosen,p.path],new Set([...used,...p.keys]));
            }
        }
        extend(0,[path],new Set(keys));
        candidates.push({keys,path});
    }
}

export function analyze({nodes,edges,options:o}, clock=()=>performance.now()) {
    const start=clock(), deadline=start+Math.min(5000,o.timeout ?? 2100);
    const k=Number.isInteger(o.k) ? Math.max(1,Math.min(10,o.k)) : 3;
    const byId=new Map(nodes.map(n=>[n.id,n]));
    const required=[o.start,...(o.via || []),o.end];
    if (new Set(required).size!==required.length || required.some(id=>!byId.has(id))) throw Error('endpoints');
    const independent=['edge','node'].includes(o.mode);
    let result=[], incomplete=false;
    const check=()=>{ if (clock()>=deadline) throw stop; };
    function save(paths) {
        if (paths.length>result.length) result=paths;
        if (result.length>=k) throw stop;
    }
    try {
        check();
        const {adj,best,limit}=searchGraph(nodes,edges,o,check);
        check();
        if (required.every(id=>adj.has(id))) {
            if (independent && !o.via?.length && limit===adj.size-1) flow(adj,o,k,check,save);
            else if (independent) {
                if (o.mode==='node' && o.via?.length) {
                    const one=best();
                    if (one) save([one]);
                } else boundedSets(yen(best,o.mode,check),o,k,check,save);
            } else for (const path of yen(best,o.mode,check)) save([...result,path]);
        }
    } catch (err) {
        if (err!==stop) throw err;
        incomplete=result.length<k;
    }
    return {paths:result.map(steps=>({...describe(steps,byId),reason:o.mode,cost:Number.isFinite(score(steps,o.mode)) ?
        Math.abs(score(steps,o.mode)) : null})),incomplete,elapsed:clock()-start};
}
