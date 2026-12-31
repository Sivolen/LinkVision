import sys,os,threading,subprocess
sys.path[:0]=[os.getcwd(),os.path.abspath("tests")]
import conftest as c
from models import Device, Link
from werkzeug.serving import make_server
gen=c.app.__wrapped__()
app=next(gen)
with app.app_context():
 for i,(x,y) in enumerate([(100,240),(380,100),(380,380),(620,240)]):
  c.db.session.add(Device(map_id=4,type_id=1,name=['Core','Spine A','Spine B','Access'][i],pos_x=x,pos_y=y,monitoring_enabled=False))
 c.db.session.flush()
 for a,b in [(3,4),(3,5),(4,6),(5,6)]:
  c.db.session.add(Link(map_id=4,source_device_id=a,target_device_id=b,link_type='10G'))
 c.db.session.commit()
 from services.routing_repository import publish
 from services.network_adapters import route
 for i in (3,4,5,6):
  publish(i,"addresses","global","fixture",[dict(vrf="global",ip=f"10.0.0.{i}",interface="eth0")])
  hops=[dict(ip=f"10.0.0.{peer}",interface="eth0") for peer in {3:[4,5],4:[6],5:[6],6:[]}[i]]
  rows=[route("10.20.30.0/24","B",hops,distance=20,metric=0)] if hops else [route("10.20.30.0/24","C",[dict(interface="Vlan100")])]
  rows.extend(route(f"192.0.2.{j}/32","S",[dict(ip="10.0.0.1",interface="Gi0/1")]) for j in range(90))
  publish(i,"rib","global","fixture",rows)
 c.db.session.commit()
client=app.test_client()
c.login.__wrapped__(client,app)('admin')
server=make_server('127.0.0.1',0,app,threaded=False)
threading.Thread(target=server.serve_forever,daemon=True).start()
try:
 subprocess.run(['node','scripts/test_intelligence_browser.mjs',str(server.server_port)],env={**os.environ,'TEST_SESSION':client.get_cookie('session').value},check=True)
finally:
 server.shutdown()
 gen.close()
