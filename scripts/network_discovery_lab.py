"""Local HTTP lab with a temporary DB and synthetic probes. Never scans a network."""
import asyncio
import copy
import json
import ipaddress
from pathlib import Path
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cryptography.fernet import Fernet
from flask import redirect, jsonify, Response, render_template
from flask_login import login_user
from werkzeug.serving import make_server
from tests.conftest import app as app_fixture, TestConfig
from tests.test_network_discovery import observed
from models import Device, DeviceType, Link, Map, User, db
from services import network_discovery as engine, snmp_configuration

size = int(sys.argv[2]) if len(sys.argv) > 2 else 8
base_ip = ipaddress.ip_address('10.99.0.1') if size > 8 else ipaddress.ip_address('192.0.2.1')
def ip_for(i): return str(base_ip + i - 1)
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
TestConfig.SQLALCHEMY_DATABASE_URI = 'sqlite:///' + (out / 'lab.sqlite').as_posix()
fixture = app_fixture.__wrapped__()
app = next(fixture)
from extensions import socketio
socketio.init_app(app, async_mode='threading')
app.config['SNMP_ENCRYPTION_KEY'] = Fernet.generate_key()
with app.app_context():
    owner = User.query.filter_by(username='admin').one()
    target = Map.query.filter_by(name='Foreign Map').one()
    target_id = target.id
    dtype = DeviceType.query.first(); dtype.name = 'Switch'; dtype.icon_filename = 'network-lab.svg'; dtype.width = 48; dtype.height = 48
    Device.query.filter_by(map_id=target_id).delete()
    if "--dense-map" in sys.argv:
        nodes = [Device(map_id=target_id, type_id=dtype.id, name=f"Existing device {i:03d}",
                        pos_x=150 * (i % 22), pos_y=120 * (i // 22), monitoring_enabled=False)
                 for i in range(393)]
        db.session.add_all(nodes)
        db.session.flush()
        db.session.add_all(Link(map_id=target_id, source_device_id=node.id, target_device_id=nodes[(i + delta) % len(nodes)].id,
                                source_interface=f"Gi0/{delta}", target_interface=f"Gi1/{delta}")
                           for i, node in enumerate(nodes) for delta in (1, 5))
    snmp_configuration.save_profile({'options': {'enabled': True, 'allowed_networks': ['192.0.2.0/24', '10.99.0.0/20']}, 'secrets': {'community': 'synthetic-only'}})
    db.session.commit()

async def collect(ip, *args):
    await asyncio.sleep(.025)
    i = int(ipaddress.ip_address(ip)) - int(base_ip) + 1
    if i < 1 or i > (size if size > 8 else 9):
        return dict(ip=ip, icmp=False, snmp=False)
    canonical = 1 if size == 8 and i == 9 else i
    row = observed(ip, 'serial-' + str(canonical), 'engine-' + str(canonical), 'chassis-' + str(canonical))
    row.update(profile='global', system={'sysName': 'CORE' if canonical == 1 else 'ACCESS-' + str(canonical), 'sysDescr': 'synthetic switch'}, vendor='Fixture', model='Lab', discovered_at=time.time())
    return row

async def enrich(row, *args):
    if size == 100:
        await asyncio.sleep(.35)
    i = int(ipaddress.ip_address(row['ip'])) - int(base_ip) + 1; i = 1 if size == 8 and i == 9 else i
    row['interfaces'] = [dict(if_index=p, name='Gi0/' + str(p), description='', alias='', mac='', if_type=6, oper_status=1, admin_status=1, speed_bps=1000000000) for p in range(1, 49 if size == 100 else 5 if size > 8 else 9)]
    row['addresses'] = [dict(address=ip_for(i), virtual=False, interface='Vlan1')]
    if size == 8 and i == 1:
        row['addresses'].append(dict(address=ip_for(9), virtual=False, interface='Loopback0'))
    endpoints = [((i % size)+1,1,2), ((i-2) % size+1,2,1), ((i % size)+1,3,4), ((i-2) % size+1,4,3)] if size > 8 else [(n,n if i==1 else i,n if i==1 else i) for n in (list(range(2,9)) if i==1 else [1])]
    row['neighbors'] = [dict(local_port='Gi0/'+str(local), remote_port='Gi0/'+str(remote),
        management_ips=[ip_for(n)], protocols=['LLDP'], chassis_id='chassis-'+str(n)) for n,local,remote in endpoints]
    if size == 8:
        for neighbor in row['neighbors']:
            if neighbor['management_ips'] == [ip_for(8)]:
                neighbor['remote_port'] = 'Legacy port ID'
            elif i == 8:
                neighbor['local_port'] = 'Legacy port ID'
    return row

engine.collect, engine.enrich = collect, enrich

@app.get('/static/uploads/icons/network-lab.svg')
def lab_icon():
    return Response('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" rx="8" fill="#26465e"/><path stroke="#eef5fb" stroke-width="3" d="M10 15h28m-28 18h28M18 9l-8 6 8 6m12 6 8 6-8 6"/></svg>', mimetype='image/svg+xml')

@app.get('/_lab/login')
def lab_login():
    login_user(User.query.filter_by(username='admin').one())
    return redirect('/map/' + str(target_id))

@app.get('/_lab/empty')
def lab_empty():
    return render_template('no_maps.html')

@app.get('/_lab/state')
def lab_state():
    return jsonify(devices=Device.query.filter_by(map_id=target_id).count(), maps=Map.query.count())

server = make_server('127.0.0.1', 0, app, threaded=True)
(out / 'ready.json').write_text(json.dumps({'port': server.server_port, 'map_id': target_id}), encoding='utf-8')
def dispatch():
    while True:
        engine.dispatch(app)
        time.sleep(.2)
threading.Thread(target=dispatch, daemon=True).start()
server.serve_forever()
