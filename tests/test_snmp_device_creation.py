"""Atomic user-confirmed topology creation through the existing device API."""

from models import (
    Device,
    DeviceType,
    DeviceIP,
    Link,
    MapLayer,
    SnmpDiscovery,
    SnmpInterfaceMonitor,
    db,
)
from services import snmp_discovery


def test_locked_map_blocks_snmp_mutations_for_admin(app, client, login, map_ids):
    from models import Map, SnmpInterface

    login("admin")
    body = creation_request(app, map_ids["Own Map"])
    did = body["discovery"]["device_id"]
    with app.app_context():
        interface = SnmpInterface(
            device_id=did, if_index=1, name="port", details={}, active=True
        )
        db.session.add(interface)
        db.session.get(Map, map_ids["Own Map"]).is_locked = True
        db.session.commit()
        iid = interface.id
    assert client.post("/api/device", json=body).status_code == 403
    assert (
        client.put(f"/api/devices/{did}/snmp", json={"mode": "disabled"}).status_code
        == 403
    )
    assert client.post(f"/api/devices/{did}/snmp/discovery").status_code == 403
    assert (
        client.put(
            f"/api/devices/{did}/snmp/discovery/ignored",
            json={"token": "new-device", "index": 0, "ignored": True},
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"/api/interfaces/{iid}/snmp/monitor", json={"enabled": True}
        ).status_code
        == 403
    )


def creation_request(app, mid, **observation):
    with app.app_context():
        source = Device.query.filter_by(map_id=mid).first()
        row = dict(
            local_port="Ethernet1",
            remote_port="Ethernet49",
            local_interface_id=None,
            protocols=["LLDP"],
            chassis_id="00:11:22:33:44:55",
            chassis_type=4,
            management_ips=[],
            system_name="New leaf",
        )
        row.update(observation)
        db.session.add(
            SnmpDiscovery(
                device_id=source.id,
                token="new-device",
                status="complete",
                results={"neighbors": [row]},
            )
        )
        db.session.commit()
        return dict(
            map_id=mid,
            type_id=DeviceType.query.first().id,
            name="New leaf",
            ips=[],
            monitoring_enabled=False,
            discovery=dict(
                device_id=source.id, token="new-device", index=0, create_link=True
            ),
        )


def test_create_once_without_ip_with_layers(app, client, login, map_ids, emit_recorder):
    login("testuser")
    body = creation_request(app, map_ids["Own Map"])
    with app.app_context():
        source = db.session.get(Device, body["discovery"]["device_id"])
        before = (source.pos_x, source.pos_y)
        layer = MapLayer(map_id=source.map_id, name="Discovery layer")
        db.session.add(layer)
        db.session.commit()
        lid = layer.id
    body["discovery"]["layer_ids"] = [lid]
    response = client.post("/api/device", json=body)
    assert response.status_code == 201, response.json
    assert len(response.json["links"]) == 1
    with app.app_context():
        device = db.session.get(Device, response.json["id"])
        assert not device.ips and device.monitoring_enabled is False
        assert (device.pos_x, device.pos_y) == (before[0] + 100, before[1] + 100)
        assert [layer.id for layer in device.map_layers] == [lid]
        link = Link.query.filter_by(target_device_id=device.id).one()
        assert (link.source_interface, link.target_interface) == (
            "Ethernet1",
            "Ethernet49",
        )
        assert [layer.id for layer in link.map_layers] == [lid]
        assert SnmpInterfaceMonitor.query.count() == 0
    result = client.get(
        f"/api/devices/{body['discovery']['device_id']}/snmp/discovery"
    ).json
    assert result["neighbors"][0]["status"] == "confirmed"
    assert result["neighbors"][0]["target_device_id"] == response.json["id"]
    assert "created_devices" not in result
    assert client.post("/api/device", json=body).status_code == 400
    assert len([e for e in emit_recorder if e["event"] == "device_created"]) == 1
    assert len([e for e in emit_recorder if e["event"] == "link_created"]) == 1
    # An intentional deletion must allow recreating the observation later.
    with app.app_context():
        db.session.delete(db.session.get(Device, response.json["id"]))
        db.session.commit()
    assert client.post("/api/device", json=body).status_code == 201


def test_rollback_when_link_fails(
    app, client, login, map_ids, monkeypatch, emit_recorder
):
    from services import link_service

    login("testuser")
    body = creation_request(app, map_ids["Own Map"])
    with app.app_context():
        count = Device.query.count()

    def failed(*args, **kwargs):
        raise RuntimeError("Synthetic transaction failure")

    monkeypatch.setattr(link_service, "create_link", failed)
    assert client.post("/api/device", json=body).status_code == 500
    with app.app_context():
        assert Device.query.count() == count
        assert Link.query.filter_by(map_id=map_ids["Own Map"]).count() == 0
        assert (
            "created_devices"
            not in db.session.get(SnmpDiscovery, body["discovery"]["device_id"]).results
        )
    assert not emit_recorder


def test_without_link_and_user_supplied_ip(app, client, login, map_ids):
    login("testuser")
    body = creation_request(app, map_ids["Own Map"], local_port="", remote_port="")
    body["ips"] = ["192.0.2.23"]
    body["discovery"]["create_link"] = False
    response = client.post("/api/device", json=body)
    assert response.status_code == 201, response.json
    assert response.json["links"] == []
    with app.app_context():
        assert (
            db.session.get(Device, response.json["id"]).ips[0].ip_address
            == "192.0.2.23"
        )


def test_stale_foreign_ignored_and_locked(app, client, login, map_ids):
    from models import Map

    login("testuser")
    body = creation_request(app, map_ids["Own Map"])
    original = dict(body["discovery"])
    for fields in [
        {"type_id": []},
        {"ips": "192.0.2.1"},
        {"monitoring_enabled": "false"},
        {"group_id": True},
    ]:
        assert client.post("/api/device", json={**body, **fields}).status_code == 400
    for changes in [
        {"token": "old"},
        {"index": 999},
        {"index": True},
        {"device_id": 999999},
    ]:
        body["discovery"] = {**original, **changes}
        assert client.post("/api/device", json=body).status_code == 400
    body["discovery"] = original
    with app.app_context():
        job = db.session.get(SnmpDiscovery, original["device_id"])
        job.results = {
            **job.results,
            "ignored_keys": [snmp_discovery.result_key(job.results["neighbors"][0])],
        }
        db.session.commit()
    assert client.post("/api/device", json=body).status_code == 400
    with app.app_context():
        db.session.get(Map, map_ids["Own Map"]).is_locked = True
        db.session.commit()
    assert client.post("/api/device", json=body).status_code == 403


def test_existing_ip_and_foreign_layer(app, client, login, map_ids):
    login("testuser")
    body = creation_request(app, map_ids["Own Map"])
    with app.app_context():
        existing = Device(map_id=map_ids["Own Map"], name="Existing")
        db.session.add(existing)
        db.session.flush()
        db.session.add(DeviceIP(device_id=existing.id, ip_address="2001:db8::1"))
        layer = MapLayer(map_id=map_ids["Foreign Map"], name="Foreign")
        db.session.add(layer)
        db.session.commit()
        lid = layer.id
    body["ips"] = ["2001:0db8:0:0:0:0:0:1"]
    assert client.post("/api/device", json=body).status_code == 400
    body["ips"] = []
    body["discovery"]["layer_ids"] = [lid]
    assert client.post("/api/device", json=body).status_code == 400


def test_second_source_matches_confirmed_chassis_without_ip(
    app, client, login, map_ids
):
    login("testuser")
    body = creation_request(app, map_ids["Own Map"])
    result = client.post("/api/device", json=body)
    assert result.status_code == 201
    with app.app_context():
        db.session.delete(db.session.get(Device, body["discovery"]["device_id"]))
        db.session.commit()
        second = Device(map_id=map_ids["Own Map"], name="Second source")
        db.session.add(second)
        db.session.flush()
        did = second.id
        row = dict(
            local_port="port3",
            remote_port="Ethernet50",
            local_interface_id=None,
            protocols=["LLDP"],
            chassis_id="00:11:22:33:44:55",
            chassis_type=4,
            management_ips=[],
            system_name="A changed name",
        )
        db.session.add(
            SnmpDiscovery(
                device_id=did,
                token="second",
                status="complete",
                results={"neighbors": [row]},
            )
        )
        db.session.commit()
    observed = client.get(f"/api/devices/{did}/snmp/discovery").json["neighbors"][0]
    assert observed["target_device_id"] == result.json["id"]
    assert observed["status"] == "new_link"
    body["discovery"] = {
        "device_id": did,
        "token": "second",
        "index": 0,
        "create_link": True,
    }
    assert client.post("/api/device", json=body).status_code == 400
