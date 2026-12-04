import pytest
from models import Device, Link, User, db
from services.map_import_export_service import export_map_data, import_map


def make_link(client, app, map_id, type_id):
    with app.app_context():
        source = Device(map_id=map_id, type_id=type_id, name="A")
        target = Device(map_id=map_id, type_id=type_id, name="B")
        db.session.add_all([source, target])
        db.session.commit()
        source_id, target_id = source.id, target.id
    result = client.post('/api/link', json={"map_id": map_id, "source_id": source_id, "target_id": target_id, "line_color": "#123456"})
    assert result.status_code == 201
    return result.json['id']


def test_route_and_enabled_round_trip(client, app, login, map_ids, router_type_id, emit_recorder):
    login('testuser')
    map_id = map_ids['Own Map']
    link_id = make_link(client, app, map_id, router_type_id)
    route = {"mode": "segments", "points": [{"weight": 0.3, "distance": 80}, {"weight": 0.8, "distance": -30}]}
    assert client.put(f'/api/link/{link_id}', json={"enabled": False, "manual_route": route}).status_code == 200
    payload = next(event['payload']['link'] for event in reversed(emit_recorder) if event['event'] == 'link_updated')
    assert payload['enabled'] is False and payload['manual_route'] == route
    data = client.get(f'/api/map/{map_id}/elements').json
    edge = next(e['data'] for e in data['edges'] if str(e['data']['id']) == str(link_id))
    assert edge['enabled'] is False and edge['manual_route'] == route
    with app.test_request_context():
        from flask_login import login_user
        user = User.query.filter_by(username='testuser').one()
        login_user(user)
        exported = export_map_data(map_id)
        exported.pop('id', None)
        copy = import_map(exported, user)
        copied_link = copy.links.first()
        assert copied_link.manual_route == route and copied_link.enabled is False
        assert copied_link.line_color == '#123456'
    assert client.put(f'/api/link/{link_id}', json={"enabled": True, "manual_route": None}).status_code == 200
    with app.app_context():
        link = db.session.get(Link, link_id)
        assert link.enabled and link.manual_route is None and link.line_color == '#123456'


@pytest.mark.parametrize('bad', [
    {"enabled": "false"}, {"manual_route": []},
    {"manual_route": {"mode": "other", "points": []}},
    {"manual_route": {"mode": "bezier", "points": [{"weight": True, "distance": 1}]}},
    {"manual_route": {"mode": "bezier", "points": [{"weight": 0.5, "distance": float('inf')}]}},
    {"manual_route": {"mode": "bezier", "points": [{"weight": 10**400, "distance": 0}]}},
    {"manual_route": {"mode": "segments", "points": [{"weight": 0.5, "distance": -(10**400)}]}},
])
def test_invalid_route_rejected(client, app, login, map_ids, router_type_id, bad):
    login('testuser')
    link_id = make_link(client, app, map_ids['Own Map'], router_type_id)
    assert client.put(f'/api/link/{link_id}', json=bad).status_code == 400
    with app.app_context():
        assert db.session.get(Link, link_id).manual_route is None


def test_bulk_restore_is_atomic_and_respects_lock(client, app, login, map_ids, router_type_id):
    login('testuser')
    link_id = make_link(client, app, map_ids['Own Map'], router_type_id)
    assert client.put('/api/links/appearance', json=[{"id": link_id, "enabled": False}, {"id": 999999, "enabled": False}]).status_code == 404
    with app.app_context():
        assert db.session.get(Link, link_id).enabled is True
    assert client.put('/api/links/appearance', json=[{"id": link_id, "enabled": False}]).status_code == 200
    with app.app_context():
        from models import Map
        db.session.get(Map, map_ids['Own Map']).is_locked = True
        db.session.commit()
    assert client.put(f'/api/link/{link_id}', json={"enabled": True}).status_code == 403
    assert client.put('/api/links/appearance', json=[{"id": link_id, "enabled": True}]).status_code == 403
