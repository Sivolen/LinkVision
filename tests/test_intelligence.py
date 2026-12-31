from time import time
import pytest
from models import db, Device, NetworkJob, NetworkSnapshot, Link
from services import network_collection as jobs
from services.routing_repository import latest, publish, lookup, page, prune
from services.network_adapters import route, parse, command
from services.forwarding import Forwarding


def rib(device,rows,vrf="global",target=""):
    result=publish(device,"rib",vrf,"ios",rows,target)
    db.session.commit()
    return result


@pytest.mark.parametrize("platform,output",[
    ("ios","S    192.0.2.0/24 [1/0] via 10.0.0.1, Gi1\n     [1/0] via 10.0.0.2, Gi2\n"),
    ("xe","C    192.0.2.0/24 is directly connected, GigabitEthernet0/0/0\n"),
    ("ce","192.0.2.0/24 Static 60 0 RD 10.0.0.2 100GE1/0/1\n"),
    ("s","192.0.2.0/24 Direct 0 0 D 192.0.2.1 Vlanif20\n"),
    ("ros7","0 As dst-address=192.0.2.0/24 routing-table=main gateway=10.0.0.2 distance=1\n")
])
def test_formats(platform,output):
    rows=parse(platform,"rib",output)
    assert rows[0]["prefix"]=="192.0.2.0/24"
    if platform=="ios":
        assert len(rows[0]["hops"])==2
    for bad in ("","--More--\n","% Invalid input\n",output.rstrip(),"nonsense\n"):
        with pytest.raises((ValueError,KeyError,IndexError)):
            parse(platform,"rib",bad)
    with pytest.raises(ValueError):
        command(platform,"rib","prod;reboot","")
    with pytest.raises(ValueError):
        command(platform,"rib","global","1.1.1.1\nreload")


def test_snapshots(app):
    with app.app_context():
        d=Device.query.first().id
        full=rib(d,[route(s,"B",[dict(ip="10.1.1.1"),dict(ip="10.1.1.2")]) for s in
                    ("0.0.0.0/0","::/0","2001:db8::/32","2001:db8::2/128","10.1.0.0/16")])
        assert lookup(full.id,"2001:db8::2")[0]["prefix"]=="2001:db8::2/128"
        assert lookup(full.id,"203.0.113.2")[0]["prefix"]=="0.0.0.0/0"
        assert lookup(full.id,"2001::1")[0]["prefix"]=="::/0"
        assert len(page(full.id,{"ip":"10.1.1.1"})["rows"])==5
        assert len(lookup(full.id,"10.1.1.1")[0]["hops"])==2
        targeted=rib(d,[route("10.0.0.0/8","S",[])],target="10.1.1.1")
        assert latest(d).id==full.id!=targeted.id
        with pytest.raises(ValueError):
            publish(d,"rib","global","test",[{"prefix":"bad"}])
        db.session.rollback()
        assert latest(d).id==full.id
        prune(d,0)
        assert latest(d,target="10.1.1.1") is None


def test_forward(app):
    with app.app_context():
        dev=Device.query.first()
        d=dev.id
        params=dict(device=d,destination="10.0.1.1")
        def analyze(**options):
            return Forwarding(dev.map_id,{**params,**options}).analyze()["branches"][0]["status"]
        assert analyze()=="missing"
        rib(d,[route("0.0.0.0/0","S",[dict(interface="Null0")])])
        assert analyze()=="blackhole"
        assert analyze(source="fib")=="missing"
        assert analyze(vrf="blue")=="missing"
        snap=rib(d,[route("0.0.0.0/0","B",[dict(ip="192.0.2.1")]),
                    route("192.0.2.1/32","S",[dict(ip="192.0.2.2")]),
                    route("192.0.2.2/32","S",[dict(ip="192.0.2.1")])])
        assert analyze()=="recursive_loop"
        snap.collected=time()-5000
        db.session.commit()
        assert analyze()=="stale"


def test_permissions(app,client,login,map_ids):
    login("testuser")
    with app.app_context():
        dev=Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        url=f"/api/map/{dev.map_id}/intelligence"
        assert client.get(url+"?device="+str(dev.id)).status_code==200
        other=Device.query.filter_by(map_id=map_ids["Foreign Map"]).first()
        assert client.get(url+"?device="+str(other.id)).status_code==404
        assert client.post(url,json=dict(device=dev.id,op="collect")).status_code==403


def test_queue(app,monkeypatch):
    with app.app_context():
        dev=Device.query.first()
        jobs.configure("global",dict(enabled=True,full=True))
        job=jobs.enqueue(dev,dict(mode="full"))
        assert jobs.enqueue(dev,dict(mode="full")).id==job.id
        jid=job.id
        monkeypatch.setattr(jobs.snmp,"resolve",lambda device:{})
        async def fail(*args):
            raise TimeoutError
        monkeypatch.setattr(jobs.adapters,"generic",fail)
        jobs.run(app,jid)
        db.session.remove()
        assert db.session.get(NetworkJob,jid).state=="failed"


def test_cef_and_reject_partial(app):
    data="Prefix              Next Hop             Interface\n10.0.0.0/8          10.1.0.1             Gi1\n                    10.1.0.2             Gi2\n"
    assert command("xe","fib","global","")=="show ip cef"
    rows=parse("xe","fib",data)
    assert len(rows[0]["hops"])==2 and rows[0]["fib"] is True
    with pytest.raises(ValueError):
        parse("xe","fib",data+"bad\n")
    with app.app_context():
        dev=Device.query.first()
        publish(dev.id,"fib","global","xe",rows)
        db.session.commit()
        analysis=Forwarding(dev.map_id,dict(device=dev.id,destination="10.2.3.4",source="fib"))
        assert len(analysis.analyze()["branches"])==2


def test_multihop_and_ecmp(app):
    with app.app_context():
        a=Device.query.first()
        b=Device(name="test-b",map_id=a.map_id,type_id=a.type_id)
        db.session.add(b)
        db.session.flush()
        db.session.add(Link(map_id=a.map_id,source_device_id=a.id,target_device_id=b.id,source_interface="Gi1",target_interface="Gi2"))
        for d,ip,port in [(a,"10.0.0.1","Gi1"),(b,"10.0.0.2","Gi2")]:
            publish(d.id,"addresses","global","fixture",[dict(ip=ip,interface=port,vrf="red")])
        rib(a.id,[route("0.0.0.0/0","B",[dict(ip="10.0.0.2",interface="Gi1")])],"red")
        rib(b.id,[route("0.0.0.0/0","S",[dict(ip="10.0.0.1",interface="Gi2")])],"red")
        params=dict(device=a.id,vrf="red",destination="198.51.100.1")
        result=Forwarding(a.map_id,params).analyze()
        assert result["branches"][0]["status"]=="loop"
        assert len(result["branches"][0]["steps"])==2
        assert Forwarding(a.map_id,params,lambda:True).analyze()["limit"]=="cancelled"
        assert Forwarding(a.map_id,dict(params,hops=1)).analyze()["branches"][0]["status"]=="hop_limit"
        publish(b.id,"addresses","global","fixture",[dict(ip="10.0.0.2",interface="Gi2",vrf=v) for v in ("red","blue")])
        db.session.commit()
        assert Forwarding(a.map_id,params).analyze()["branches"][0]["status"]=="ambiguous"


def test_job_success_and_last_good(app,monkeypatch):
    with app.app_context():
        dev=Device.query.first()
        did=dev.id
        jobs.configure("global",dict(enabled=True,full=True))
        jid=jobs.enqueue(dev,dict(mode="full")).id
        monkeypatch.setattr(jobs.snmp,"resolve",lambda d:{})
        async def example(*args):
            return [route("2001:db8::/32","C",[dict(interface="Gi0/1")])]
        monkeypatch.setattr(jobs.adapters,"generic",example)
        jobs.run(app,jid)
        db.session.remove()
        assert db.session.get(NetworkJob,jid).state=="done"
        snap=latest(did)
        assert snap.count==1
        sid=snap.id
        job=jobs.enqueue(db.session.get(Device,did),dict(mode="full"))
        async def fail(*args):
            raise ValueError
        monkeypatch.setattr(jobs.adapters,"generic",fail)
        jobs.run(app,job.id)
        assert latest(did).id==sid


def test_targeted_ios_and_multiline_ipv6():
    raw=('Routing entry for 0.0.0.0/0\n  Known via "static", distance 1, metric 0\n'
         '  Routing Descriptor Blocks:\n  * 10.0.0.1, via Gi1\n      Route metric is 0, traffic share count is 1\n')
    assert parse("ios","rib",raw)[0]["hops"][0]["ip"]=="10.0.0.1"
    result=parse("xe","rib","B   2001:db8::/32 [20/0]\n    via 2001:db8:1::2, GigabitEthernet1/0/1\n")
    assert result[0]["hops"][0]["ip"]=="2001:db8:1::2"
    assert result[0]["prefix"]=="2001:db8::/32"
    for text in ("--More--","Invalid input","% authorization failed"):
        with pytest.raises(ValueError):
            parse("ios","rib",raw+text+"\n")


def test_visibility_and_lpm_http(app,client,login,map_ids):
    login('testuser')
    with app.app_context():
        d=Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        url=f"/api/map/{d.map_id}/intelligence"
        args=dict(device=d.id,destination="2001:db8::55",vrf="prod")
        rib(d.id,[route("::/0","S",[dict(ip="2001:db8:1::1")]),
                  route("2001:db8::/64","C",[dict(interface="Gi2")])],"prod")
        data=client.get(url,query_string=dict(op="lookup",device=d.id,ip=args["destination"],vrf="prod")).get_json()
        assert data["state"]=="found"
        assert data["rows"][0]["prefix"]=="2001:db8::/64"
        assert client.get(url,query_string=dict(op="lookup",device=d.id,ip="::1")).get_json()["state"]=="missing"
        res=client.post(url,json=dict(op="analyze",**args))
        assert res.status_code==200
        assert res.json["branches"][0]["status"]=="connected"
        assert client.get(url,query_string=dict(op="settings",device=d.id,scope="global")).status_code==403
        for op in ("configure","cancel","retry","collect","batch"):
            assert client.post(url,json=dict(op=op,device=d.id)).status_code==403
        bad=dict(args,device=Device.query.filter_by(map_id=map_ids["Foreign Map"]).first().id)
        assert client.post(url,json=dict(op="analyze",**bad)).status_code==400


def test_pagination_same_prefix_and_refresh(app,client,login,map_ids):
    login("testuser")
    with app.app_context():
        dev=Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        url=f"/api/map/{dev.map_id}/intelligence"
        rows=[route("10.0.0.0/8","S",[dict(ip=f"192.0.2.{i}")]) for i in range(1,10)]
        rows+= [route("172.16.0.0/12","S",[dict(ip="10.0.0.1")])]
        sid=rib(dev.id,rows).id
        device=dev.id
        for desc in (0,1):
            ids=[]
            params=dict(device=device,op="rib",size=3,desc=desc,snapshot=sid)
            while True:
                data=client.get(url,query_string=params).json
                assert len(data["rows"])<=3
                ids.extend(r["id"] for r in data["rows"])
                if not data["more"]:
                    break
                params["cursor"]=data["cursor"]
                assert len(ids)<=10
            assert len(set(ids))==len(ids)==10
        rib(device,rows)
        assert client.get(url,query_string=params).status_code==409


def test_generic_and_inventory(app,monkeypatch):
    from services import network_adapters as a
    import asyncio
    async def mock(cfg,oids,**kwargs):
        root=oids[0]
        if ".4.24.7.1" in root:
            return {}
        if "4.20.1" in root:
            return {root+".2.192.0.2.1":5,root+".3.192.0.2.1":"255.255.255.0"}
        key=".192.0.2.0.255.255.255.0.0.192.0.2."
        return {root+"."+str(i)+key+str(peer):v for peer in (1,2)
                for i,v in [(5,peer),(6,4),(7,14),(11,3)]}
    monkeypatch.setattr(a,"request",mock)
    with app.app_context():
        dev=Device.query.first()
        did=dev.id
        jobs.configure("global",dict(enabled=True))
        monkeypatch.setattr(jobs.snmp,"resolve",lambda d:{})
        publish(did,"interfaces","global","snmp",[dict(if_index=5,name="Te0/1")])
        db.session.commit()
        jobs.run(app,jobs.enqueue(dev,dict(mode="addresses")).id)
        snap=latest(did,"addresses")
        assert snap.records[0]["interface"]=="Te0/1"
        assert snap.records[0]["prefix"]=="192.0.2.0/24"
    rows=asyncio.run(a.generic({},"rib"))
    assert len(rows)==1 and len(rows[0]["hops"])==2
    assert rows[0]["prefix"]=="192.0.2.0/24"


def test_netconf_models():
    from services.network_netconf import inventory,BASE,IF,IP
    raw=f"""<rpc-reply xmlns="{BASE}" message-id="1"><data><interfaces xmlns="{IF}">
      <interface><name>Gi1</name><if-index>7</if-index><oper-status>up</oper-status>
      <ipv4 xmlns="{IP}"><address><ip>192.0.2.5</ip><prefix-length>24</prefix-length></address>
      <neighbor><ip>192.0.2.1</ip><link-layer-address>02:00:00:00:00:01</link-layer-address></neighbor></ipv4>
      <ipv6 xmlns="{IP}"><address><ip>2001:db8::1</ip><prefix-length>64</prefix-length></address></ipv6>
      </interface></interfaces></data></rpc-reply>"""
    assert inventory(raw,"interfaces")[0]["name"]=="Gi1"
    assert inventory(raw,"neighbors")[0]["ip"]=="192.0.2.1"
    assert [r["prefix"] for r in inventory(raw,"addresses")]==["192.0.2.0/24","2001:db8::/64"]
    with pytest.raises(ValueError):
        inventory(raw.replace('message-id="1"','message-id="99"'),"addresses")
    from defusedxml.common import DTDForbidden
    with pytest.raises(DTDForbidden):
        inventory('<!DOCTYPE x>'+raw,"addresses")


def test_bounded_task_and_cancel(app,client,login,map_ids):
    from time import sleep
    login("testuser")
    with app.app_context():
        dev=Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        url=f"/api/map/{dev.map_id}/intelligence"
        opts=dict(op="start",device=dev.id,destination="10.0.0.1")
        ticket=client.post(url,json=opts)
        assert ticket.status_code==202
        token=ticket.json["job"]
        for _ in range(100):
            data=client.post(url,json=dict(op="result",job=token)).json
            if data["state"]!="running":
                break
            sleep(.02)
        assert data["state"]=="done"
        assert data["result"]["branches"][0]["status"]=="missing"
        token=client.post(url,json=opts).json["job"]
        assert client.post(url,json=dict(op="stop",job=token)).json["state"]=="cancelled"
        assert client.post(url,json=dict(op="result",job=token)).status_code==404


def test_inet_cidr_inventory():
    from services.network_adapters import cidr_inventory
    from ipaddress import ip_address
    base="1.3.6.1.2.1.4.24.7.1"
    values={}
    for peer in ["2001:db8:2::1","2001:db8:2::2"]:
        suffix=".".join(map(str,[2,16,*ip_address("2001:db8::").packed,32,2,0,0,2,16,*ip_address(peer).packed]))
        values.update({f"{base}.{c}.{suffix}":n for c,n in [(7,7),(8,4),(9,14),(12,42),(17,1)]})
    rows=cidr_inventory(base,values)
    assert rows[0]["prefix"]=="2001:db8::/32"
    assert len(rows[0]["hops"])==2
    with pytest.raises(ValueError):
        cidr_inventory(base,{base+".7.1.4.10":1})
