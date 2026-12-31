"""Bounded RIB/FIB analysis. A recursive lookup never changes the physical router."""
from collections import defaultdict
from time import time, monotonic
from ipaddress import ip_address, ip_network

from services.routing_repository import latest, lookup
from services.network_adapters import address,context
from models import Device,Link,NetworkSnapshot,NetworkJob


class Forwarding:
    def __init__(self,map_id,options,cancel=lambda:False):
        self.dest=address(options["destination"])
        self.start=int(options["device"])
        self.vrf=context(options.get("vrf","global"))
        self.source=options.get("source","rib")
        if self.source not in ("rib","fib"):
            raise ValueError
        self.age=min(86400*30,max(1,int(options.get("age",3600))))
        self.limit=min(32,max(1,int(options.get("branches",16))))
        self.depth=min(64,max(1,int(options.get("hops",32))))
        self.cancel=cancel
        self.deadline=monotonic()+2
        self.devices={d.id:d.name for d in Device.query.filter_by(map_id=map_id).with_entities(Device.id,Device.name)}
        if self.start not in self.devices:
            raise ValueError
        self.links=defaultdict(list)
        for link in Link.query.filter_by(map_id=map_id,enabled=True):
            a,b=link.source_device_id,link.target_device_id
            if a in self.devices and b in self.devices:
                self.links[a].append((b,link.id,link.source_interface,link.target_interface))
                self.links[b].append((a,link.id,link.target_interface,link.source_interface))
        self.owners=defaultdict(list)
        self.snapshots={}
        self.cache={}
        self.use_cache=options.get("targeted") is True
        for s in NetworkSnapshot.query.filter_by(current=True,dataset="addresses").filter(
                NetworkSnapshot.device_id.in_(self.devices)):
            if time()-s.collected<=self.age:
                for row in s.records:
                    self.owners[row["ip"]].append((s.device_id,row,s.id))
        self.output=[]
        self.limited=False
        self.work=0

    def check(self):
        self.work+=1
        if self.cancel():
            raise InterruptedError("cancelled")
        if monotonic()>self.deadline or self.work>512:
            raise InterruptedError("timeout")
        if len(self.output)>=self.limit:
            raise InterruptedError("branch_limit")

    def table(self,device,vrf,dest):
        key=(device,vrf,dest)
        if key not in self.cache:
            snap=latest(device,self.source,vrf,dest) if self.use_cache else None
            if not snap or time()-snap.collected>self.age:
                snap=latest(device,self.source,vrf)
            if not snap:
                return None,"missing"
            self.snapshots[snap.id]=dict(device=device,vrf=vrf,at=snap.collected,source=snap.source,target=snap.target)
            if time()-snap.collected>self.age:
                return None,"stale"
            rows=lookup(snap.id,dest)
            if snap.target and snap.target!=dest:
                return None,"insufficient"

            if self.source=="fib":
                rows=[row for row in rows if row["fib"] is True]
            self.cache[key]=(rows,None if rows else "insufficient" if snap.source=="snmp" or self.source=="fib" else "no_route")
        return self.cache[key]

    def resolve(self,d,vrf,dest,seen=(),chain=()):
        self.check()
        if (vrf,dest) in seen or len(seen)>=16:
            yield chain,"recursive_loop" if (vrf,dest) in seen else "depth_limit"
            return
        rows,error=self.table(d,vrf,dest)
        if error:
            yield chain,error
            return
        for row in rows:
            for hop in row["hops"] or [dict(ip=None,interface=None)]:
                self.check()
                item=dict(vrf=vrf,query=dest,hop=hop,**{k:v for k,v in row.items() if k!="hops"})
                trail=chain+(item,)
                kind=row["kind"]
                if kind=="remote" and not hop.get("ip"):
                    yield trail,"insufficient"
                elif kind in ("blackhole","reject","unreachable","local","connected"):
                    yield trail,kind
                elif hop.get("state") in ("down","inactive","failed"):
                    yield trail,"inactive"
                elif hop["ip"] and hop["vrf"] and hop["vrf"]!=vrf and not hop["recursive"]:
                    yield trail,"unknown_vrf"
                elif hop["ip"] and (hop["recursive"] or not hop["interface"]):
                    yield from self.resolve(d,hop["vrf"] or vrf,hop["ip"],seen+((vrf,dest),),trail)
                else:
                    yield trail,None if hop["ip"] else "unresolved"

    def match(self,d,vrf,ip,port):
        candidates=[]
        for other,row,sid in self.owners[ip]:
            if other==d or not row.get("vrf"):
                continue
            for peer,edge,local,remote in self.links[d]:
                if peer!=other or not port or port!=local or row.get("interface")!=remote:
                    continue
                candidates.append((peer,row["vrf"],edge,sid))
        if len(candidates)==1:
            return candidates[0],None
        if candidates or len(self.owners[ip])>1:
            return None,"ambiguous"
        return None,"unknown_neighbor"

    def walk(self,d,vrf,visited,steps):
        self.check()
        key=(d,vrf,self.dest)
        if key in visited:
            self.output.append(dict(steps=steps,status="loop",loop=visited.index(key)))
            return
        if len(visited)>=self.depth:
            self.output.append(dict(steps=steps,status="hop_limit"))
            return
        for chain,status in self.resolve(d,vrf,self.dest):
            self.check()
            step=dict(device=d,name=self.devices[d],vrf=vrf,chain=chain)
            path=steps+[step]
            if not status or (status=="connected" and len(chain)>1):
                last=chain[-1]
                ip=last["query"] if status=="connected" else last["hop"]["ip"]
                step.update(ip=ip,interface=last["hop"]["interface"])
                match,status=self.match(d,last["vrf"],ip,step["interface"])
                if match:
                    peer,instance,edge,sid=match
                    step.update(link=edge,peer=peer,address_snapshot=sid)
                    self.walk(peer,instance,visited+(key,),path)
                    continue
            self.output.append(dict(steps=path,status=status))

    def analyze(self):
        reason=None
        try:
            self.walk(self.start,self.vrf,(),[])
        except (InterruptedError,ValueError) as exc:
            reason=str(exc) if isinstance(exc,InterruptedError) else "route_limit"
        warnings=[]
        if self.source=="rib":
            warnings.append("rib_only")
        if any(step.get("link") for branch in self.output for step in branch["steps"]):
            warnings.append("inferred_adjacency")
        if any(s.get("target") for s in self.snapshots.values()):
            warnings.append("targeted")
        if self.cache and any(e for _,e in self.cache.values()):
            warnings.append("incomplete")
        return dict(warnings=warnings,start=self.start,vrf=self.vrf,destination=self.dest,source=self.source,
                    at=time(),snapshots=self.snapshots,branches=self.output,limit=reason,
                    limits=dict(hops=self.depth,branches=self.limit,age=self.age,recursion=16))
