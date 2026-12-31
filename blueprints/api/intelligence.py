"""Map authorization precedes every device, snapshot and job lookup."""
from sqlalchemy.orm import defer
from time import time
from flask import abort, jsonify, request
from flask_login import current_user, login_required

from blueprints.api import api_bp
from models import db, Device, NetworkSnapshot as Snapshot, NetworkProfile, NetworkJob as Job
from services.permissions import can_view_map
from services import network_collection as collector, routing_repository as repository
from services.forwarding import Forwarding
from services.network_adapters import address,context,PLATFORMS


def fields(obj,names):
    return {key:getattr(obj,key) for key in names.split()}


def summary(snap,age):
    return dict(stale=time()-snap.collected>age*60,
                **fields(snap,"id dataset vrf target source collected count"))


@api_bp.route("/map/<int:map_id>/intelligence",methods=["GET","POST"])
@login_required
def intelligence(map_id):
    if not can_view_map(map_id):
        abort(403)
    write=request.method=="POST"
    if write and (request.content_length or 0)>65536:
        abort(413)
    body=request.get_json() if write else request.args
    if not isinstance(body,dict):
        abort(400)
    op=body.get("op","overview")
    if not isinstance(op,str):
        abort(400)
    admin=bool(current_user.is_admin)
    if (write and op not in ("analyze","start","result","stop") or op=="settings") and not admin:
        abort(403)
    accessible=Device.query.filter_by(map_id=map_id)
    try:
        if op in ("start","result","stop") and write:
            from services.forwarding_tasks import task
            payload,code=task(map_id,body)
            return jsonify(payload),code
        if op=="analyze" and write:
            return jsonify(Forwarding(map_id,body).analyze())
        if op=="jobs" and not write:
            jobs=Job.query.filter_by(map_id=map_id).filter(Job.device_id.in_(accessible.with_entities(Device.id).statement))
            if body.get("deviceFilter"):
                jobs=jobs.filter_by(device_id=int(body["deviceFilter"]))
            if body.get("state"):
                jobs=jobs.filter_by(state=body["state"])
            return jsonify([fields(j,"id device_id options created finished state error progress") for j in
                            jobs.order_by(Job.id.desc()).limit(100)])
        if op=="search" and not write:
            query=body["query"]
            tables=Snapshot.query.filter_by(current=True,dataset="rib",target="").filter(
                Snapshot.device_id.in_(accessible.with_entities(Device.id).statement),Snapshot.id>int(body.get("after",0)))
            result=[]
            last=0
            for snap in tables.order_by(Snapshot.id).limit(21):
                if len(result)==20:
                    return jsonify(rows=result,after=last)
                rows=(repository.page(snap.id,{"prefix":query})["rows"] if "/" in query
                      else repository.lookup(snap.id,address(query)))
                result.append(dict(device=snap.device_id,snapshot=summary(snap,60),routes=rows))
                last=snap.id
            return jsonify(rows=result,after=None)
        if op=="batch" and write:
            ids=body["devices"]
            if not isinstance(ids,list) or not 1<=len(ids)<=100:
                raise ValueError
            devices=accessible.filter(Device.id.in_(set(map(int,ids)))).all()
            if len(devices)!=len(ids):
                abort(404)
            if body.get("mode","light")!="light":
                raise ValueError
            if not all(collector.profile(dev)[0]["enabled"] for dev in devices):
                raise ValueError
            return jsonify(ids=[collector.enqueue(dev,body).id for dev in devices]),202
        device=accessible.filter_by(id=int(body["device"])).first_or_404()
        options,encrypted,origin=collector.profile(device)
        if write:
            if op=="configure":
                scope={"device":f"device:{device.id}","type":f"type:{device.type_id}","global":"global"}[body["scope"]]
                if not isinstance(body["settings"],dict):
                    raise ValueError
                collector.configure(scope,body["settings"])
                return jsonify(saved=True)
            if op=="collect":
                return jsonify(id=collector.enqueue(device,body).id),202
            if op in ("cancel","retry"):
                job=Job.query.filter_by(device_id=device.id,map_id=map_id,id=int(body["job"])).first_or_404()
                if op=="retry":
                    return jsonify(id=collector.enqueue(device,job.options).id),202
                if job.state=="queued":
                    collector.finish(job,"cancelled")
                elif job.state=="running":
                    job.state="cancelling"
                    db.session.commit()
                return jsonify(state=job.state)
            raise ValueError
        if op=="settings" and admin:
            scope={"device":f"device:{device.id}","type":f"type:{device.type_id}","global":"global"}[body["scope"]]
            row=db.session.get(NetworkProfile,scope)
            return jsonify(options=options,origin=origin,local=row.settings if row else {},
                           configured=bool(row and row.encrypted),platforms=list(PLATFORMS))
        if op=="overview":
            snaps=Snapshot.query.filter_by(device_id=device.id,current=True,target="").options(defer(Snapshot.records))
            jobs=Job.query.filter_by(device_id=device.id,map_id=map_id).order_by(Job.id.desc()).limit(20)
            return jsonify(device=device.name,admin=admin,enabled=options["enabled"],platform=options["platform"],
                           full=options["full"],age=options["age"],datasets=[summary(s,options["age"]) for s in snaps],
                           jobs=[fields(j,"id state options progress error created finished") for j in jobs])
        dataset=body.get("dataset","rib")
        if dataset not in collector.SETS:
            raise ValueError
        vrf=context(body.get("vrf","global"))
        target=address(body["target"]) if body.get("target") else ""
        snap=repository.latest(device.id,dataset,vrf,target)
        if not snap:
            return jsonify(state="missing",rows=[])
        if body.get("snapshot") and int(body["snapshot"])!=snap.id:
            return jsonify(state="stale",rows=[]),409
        meta=summary(snap,options["age"])
        if dataset not in ("rib","fib"):
            offset=max(0,int(body.get("offset",0)))
            return jsonify(snapshot=meta,rows=snap.records[offset:offset+50],more=offset+50<snap.count)
        if op=="lookup":
            ip=address(body["ip"])
            if target and target!=ip:
                raise ValueError
            rows=repository.lookup(snap.id,ip)
            state="stale" if meta["stale"] else "found" if rows else "incomplete" if snap.source=="snmp" else "no_route"
            return jsonify(state=state,snapshot=meta,rows=rows)
        return jsonify(snapshot=meta,**repository.page(snap.id,body))
    except (ValueError,KeyError,TypeError,OverflowError):
        db.session.rollback()
        return jsonify(code="invalid_request"),400
