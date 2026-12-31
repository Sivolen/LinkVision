"""Bounded publication and indexed lookup for device-local routing tables."""
from collections import defaultdict
from ipaddress import ip_address, ip_network
from itertools import islice
from time import time

from sqlalchemy import func, insert
from models import NetworkSnapshot as Snapshot, NetworkRoute as Route, NetworkHop as Hop, db


def latest(device, dataset="rib", vrf="global", target=""):
    return Snapshot.query.filter_by(device_id=device, dataset=dataset, vrf=vrf,
                                    target=target, current=True).first()


def publish(device, dataset, vrf, source, rows, target="", limit=2200000, check=lambda: None):
    """Only flip current after successful exhaustion of the parser."""
    snap = Snapshot(device_id=device, dataset=dataset, vrf=vrf, target=target,
                    collected=time(), source=source, current=False)
    db.session.add(snap)
    db.session.flush()
    if dataset in ("rib", "fib"):
        # The snapshot INSERT above already holds SQLite's sole writer lock.
        # Assign contiguous IDs for executemany; ordered RETURNING otherwise emits single-row INSERTs.
        sqlite=db.session.get_bind().dialect.name=="sqlite"
        if sqlite:
            next_id=(db.session.query(func.max(Route.id)).scalar() or 0)+1
        stream = iter(rows)
        while batch := list(islice(stream, 500)):
            check()
            snap.count += len(batch)
            if snap.count > limit:
                raise ValueError("record_limit")
            records = []
            for row in batch:
                network = ip_network(row["prefix"])
                if network.version not in (4,6) or len(row["hops"])>128:
                    raise ValueError
                if target and ip_address(target) not in network:
                    raise ValueError("wrong_response")
                records.append(dict(snapshot_id=snap.id, prefix=str(network), family=network.version,
                                    **{k: row.get(k) for k in ("protocol", "kind", "distance", "metric", "selected", "fib")}))
            if sqlite:
                ids=range(next_id,next_id+len(batch))
                for record,rid in zip(records,ids):
                    record["id"]=rid
                db.session.execute(insert(Route.__table__),records)
                next_id+=len(batch)
            else:
                ids = db.session.execute(insert(Route.__table__).returning(Route.id,sort_by_parameter_order=True),
                                         records).scalars().all()
            hops = [dict(route_id=rid, **{k: h.get(k) for k in ("ip","interface","vrf","weight","state","recursive")})
                    for rid, row in zip(ids, batch) for h in row["hops"]]
            if hops:
                db.session.execute(insert(Hop.__table__), hops)
            db.session.flush()
    else:
        snap.records = list(rows)
        snap.count = len(snap.records)
        db.session.flush()
    check()
    scope = Snapshot.query.filter_by(device_id=device, dataset=dataset, vrf=vrf, target=target)
    scope.filter_by(current=True).update({"current": False})
    snap.current = True
    db.session.flush()
    return snap


def prune(device, cache_size=64):
    cached = Snapshot.query.filter_by(device_id=device).filter(Snapshot.target != "").order_by(
        Snapshot.id.desc()).offset(cache_size).with_entities(Snapshot.id)
    expired = Snapshot.query.filter_by(device_id=device, current=False).with_entities(Snapshot.id)
    for (sid,) in set(expired.all()+cached.all()):
        routes = Route.query.filter_by(snapshot_id=sid)
        Hop.query.filter(Hop.route_id.in_(routes.with_entities(Route.id).statement)).delete(synchronize_session=False)
        routes.delete()
        Snapshot.query.filter_by(id=sid).delete()


def serialize(rows):
    if not rows:
        return []
    grouped = defaultdict(list)
    for h in Hop.query.filter(Hop.route_id.in_([r.id for r in rows])).order_by(Hop.id):
        grouped[h.route_id].append({k:getattr(h,k) for k in ("ip","interface","vrf","weight","state","recursive")})
    return [dict(hops=grouped[r.id], **{k:getattr(r,k) for k in
            ("id","snapshot_id","prefix","family","protocol","kind","distance","metric","selected","fib")}) for r in rows]


def lookup(sid, address):
    address = ip_address(address)
    # At most 129 indexed equality keys even for an IPv6 miss.
    prefixes = [str(ip_network((address,bits), strict=False))
                for bits in range(address.max_prefixlen, -1, -1)]
    candidates = Route.query.filter_by(snapshot_id=sid, selected=True).filter(Route.prefix.in_(prefixes))
    present = {
        prefix for (prefix,) in candidates.with_entities(Route.prefix).distinct()
    }
    best = next((prefix for prefix in prefixes if prefix in present), None)
    if not best:
        return []
    hits = Route.query.filter_by(snapshot_id=sid,prefix=best,selected=True).order_by(Route.id).limit(65).all()
    if len(hits)>64:
        raise ValueError("route_limit")
    return serialize(hits)


def page(sid, filters):
    query = Route.query.filter_by(snapshot_id=sid)
    for key in ("prefix","family","protocol","kind","selected"):
        if filters.get(key):
            value = filters[key]
            if key=="prefix":
                value = str(ip_network(value))
            if key=="selected":
                value = bool(int(value))
            query = query.filter(getattr(Route,key)==value)
    if filters.get("ip") or filters.get("interface"):
        hops = Hop.query.with_entities(Hop.route_id)
        if filters.get("ip"):
            hops = hops.filter_by(ip=str(ip_address(filters["ip"])))
        if filters.get("interface"):
            hops = hops.filter_by(interface=filters["interface"])
        query = query.filter(Route.id.in_(hops.statement))
    size = min(100,max(1,int(filters.get("size",50))))
    sort = {"prefix":Route.prefix, "protocol":Route.protocol, "kind":Route.kind, "id":Route.id}[filters.get("sort","prefix")]
    descending=filters.get("desc")=="1"
    offset=max(0,int(filters.get("offset",0)))
    if filters.get("cursor"):
        # Break ties with the route PK. This is also stable for parallel paths.
        last_id=int(filters["cursor"])
        last=Route.query.filter_by(snapshot_id=sid,id=last_id).first()
        if not last:
            raise ValueError
        value=getattr(last,sort.key)
        if not descending and sort.key!="id":
            # A composite range scan can start at the supplied page key.
            from sqlalchemy import tuple_
            query=query.filter(tuple_(sort,Route.id)>tuple_(value,last.id))
        elif sort.key=="id":
            query=query.filter(sort<value if descending else sort>value)
        else:
            query=query.filter((sort<value) | ((sort==value) & (Route.id>last.id)))
        offset=0
    if descending:
        sort=sort.desc()
    rows=query.order_by(sort,Route.id).offset(offset).limit(size+1).all()
    return dict(rows=serialize(rows[:size]),more=len(rows)>size,
                cursor=rows[size-1].id if len(rows)>size else None)
