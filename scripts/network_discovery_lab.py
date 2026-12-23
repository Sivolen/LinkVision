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
from config import Config
Config.LOG_FOLDER = str(Path(sys.argv[1]).resolve() / "logs")
from cryptography.fernet import Fernet
from flask import redirect, jsonify, Response, render_template, send_file
from flask_login import login_user
from werkzeug.serving import make_server
from tests.conftest import app as app_fixture, TestConfig
from tests.test_network_discovery import observed
from models import Device, DeviceIP, DeviceType, Group, Link, Map, MapShape, User, db
from services import network_discovery as engine, snmp_configuration

size = int(sys.argv[2]) if len(sys.argv) > 2 else 8
fixture_arg = next((arg.split('=', 1)[1] for arg in sys.argv[3:] if arg.startswith('--fixture=')), None)
worker_arg = next((arg.split('=', 1)[1] for arg in sys.argv[3:] if arg.startswith('--worker=')), None)
real_fixture = json.loads(Path(fixture_arg).read_text(encoding='utf-8')) if fixture_arg else None
fixture_shapes = []
if real_fixture:
    fixture_shapes = [node for node in real_fixture['nodes'] if node.get('shape')]
    real_fixture['nodes'] = [node for node in real_fixture['nodes'] if not node.get('shape')]
    size = len(real_fixture['nodes'])
    fixture_indexes = {node['id']: i for i, node in enumerate(real_fixture['nodes'], 1)}
    fixture_neighbors = {i: [] for i in fixture_indexes.values()}
    for port, edge in enumerate(real_fixture['edges'], 1):
        a, b = fixture_indexes[edge['source']], fixture_indexes[edge['target']]
        fixture_neighbors[a].append((b, port, port))
        fixture_neighbors[b].append((a, port, port))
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
    baseline_id = None
    if real_fixture:
        dtype.width = 54; dtype.height = 54
        baseline = Map(name='Anonymized exported topology', owner_id=owner.id)
        db.session.add(baseline)
        db.session.flush()
        baseline_id = baseline.id
        groups = {item['id']: Group(map_id=baseline_id, name=item['name'], color=item.get('color') or '#3498db')
                  for item in real_fixture.get('groups', [])}
        db.session.add_all(groups.values())
        db.session.flush()
        for item in real_fixture.get('groups', []):
            if item.get('parent') in groups:
                groups[item['id']].parent = groups[item['parent']]
        nodes = {item['id']: Device(map_id=baseline_id, type_id=dtype.id, name=item['name'],
                 pos_x=item['x'], pos_y=item['y'], monitoring_enabled=False,
                 group=groups.get(item.get('parent')),
                 ips=[DeviceIP(ip_address=ip_for(index))]) for index, item in enumerate(real_fixture['nodes'], 1)}
        db.session.add_all(nodes.values())
        db.session.add_all(MapShape(map_id=baseline_id, shape_type='map_link' if item.get('portal') else 'rectangle',
            x=item['x'], y=item['y'], width=item['w'], height=item['h'], color=item.get('color', '#3498db'),
            target_map_id=target_id if item.get('portal') else None,
            portal_shape='rectangle' if item.get('portal') else None) for item in fixture_shapes)
        db.session.flush()
        db.session.add_all(Link(map_id=baseline_id, source_device_id=nodes[edge['source']].id,
            target_device_id=nodes[edge['target']].id, source_interface=f'Gi0/{port}', target_interface=f'Gi0/{port}')
            for port, edge in enumerate(real_fixture['edges'], 1))
    if "--dense-map" in sys.argv:
        nodes = [Device(map_id=target_id, type_id=dtype.id, name=f"Existing device {i:03d}",
                        pos_x=150 * (i % 22), pos_y=120 * (i // 22), monitoring_enabled=False)
                 for i in range(393)]
        db.session.add_all(nodes)
        db.session.flush()
        db.session.add_all(Link(map_id=target_id, source_device_id=node.id, target_device_id=nodes[(i + delta) % len(nodes)].id,
                                source_interface=f"Gi0/{delta}", target_interface=f"Gi1/{delta}")
                           for i, node in enumerate(nodes) for delta in (1, 5))
    segment_map = Map(name="Lab segment", owner_id=owner.id)
    db.session.add(segment_map)
    locked_map = Map(name="Lab locked", owner_id=owner.id, is_locked=True)
    db.session.add(locked_map)
    db.session.flush()
    segment_id = segment_map.id
    locked_id = locked_map.id
    root = Group(name="Building", map_id=segment_id)
    child = Group(name="Equipment room", map_id=segment_id, parent=root)
    core = Device(map_id=segment_id, type_id=dtype.id, name="Existing core", group=child,
                  pos_x=300, pos_y=250, ips=[DeviceIP(ip_address="192.0.2.1")], monitoring_enabled=False)
    other = Device(map_id=segment_id, type_id=dtype.id, name="Existing router", group=root, pos_x=750, pos_y=250)
    db.session.add_all([core, other])
    db.session.flush()
    old_edge = Link(map_id=segment_id, source_device_id=core.id, target_device_id=other.id,
                    source_interface="Gi0/31", target_interface="Gi0/30",
                    manual_route={"mode": "segments", "points": [{"weight": 0.5, "distance": -70}], "origin": "manual"})
    db.session.add(old_edge)
    db.session.flush()
    segment_core, segment_router, segment_edge = core.id, other.id, old_edge.id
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
    if real_fixture:
        row['system']['sysName'] = real_fixture['nodes'][canonical - 1]['name']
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
    if real_fixture:
        endpoints = fixture_neighbors[i]
        row['interfaces'] = [dict(if_index=p, name='Gi0/' + str(p), description='', alias='', mac='', if_type=6,
            oper_status=1, admin_status=1, speed_bps=1000000000) for _, p, _ in endpoints]
    row['neighbors'] = [dict(local_port='Gi0/'+str(local), remote_port='Gi0/'+str(remote),
        management_ips=[ip_for(n)], protocols=['LLDP'], chassis_id='chassis-'+str(n)) for n,local,remote in endpoints]
    if size == 8:
        if i in (1, 2):
            row['interfaces'].append(dict(if_index=101, name='Gi0/1.100', if_type=6))
            row['neighbors'].append(dict(local_port='Gi0/1.100', remote_port='Gi0/1.100',
                management_ips=[ip_for(2 if i == 1 else 1)], protocols=['LLDP']))
        for neighbor in row['neighbors']:
            if i == 1 and neighbor['management_ips'] == [ip_for(3)]:
                neighbor.update(chassis_type=4, chassis_id='00:12:34:56:78:03', port_type=5)
            if neighbor['management_ips'] == [ip_for(8)]:
                neighbor['remote_port'] = 'Legacy port ID'
            elif i == 8:
                neighbor['local_port'] = 'Legacy port ID'
    return row

engine.collect, engine.enrich = collect, enrich

if worker_arg:
    @app.get('/static/js/dist/layout-worker.min.js')
    def lab_worker():
        return send_file(Path(worker_arg).resolve(), mimetype='text/javascript')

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

@app.get('/_lab/segment')
def lab_segment():
    devices = [db.session.get(Device, did) for did in (segment_core, segment_router)]
    return jsonify(devices=[dict(id=d.id, x=d.pos_x, y=d.pos_y, group=d.group_id, icmp=d.monitoring_enabled)
                            for d in devices],
                   groups=[dict(id=g.id, parent=g.parent_group_id) for g in Group.query.filter_by(map_id=segment_id).order_by(Group.id)],
                   route=db.session.get(Link, segment_edge).manual_route)

server = make_server('127.0.0.1', 0, app, threaded=True)
(out / 'ready.json').write_text(json.dumps({'port': server.server_port, 'map_id': target_id,
                                          'segment_id': segment_id, 'segment_core': segment_core,
                                          'locked_id': locked_id, 'baseline_id': baseline_id}), encoding='utf-8')
def dispatch():
    while True:
        engine.dispatch(app)
        time.sleep(.2)
threading.Thread(target=dispatch, daemon=True).start()
server.serve_forever()
