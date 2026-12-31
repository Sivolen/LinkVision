"""Generate isolated synthetic SQLite RIBs in a temporary directory."""
from concurrent.futures import ThreadPoolExecutor
import json
import sys


from pathlib import Path
from time import perf_counter
from tempfile import TemporaryDirectory
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from flask import Flask
from sqlalchemy import text
from models import Device,db
from services.routing_repository import publish,lookup,page,prune
from services.forwarding import Forwarding


def memory():
    if sys.platform=="win32":
        import ctypes
        counters=(ctypes.c_size_t*10)()
        counters[0]=ctypes.sizeof(counters)
        if ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(-1),ctypes.byref(counters),ctypes.sizeof(counters)):
            return counters[2]
        return None
    import resource
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss*1024


def measure(fn):
    start=perf_counter()
    fn()
    return round((perf_counter()-start)*1000,3)


def records(size):
    for i in range(size):
        hops=[dict(ip="10.0.0.2",interface="Gi1")]
        if i%8==0:
            hops.append(dict(ip="10.0.0.6",interface="Gi2"))
        yield dict(prefix=f"10.{i>>16}.{i>>8&255}.{i&255}/32",protocol="bgp",kind="bgp",selected=True,hops=hops)


def benchmark(size):
    with TemporaryDirectory(dir="artifacts") as tmp:
        path=Path(tmp)/"test.db"
        app=Flask(__name__)
        app.config.update(SQLALCHEMY_DATABASE_URI="sqlite:///"+path.as_posix())
        db.init_app(app)
        with app.app_context():
            db.create_all()
            from models import Map
            lab=Map(name="synthetic")
            db.session.add(lab)
            db.session.flush()
            dev=Device(name="lab",map_id=lab.id)
            db.session.add(dev)
            db.session.commit()
            did=dev.id
            db.session.execute(text("PRAGMA journal_mode=WAL"))
            def save():
                publish(did,"rib","global","synthetic",records(size))
                db.session.commit()
            elapsed=measure(save)
            from services.routing_repository import latest
            sid=latest(did).id
            def request(i):
                with app.app_context():
                    return measure(lambda:lookup(sid,"10.0.0."+str(i)))
            def parallel():
                with ThreadPoolExecutor(4) as workers:
                    return list(workers.map(request,range(8)))
            result={"size":size,"insert_ms":elapsed,"file_bytes":sum(f.stat().st_size for f in path.parent.glob(path.name+"*")),
                    "rss":memory()}
            for name,fn in dict(lpm=lambda:lookup(sid,"10.0.0.9"),
                                exact=lambda:page(sid,dict(prefix="10.0.0.9/32")),
                                first=lambda:page(sid,{}),last=lambda:page(sid,dict(offset=size-50)),
                                concurrent8=parallel).items():
                result[name]=[measure(fn) for i in range(5)]
            # Measure seek pagination independent of the cost of visiting preceding pages.
            marker=db.session.execute(text("SELECT id FROM network_route WHERE snapshot_id=:sid ORDER BY prefix,id LIMIT 1 OFFSET :pos"),
                                      dict(sid=sid,pos=size-51)).scalar_one()
            result["seek_last"]=[measure(lambda:page(sid,dict(cursor=marker))) for _ in range(5)]
            result["miss_v6"]=[measure(lambda:lookup(sid,"2001:db8::1")) for _ in range(5)]
            dev_id=did
            map_id=db.session.get(Device,did).map_id
            if map_id:
                result["analysis"]=[measure(lambda:Forwarding(map_id,dict(device=dev_id,destination="10.0.0.9")).analyze()) for _ in range(5)]
            def refresh():
                publish(did,"rib","global","synthetic",records(size))
                assert lookup(sid,"10.0.0.9")
                db.session.commit()
            result["refresh_ms"]=measure(refresh)
            result["peak_rss"]=memory()
            result["disk_with_refresh"]=sum(f.stat().st_size for f in path.parent.glob(path.name+"*"))
            print(json.dumps(result),flush=True)
            db.session.remove()
            db.engine.dispose()


if __name__=="__main__":
    for count in (1000,10000,100000,1000000,2000000):
        benchmark(count)
