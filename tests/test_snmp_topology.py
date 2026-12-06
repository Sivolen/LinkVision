"""Atomic reviewed topology batches, without network discovery."""

import copy
from uuid import uuid4
import pytest
from models import (
    Device,
    DeviceType,
    DeviceIP,
    Map,
    MapLayer,
    Link,
    SnmpDiscovery,
    SnmpInterfaceMonitor,
    db,
)


@pytest.fixture
def batch(app, map_ids):
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        dtype = DeviceType.query.first()
        rows = [
            dict(
                local_port=f"p{i}",
                remote_port="eth1",
                local_interface_id=None,
                protocols=["LLDP"],
                chassis_id=f"00:11:22:33:44:{i:02x}",
                chassis_type=4,
                management_ips=[],
                system_name=f"Leaf-{i}",
            )
            for i in range(3)
        ]
        db.session.add(
            SnmpDiscovery(
                device_id=source.id,
                token="batch",
                status="complete",
                results={"neighbors": rows},
            )
        )
        db.session.commit()
        return source.id, dict(
            token="batch",
            request_id=str(uuid4()),
            selections=[
                dict(
                    index=i,
                    device=dict(
                        name=f"Leaf-{i}",
                        type_id=dtype.id,
                        ips=[],
                        monitoring_enabled=False,
                    ),
                )
                for i in range(3)
            ],
        )


def endpoint(batch, action):
    return f"/api/devices/{batch[0]}/snmp/discovery/topology/{action}"


def preview(client, batch, body=None):
    response = client.post(endpoint(batch, "preview"), json=body or batch[1])
    assert response.status_code == 200, response.json
    return response.json


def test_preview_is_read_only_confirm_is_atomic_and_retry_idempotent(
    app, client, login, map_ids, batch, emit_recorder
):
    login("testuser")
    with app.app_context():
        old_count = Device.query.count()
        source = db.session.get(Device, batch[0])
        position = (source.pos_x, source.pos_y)
    review = preview(client, batch)
    assert review["summary"]["devices"] == 3 and review["summary"]["links"] == 3
    with app.app_context():
        assert Device.query.count() == old_count and Link.query.count() == 0
    assert not emit_recorder
    body = {**batch[1], "review": review["review"]}
    response = client.post(endpoint(batch, "confirm"), json=body)
    assert response.status_code == 200, response.json
    assert len(response.json["devices"]) == 3 and len(response.json["links"]) == 3
    repeated = client.post(endpoint(batch, "confirm"), json=body)
    assert repeated.json["replayed"] is True
    assert repeated.json["devices"] == response.json["devices"]
    with app.app_context():
        assert Device.query.count() == old_count + 3 and Link.query.count() == 3
        assert SnmpInterfaceMonitor.query.count() == 0
        assert all(
            not d.monitoring_enabled
            for d in Device.query.filter(
                Device.id != batch[0], Device.map_id == map_ids["Own Map"]
            )
        )
        source = db.session.get(Device, batch[0])
        assert (source.pos_x, source.pos_y) == position
    assert len([e for e in emit_recorder if e["event"] == "snmp_topology_created"]) == 1


def test_bad_row_and_late_service_failure_roll_back_entire_batch(
    app, client, login, batch, monkeypatch, emit_recorder
):
    login("testuser")
    with app.app_context():
        old = Device.query.count()
    body = copy.deepcopy(batch[1])
    body["selections"][2]["device"]["name"] = ""
    assert client.post(endpoint(batch, "preview"), json=body).status_code == 400
    review = preview(client, batch)
    from services import link_service

    original = link_service.create_link
    calls = []

    def fail(*args, **kwargs):
        calls.append(True)
        if len(calls) == 2:
            raise RuntimeError("Controlled failure")
        return original(*args, **kwargs)

    monkeypatch.setattr(link_service, "create_link", fail)
    response = client.post(
        endpoint(batch, "confirm"), json={**batch[1], "review": review["review"]}
    )
    assert response.status_code == 500
    with app.app_context():
        assert Device.query.count() == old and Link.query.count() == 0
        assert not db.session.get(SnmpDiscovery, batch[0]).results.get(
            "topology_batches"
        )
    assert not emit_recorder


def test_review_changes_and_missing_confirmation_are_rejected(
    app, client, login, batch
):
    login("testuser")
    review = preview(client, batch)
    assert client.post(endpoint(batch, "confirm"), json=batch[1]).status_code == 409
    body = copy.deepcopy(batch[1])
    body["review"] = review["review"]
    body["selections"][0]["device"]["name"] = "Changed"
    assert client.post(endpoint(batch, "confirm"), json=body).status_code == 409
    with app.app_context():
        db.session.get(SnmpDiscovery, batch[0]).token = "replaced"
        db.session.commit()
    assert (
        client.post(
            endpoint(batch, "confirm"), json={**batch[1], "review": review["review"]}
        ).status_code
        == 409
    )


def test_same_device_parallel_links_and_layer_assignments(
    app, client, login, map_ids, batch
):
    login("testuser")
    with app.app_context():
        job = db.session.get(SnmpDiscovery, batch[0])
        rows = copy.deepcopy(job.results["neighbors"])
        rows[1]["chassis_id"] = rows[0]["chassis_id"]
        rows[1]["system_name"] = rows[0]["system_name"]
        job.results = {"neighbors": rows}
        layer = MapLayer(map_id=map_ids["Own Map"], name="Created devices")
        db.session.add(layer)
        db.session.commit()
        lid = layer.id
    body = copy.deepcopy(batch[1])
    body["selections"][1]["device"] = body["selections"][0]["device"].copy()
    for row in body["selections"]:
        row["layer_ids"] = [lid]
    review = preview(client, batch, body)
    assert review["summary"]["devices"] == 2 and review["summary"]["links"] == 3
    result = client.post(
        endpoint(batch, "confirm"), json={**body, "review": review["review"]}
    )
    assert result.status_code == 200, result.json
    assert len(result.json["devices"]) == 2 and len(result.json["links"]) == 3
    with app.app_context():
        assert all(
            [l.id for l in db.session.get(Device, d["id"]).map_layers] == [lid]
            for d in result.json["devices"]
        )
    # New request after success must match created identities and create nothing.
    body["request_id"] = str(uuid4())
    review = preview(client, batch, body)
    assert review["summary"]["devices"] == 0 and review["summary"]["links"] == 0


def test_access_lock_foreign_target_layers_and_invalid_data(
    app, client, login, map_ids, batch
):
    login("admin")
    with app.app_context():
        mid = db.session.get(Device, batch[0]).map_id
        db.session.get(Map, mid).is_locked = True
        db.session.commit()
    assert client.post(endpoint(batch, "preview"), json=batch[1]).status_code == 403
    with app.app_context():
        db.session.get(Map, mid).is_locked = False
        db.session.commit()
        foreign = Device.query.filter_by(map_id=map_ids["Foreign Map"]).first().id
    login("testuser")
    for changes in [
        {"index": True},
        {"target_device_id": foreign, "device": None},
        {"layer_ids": [999999]},
        {"device": {"name": "Invalid", "ips": ["bad"], "type_id": 1}},
    ]:
        body = copy.deepcopy(batch[1])
        body["selections"][0].update(changes)
        assert client.post(endpoint(batch, "preview"), json=body).status_code == 400
    login("admin")
    with app.app_context():
        job = db.session.get(SnmpDiscovery, batch[0])
        job.results = {**job.results, "ignored_keys": ["unused"]}
        db.session.commit()
    assert (
        client.post(
            endpoint(batch, "preview"), json={"token": "batch", "selections": []}
        ).status_code
        == 400
    )


def test_existing_reverse_connection_is_reused_in_mixed_batch(
    app, client, login, map_ids, batch
):
    login("testuser")
    with app.app_context():
        target = Device(map_id=map_ids["Own Map"], name="Existing target")
        db.session.add(target)
        db.session.flush()
        db.session.add(DeviceIP(device_id=target.id, ip_address="192.0.2.9"))
        db.session.add(
            Link(
                map_id=target.map_id,
                source_device_id=target.id,
                target_device_id=batch[0],
                source_interface="eth1",
                target_interface="p0",
            )
        )
        job = db.session.get(SnmpDiscovery, batch[0])
        rows = copy.deepcopy(job.results["neighbors"])
        rows[0]["management_ips"] = ["192.0.2.9"]
        job.results = {"neighbors": rows}
        db.session.commit()
    review = preview(client, batch)
    assert review["summary"]["devices"] == 2 and review["summary"]["links"] == 2
    assert review["summary"]["existing_links"] == 1
    result = client.post(
        endpoint(batch, "confirm"), json={**batch[1], "review": review["review"]}
    )
    assert result.status_code == 200, result.json
    with app.app_context():
        assert Link.query.count() == 3


def test_same_identity_conflicting_options_and_duplicate_ips_are_rejected(
    app, client, login, batch
):
    login("testuser")
    body = copy.deepcopy(batch[1])
    for row in body["selections"]:
        row["device"]["ips"] = ["2001:db8::1"]
    assert client.post(endpoint(batch, "preview"), json=body).status_code == 400
    with app.app_context():
        job = db.session.get(SnmpDiscovery, batch[0])
        rows = copy.deepcopy(job.results["neighbors"])
        rows[1]["chassis_id"] = rows[0]["chassis_id"]
        job.results = {"neighbors": rows}
        db.session.commit()
    assert client.post(endpoint(batch, "preview"), json=batch[1]).status_code == 400


def test_bounded_hundred_result_batch_and_matching_is_batched(
    app, client, login, batch, monkeypatch
):
    from services import snmp_discovery

    login("testuser")
    with app.app_context():
        job = db.session.get(SnmpDiscovery, batch[0])
        original = job.results["neighbors"][0]
        rows = [
            {**original, "local_port": f"p{i}", "chassis_id": f"00:aa:bb:cc:dd:{i:02x}"}
            for i in range(100)
        ]
        job.results = {"neighbors": rows}
        db.session.commit()
    body = copy.deepcopy(batch[1])
    body["selections"] = [
        {
            "index": i,
            "device": {**batch[1]["selections"][0]["device"], "name": f"Leaf-{i}"},
        }
        for i in range(100)
    ]
    calls = []
    original_match = snmp_discovery.match_topology

    def matching(*args, **kwargs):
        calls.append(len(args[1]))
        return original_match(*args, **kwargs)

    monkeypatch.setattr(snmp_discovery, "match_topology", matching)
    review = preview(client, batch, body)
    assert calls == [100] and review["summary"]["devices"] == 100
    response = client.post(
        endpoint(batch, "confirm"), json={**body, "review": review["review"]}
    )
    assert response.status_code == 200, response.json
    assert len(response.json["devices"]) == 100 and len(response.json["links"]) == 100
    assert len({(d["pos_x"], d["pos_y"]) for d in response.json["devices"]}) == 100
    body["selections"].append(copy.deepcopy(body["selections"][-1]))
    assert client.post(endpoint(batch, "preview"), json=body).status_code == 400
