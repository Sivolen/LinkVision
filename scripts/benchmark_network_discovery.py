"""CPU/memory benchmark of identity + endpoint resolution; no network I/O."""
import ipaddress
import json
from pathlib import Path
import sys
import time
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from services.network_identity import consolidate, resolve_links

def topology(count, addresses=3):
    rows = []
    for i in range(count):
        ip = str(ipaddress.ip_address('10.0.0.1') + i)
        neighbors = []
        for neighbor, local, remote in [((i+1) % count, 1, 2), ((i-1) % count, 2, 1), ((i+1) % count, 3, 4), ((i-1) % count, 4, 3)]:
            neighbors.append(dict(local_port='Gi0/'+str(local), remote_port='Gi0/'+str(remote),
                management_ips=[str(ipaddress.ip_address('10.0.0.1')+neighbor)], protocols=['LLDP', 'CDP']))
        for j in range(addresses):
            rows.append(dict(ip=str(ipaddress.ip_address(ip)+j*65536), context='', snmp=True, icmp=False,
                identity=dict(context='', serials=['serial-'+str(i)], engine=['engine-'+str(i)], chassis='chassis-'+str(i)),
                system={'sysName': 'Device '+str(i)}, interfaces=[dict(if_index=p,name='Gi0/'+str(p)) for p in range(1,5)], neighbors=neighbors))
    return rows

out = Path(sys.argv[1]);out.mkdir(parents=True,exist_ok=True)
reports=[]
for count in [100,400,1000]:
    rows=topology(count)
    started=time.perf_counter();devices,conflicts=consolidate(rows);identification=time.perf_counter()-started
    started=time.perf_counter();links,unresolved=resolve_links(devices);routing=time.perf_counter()-started
    assert len(devices)==count and len(links)==count*2 and not unresolved and not conflicts
    reports.append(dict(devices=count,addresses=len(rows),links=len(links),identity_seconds=round(identification,3),links_seconds=round(routing,3)))
    graph=dict(nodes=[dict(id=d['id'],name=d['name'],w=48,h=48,iconW=48,iconH=48,labelW=120) for d in devices],groups=[],edges=[dict(id=l['id'],source=l['source'],target=l['target']) for l in links])
    (out / ('graph-'+str(count)+'.json')).write_text(json.dumps(graph),encoding='utf-8')
    print(reports[-1],flush=True)
(out/'benchmark.json').write_text(json.dumps(reports,indent=2),encoding='utf-8')
