"""Durable, opt-in read queue. One scheduler per host, one active operation per device."""
import asyncio
import ipaddress
import logging
import os
import random
import threading
from time import time, monotonic
from concurrent.futures import ThreadPoolExecutor

from flask import current_app
from sqlalchemy.exc import IntegrityError
from extensions import socketio
from models import Device, NetworkProfile, NetworkJob as Job, NetworkSnapshot as Snapshot, db
from services import snmp_configuration as snmp
from services.snmp_scheduler import HostLock
from services import network_adapters as adapters
from services.routing_repository import publish, prune, latest

INTERVALS = dict(interfaces=15, addresses=15, neighbors=15, vrfs=30, rib=0)
DEFAULTS = dict(enabled=False, platform="snmp", full=False, port=22, username="", key=False,
                timeout=15, limit=2200000, age=60, parallel=2, **INTERVALS)
SETS = ("capabilities", *INTERVALS, "fib")


def profile(device):
    scopes=["global",f"type:{device.type_id}",f"device:{device.id}"]
    profiles={p.scope:p for p in NetworkProfile.query.filter(NetworkProfile.scope.in_(scopes))}
    options=DEFAULTS.copy()
    encrypted=None
    inherited={}
    for scope in scopes:
        row=profiles.get(scope)
        if not row:
            continue
        options.update(row.settings)
        inherited.update(dict.fromkeys(row.settings,scope))
        if row.encrypted:
            encrypted=row.encrypted
            inherited["credential"]=scope
    return options,encrypted,inherited


def configure(scope,body):
    data={}
    for key,default in DEFAULTS.items():
        if key not in body or body[key] is None:
            continue
        value=body[key]
        if type(value) is not type(default):
            raise ValueError
        if key=="platform" and value not in adapters.PLATFORMS:
            raise ValueError
        if key=="username" and (len(value)>80 or not value.isprintable()):
            raise ValueError
        if type(default) is int:
            upper={"parallel":8,"timeout":120,"port":65535,"limit":3000000}.get(key,43200)
            if not (0 if key in INTERVALS else 1)<=value<=upper:
                raise ValueError
        data[key]=value
    row=db.session.get(NetworkProfile,scope) or NetworkProfile(scope=scope)
    row.settings=data
    if body.get("clear_secret") is True:
        row.encrypted=None
    elif body.get("secret"):
        value=body["secret"]
        if not isinstance(value,str) or len(value)>32768:
            raise ValueError
        row.encrypted=snmp.cipher().encrypt(value.encode())
    db.session.add(row)
    db.session.commit()


def enqueue(device,body):
    settings,_,_=profile(device)
    if not settings["enabled"]:
        raise ValueError("disabled")
    mode=body.get("mode","light")
    vrf=adapters.context(body.get("vrf","global"))
    target=adapters.address(body["target"]) if mode=="lookup" else ""
    if mode=="lookup" and settings["platform"] not in ("ios","xe","ce","s"):
        raise ValueError
    if mode=="fib" and settings["platform"] not in ("ios","xe"):
        raise ValueError
    if mode in ("full","fib") and not settings["full"]:
        raise ValueError("disabled")
    datasets={"light":["capabilities","interfaces","addresses","vrfs"],
              "neighbors":["neighbors"],"full":["rib"],"fib":["fib"],"lookup":["rib"],"probe":["capabilities"],
              "interfaces":["interfaces"],"addresses":["addresses"],"vrfs":["vrfs"]}[mode]
    if mode=="light" and settings["platform"] in ("snmp","netconf"):
        datasets.remove("vrfs")
    opts=dict(mode=mode,vrf=vrf,target=target,datasets=datasets)
    active=Job.query.filter_by(active=device.id).first()
    if active:
        if active.map_id!=device.map_id:
            raise ValueError
        return active
    job=Job(map_id=device.map_id,device_id=device.id,active=device.id,created=time(),options=opts)
    db.session.add(job)
    try:
        db.session.commit()
    except IntegrityError:
        db.session.rollback()
        active=Job.query.filter_by(active=device.id,map_id=device.map_id).first()
        if not active:
            raise ValueError
        return active
    return job


def notify(job):
    try:
        socketio.emit("network_job",dict(id=job.id,device=job.device_id,state=job.state,
                                         progress=job.progress),room=f"map_{job.map_id}")
    except Exception:
        logging.getLogger(__name__).warning("Network job notification failed")


def finish(job,state,error=None):
    job.state=state
    job.active=None
    job.finished=time()
    job.error=error
    db.session.commit()
    notify(job)


class Cancelled(Exception):
    pass


def run(app,jid):
    with app.app_context():
        if not Job.query.filter_by(id=jid,state="queued").update({"state":"running"}):
            db.session.rollback()
            return
        db.session.commit()
        job=db.session.get(Job,jid)
        if not job:
            return
        opts=job.options
        device_id=job.device_id
        map_id=job.map_id
        errors=[]
        completed=0
        def check():
            if Job.query.filter_by(id=jid,state="running").with_entities(Job.id).first() is None:
                raise Cancelled
        for i,kind in enumerate(opts["datasets"]):
            try:
                check()
                device=Device.query.filter_by(map_id=map_id,id=device_id).first()
                if not device:
                    raise Cancelled
                config,encrypted,_=profile(device)
                if not config["enabled"] or (opts["mode"] in ("full","fib") and not config["full"]):
                    raise Cancelled
                source=config["platform"]
                vrf=opts["vrf"] if kind in ("rib","fib") else "global"
                target=opts["target"]
                if source=="snmp" or (kind=="interfaces" and source!="netconf"):
                    if kind=="vrfs" or kind=="fib":
                        raise NotImplementedError
                    if target or vrf!="global":
                        raise NotImplementedError
                    params=snmp.resolve(device)
                    source="snmp"
                    db.session.remove()
                    rows=asyncio.run(asyncio.wait_for(adapters.generic(params,kind),config["timeout"]))
                    if kind=="addresses":
                        inventory=latest(device_id,"interfaces")
                        names={r["if_index"]:r.get("name") or r.get("description")
                               for r in (inventory.records if inventory else [])}
                        for record in rows:
                            record["interface"]=names.get(record["if_index"])
                else:
                    host=device.monitoring_ip or device.primary_ip or next((row.ip_address for row in device.ips),None)
                    allowed=app.config.get("NI_SSH_NETWORKS","").split(",")
                    if not host or not any(c.strip() and ipaddress.ip_address(host) in ipaddress.ip_network(c.strip()) for c in allowed):
                        raise ValueError("host_policy")
                    secret=snmp.cipher().decrypt(encrypted).decode()
                    db.session.remove()
                    if kind!="capabilities" and source!="netconf":
                        adapters.ssh(config,secret,host,"capabilities","global","",check)
                    rows=adapters.ssh(config,secret,host,kind,vrf,target,check)
                if kind=="rib" and source=="snmp":
                    inventory=latest(device_id,"interfaces")
                    if inventory:
                        names={"#"+str(r["if_index"]):r.get("name") or r.get("description")
                               for r in inventory.records}
                        for row in rows:
                            for hop in row["hops"]:
                                hop["interface"]=names.get(hop.get("interface")) or hop.get("interface")
                check()
                current=Device.query.filter_by(map_id=map_id,id=device_id).first()
                if not current or profile(current)[:2]!=(config,encrypted):
                    raise Cancelled
                publish(device_id,kind,vrf,source,rows,target,config["limit"],check)
                check()
                db.session.commit()
                completed+=1
                try:
                    prune(device_id)
                    db.session.commit()
                except Exception:
                    db.session.rollback()
                    app.logger.warning("Deferred network snapshot cleanup")
            except Cancelled:
                db.session.rollback()
                current_job=db.session.get(Job,jid)
                if current_job:
                    finish(current_job,"cancelled")
                return
            except Exception as error:
                db.session.rollback()
                state="unsupported" if isinstance(error,NotImplementedError) else "timeout" if isinstance(error,TimeoutError) else "failed"
                errors.append(kind+"="+state)
            db.session.expire_all()
            job=db.session.get(Job,jid)
            if not job:
                return
            if job.state=="cancelling":
                finish(job,"cancelled")
                return
            job.progress=(i+1)*100//len(opts["datasets"])
            job.error=",".join(errors) or None
            db.session.commit()
            notify(job)
        finish(job,("partial" if completed else "failed") if errors else "done",job.error)


def start(app):
    from services.notifications import _native_threading
    stopped=_native_threading.Event()
    def dispatch():
        lock=HostLock(os.path.join(app.instance_path,"network-intelligence.lock"))
        while not stopped.is_set() and not lock.acquire():
            stopped.wait(10)
        if stopped.is_set():
            lock.close()
            return
        pending=set()
        due={}
        try:
            with ThreadPoolExecutor(max_workers=8) as pool:
                initialized=False
                while not stopped.wait(2):
                    try:
                        with app.app_context():
                            if not initialized:
                                Job.query.filter(Job.state.in_(("running","cancelling"))).update(
                                    dict(active=None,state="interrupted",finished=time()))
                                db.session.commit()
                                initialized=True
                            for task in pending:
                                if task.done() and task.exception():
                                    app.logger.warning("Network collection interrupted")
                            pending={f for f in pending if not f.done()}
                            global_profile=db.session.get(NetworkProfile,"global")
                            capacity=(global_profile.settings if global_profile else {}).get("parallel",2)
                            for (jid,) in Job.query.filter_by(state="queued").order_by(Job.id).limit(
                                    max(0,capacity-len(pending))).with_entities(Job.id).all():
                                pending.add(pool.submit(run,app,jid))
                            if monotonic()>=due.get("tick",0):
                                schedule(due)
                                due["tick"]=monotonic()+30
                    except Exception:
                        app.logger.warning("Network collector queue unavailable")
                        stopped.wait(10)
        finally:
            lock.close()
    thread=_native_threading.Thread(target=dispatch,daemon=True,name="network-collector")
    thread.start()
    return stopped.set


def schedule(due):
    profiles={p.scope:p.settings for p in NetworkProfile.query}
    if not any(item.get("enabled") for item in profiles.values()):
        due.clear()
        return
    now=monotonic()
    Job.query.filter(Job.finished<time()-30*86400,Job.active.is_(None)).delete(synchronize_session=False)
    db.session.commit()
    for dev in Device.query.with_entities(Device.id,Device.type_id,Device.map_id):
        settings={**DEFAULTS,**profiles.get("global",{}),**profiles.get(f"type:{dev.type_id}",{}),
                  **profiles.get(f"device:{dev.id}",{})}
        if not settings["enabled"]:
            continue
        for kind,interval in INTERVALS.items():
            seconds=settings[kind]*60
            if not seconds or (kind=="rib" and not settings["full"]) or (kind=="vrfs" and settings["platform"] in ("snmp","netconf")):
                continue
            key=(dev.id,kind)
            if due.setdefault(key,now+random.uniform(0,seconds))<=now:
                if Job.query.filter_by(active=dev.id).first():
                    break
                enqueue(dev,{"mode":"full" if kind in ("rib","fib") else kind})
                due[key]=now+seconds
                break
