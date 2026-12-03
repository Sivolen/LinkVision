import pytest
from models import db, MapView, UserMapViewDefault, MapLayer, UserMapSettings, Device, Link


def body(**changes):
    return dict(name='Core', zoom=.75, pan_x=120, pan_y=-40, visible_layer_ids=[], is_shared=False, **changes) if not changes else {**body(), **changes}


def test_view_lifecycle_and_display_only(app, client, login, map_ids, emit_recorder):
    uid = login('testuser'); mid = map_ids['Own Map']; base = f'/api/map/{mid}/views'
    with app.app_context():
        layer = MapLayer(map_id=mid, name='Core'); db.session.add(layer); db.session.commit(); lid = layer.id
        device = Device.query.filter_by(map_id=mid).first(); before = (device.x, device.y) if hasattr(device, 'x') else (device.name, device.monitoring_enabled)
    response = client.post(base, json=body(visible_layer_ids=[lid]))
    assert response.status_code == 201
    view = response.get_json(); vid = view['id']; assert view['owner_id'] == uid
    assert emit_recorder == [], 'private bookmarks must not be broadcast'
    assert client.get(f'{base}/{vid}').get_json()['zoom'] == .75
    assert client.put(f'{base}/default', json={'view_id': vid}).status_code == 200
    assert client.get(base).get_json()['default_view_id'] == vid
    assert client.put(f'{base}/{vid}', json={'name':'Renamed'}).status_code == 200
    assert client.put(f'{base}/{vid}', json={'zoom':2, 'pan_x':42}).status_code == 200
    assert client.put(f'{base}/{vid}', json={'is_shared':True}).status_code == 200
    assert emit_recorder[-1]['event'] == 'views_updated'
    assert emit_recorder[-1]['room'] == f'map_{mid}'
    assert set(emit_recorder[-1]['payload']) == {'map_id', 'view_id'}
    assert 'name' not in emit_recorder[-1]['payload'], 'events carry no private bookmark data'
    with app.app_context():
        assert db.session.get(UserMapSettings, (uid, mid)) is None
        assert Device.query.filter_by(map_id=mid).count() == 1
    assert client.delete(f'{base}/{vid}').status_code == 200
    assert client.get(base).get_json()['default_view_id'] is None
    assert client.get(f'{base}/{vid}').status_code == 404
    with app.app_context():
        assert UserMapViewDefault.query.count() == 0


@pytest.mark.parametrize('bad', [ {'name':''}, {'name':'x'*81}, {'zoom':0}, {'zoom':True}, {'zoom':float('inf')}, {'pan_x':None}, {'visible_layer_ids':[True]}, {'visible_layer_ids':[999999]}, {'is_shared':'true'}, {'device_ids':[1]}, {'visible_layer_ids':{}}, {'pan_y':1e10}, {'pan_x':10**400} ])
def test_invalid_views(client, login, map_ids, bad):
    login('testuser')
    assert client.post(f"/api/map/{map_ids['Own Map']}/views", json=body(**bad)).status_code == 400


def test_private_isolation_shared_permissions_and_defaults(app, client, login, map_ids, emit_recorder):
    mid = map_ids['Shared Viewer Map']; base = f'/api/map/{mid}/views'
    login('admin')
    private = client.post(base, json=body()).get_json()['id']
    shared = client.post(base, json=body(is_shared=True)).get_json()['id']
    login('testuser')
    result = client.get(base).get_json()
    assert [v['id'] for v in result['views']] == [shared]
    assert result['views'][0]['can_edit'] is False
    assert client.get(f'{base}/{private}').status_code == 404
    assert client.put(f'{base}/{private}', json={'name':'Stolen'}).status_code == 404
    assert client.post(base, json=body(is_shared=True)).status_code == 403
    own = client.post(base, json=body()).get_json()['id']
    assert client.put(f'{base}/{own}', json={'name':'Own'}).status_code == 200
    assert client.put(f'{base}/{shared}', json={'name':'Denied'}).status_code == 403
    assert client.delete(f'{base}/{shared}').status_code == 403
    assert client.put(f'{base}/default', json={'view_id':private}).status_code == 404
    assert client.put(f'{base}/default', json={'view_id':shared}).status_code == 200
    login('admin')
    assert client.get(base).get_json()['default_view_id'] is None
    assert client.put(f'{base}/{shared}', json={'is_shared':False}).status_code == 200
    login('testuser')
    assert client.get(base).get_json()['default_view_id'] is None
    assert client.delete(f'{base}/default').status_code == 200


def test_editor_can_manage_shared_but_not_others_private(client, login, map_ids):
    mid=map_ids['Shared Editor Map']; base=f'/api/map/{mid}/views'
    login('admin')
    shared=client.post(base,json=body(is_shared=True)).get_json()['id']
    private=client.post(base,json=body()).get_json()['id']
    login('testuser')
    assert client.put(f'{base}/{shared}',json={'name':'Editor'}).status_code == 200
    assert client.delete(f'{base}/{private}').status_code == 404
    assert client.delete(f'{base}/{shared}').status_code == 200


def test_layer_changes_and_foreign_map(app, client, login, map_ids):
    login('testuser'); mid=map_ids['Own Map']; base=f'/api/map/{mid}/views'
    lid=client.post(f'/api/map/{mid}/layers',json={'name':'Old'}).get_json()['id']
    view=client.post(base,json=body(visible_layer_ids=[lid])).get_json()['id']
    client.put(f'/api/map/{mid}/layers/{lid}',json={'name':'New'})
    assert client.get(f'{base}/{view}').get_json()['visible_layer_ids'] == [lid]
    new=client.post(f'/api/map/{mid}/layers',json={'name':'Additional'}).get_json()['id']
    assert new not in client.get(f'{base}/{view}').get_json()['visible_layer_ids']
    client.delete(f'/api/map/{mid}/layers/{lid}')
    assert client.get(f'{base}/{view}').status_code == 200
    assert client.put(f'{base}/{view}',json={'name':'Cleaned'}).get_json()['visible_layer_ids'] == []
    foreign=map_ids['Foreign Map']
    assert client.get(f'/api/map/{foreign}/views').status_code == 403
    assert client.get(f'/api/map/{foreign}/views/{view}').status_code == 403
    assert client.post(base,json=[]).status_code == 400
    assert client.put(f'{base}/default',json={'view_id':True}).status_code == 400


def test_reused_layer_id_stays_hidden_in_existing_view(app, client, login, map_ids):
    login('testuser')
    base = f"/api/map/{map_ids['Own Map']}"
    old_id = client.post(f'{base}/layers', json={'name': 'Old'}).get_json()['id']
    view_id = client.post(f'{base}/views', json=body(visible_layer_ids=[old_id])).get_json()['id']
    assert client.delete(f'{base}/layers/{old_id}').status_code == 200
    assert client.get(f'{base}/views/{view_id}').get_json()['visible_layer_ids'] == []
    with app.app_context():
        # Simulate a dangling reference left by a previous release.
        db.session.get(MapView, view_id).visible_layer_ids = [old_id]
        db.session.commit()
    new_id = client.post(f'{base}/layers', json={'name': 'New'}).get_json()['id']
    assert new_id == old_id
    assert client.get(f'{base}/views/{view_id}').get_json()['visible_layer_ids'] == []


def test_list_checks_map_edit_permission_once(client, login, map_ids, monkeypatch):
    from blueprints.api import views

    login('testuser')
    map_id = map_ids['Own Map']
    base = f'/api/map/{map_id}/views'
    assert client.post(base, json=body(is_shared=True)).status_code == 201
    assert client.post(base, json=body(name='Private')).status_code == 201
    calls = []

    def can_edit(requested_map):
        calls.append(requested_map)
        return True

    monkeypatch.setattr(views, 'can_edit_map', can_edit)
    assert len(client.get(base).get_json()['views']) == 2
    assert calls == [map_id]


def test_locked_map_allows_personal_display_bookmark(client, login, map_ids):
    login('testuser')
    base=f"/api/map/{map_ids['Locked Map']}/views"
    assert client.post(base,json=body()).status_code == 201

def test_map_cleanup_removes_bookmarks_and_defaults(app, client, login, map_ids):
    from services.map_service import delete_map_and_cleanup
    login('testuser'); mid=map_ids['Own Map']; base=f'/api/map/{mid}/views'
    vid=client.post(base,json=body()).get_json()['id']
    client.put(f'{base}/default',json={'view_id':vid})
    with app.app_context():
        delete_map_and_cleanup(mid, app)
        assert db.session.get(MapView, vid) is None
        assert UserMapViewDefault.query.filter_by(map_id=mid).count() == 0
