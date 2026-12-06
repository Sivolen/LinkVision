"""Reviewed port updates preserve geometry, history and monitoring ownership."""

import copy
from datetime import datetime
from uuid import uuid4
import pytest
from cryptography.fernet import Fernet
from models import (
    Device,
    DeviceIP,
    Map,
    Link,
    MapLayer,
    SnmpDiscovery,
    SnmpInterface,
    SnmpInterfaceMonitor,
    SnmpLinkInterface,
    SnmpInterfaceHistory,
    db,
)
from services import snmp_configuration


@pytest.fixture
def reconcile(app, map_ids):
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        target = Device(map_id=source.map_id, name="Target", pos_x=250, pos_y=100)
        db.session.add(target)
        db.session.flush()
        db.session.add(DeviceIP(device_id=target.id, ip_address="192.0.2.2"))
        edges = []
        for i in range(2):
            edge = Link(
                map_id=source.map_id,
                source_device_id=source.id,
                target_device_id=target.id,
                source_interface=f"old{i}",
                target_interface=f"remote-old{i}",
                line_color="#123456",
                line_width=4,
                line_style="dashed",
                font_size=14,
                enabled=False,
                manual_route={
                    "mode": "segments",
                    "points": [{"weight": 0.4, "distance": 20}],
                },
            )
            db.session.add(edge)
            edges.append(edge)
        db.session.flush()
        layer = MapLayer(map_id=source.map_id, name="Physical")
        db.session.add(layer)
        db.session.flush()
        edges[0].map_layers = [layer]
        rows = [
            dict(
                local_port=f"new{i}",
                remote_port=f"remote-new{i}",
                local_interface_id=None,
                chassis_type=4,
                chassis_id="001122334455",
                management_ips=["192.0.2.2"],
                system_name="Target",
                protocols=["LLDP"],
            )
            for i in range(2)
        ]
        db.session.add(
            SnmpDiscovery(
                device_id=source.id,
                token="reconcile",
                status="complete",
                results={"neighbors": rows},
            )
        )
        db.session.commit()
        return dict(
            source=source.id,
            target=target.id,
            map=source.map_id,
            links=[e.id for e in edges],
            layer=layer.id,
        )


def body(state, **extra):
    return dict(
        token="reconcile",
        request_id=str(uuid4()),
        selections=[dict(index=0, update_link_id=state["links"][0], **extra)],
    )


def url(state, action):
    return f"/api/devices/{state['source']}/snmp/discovery/topology/{action}"


def review(client, state, data):
    response = client.post(url(state, "preview"), json=data)
    assert response.status_code == 200, response.json
    return response.json


def confirm(client, state, data):
    response = review(client, state, data)
    return client.post(
        url(state, "confirm"), json={**data, "review": response["review"]}
    )


def test_update_preserves_everything_except_ports_and_replays(
    app, client, login, reconcile
):
    login("testuser")
    data = body(reconcile)
    checked = review(client, reconcile, data)
    assert checked["summary"]["updated_links"] == 1 and checked["summary"]["links"] == 0
    assert checked["updates"][0]["before"]["source_interface"] == "old0"
    assert checked["updates"][0]["after"]["source_interface"] == "new0"
    with app.app_context():
        assert db.session.get(Link, reconcile["links"][0]).source_interface == "old0"
    response = client.post(
        url(reconcile, "confirm"), json={**data, "review": checked["review"]}
    )
    assert response.status_code == 200, response.json
    assert len(response.json["updated_links"]) == 1 and response.json["links"] == []
    repeated = client.post(
        url(reconcile, "confirm"), json={**data, "review": checked["review"]}
    )
    assert repeated.json["replayed"] is True
    with app.app_context():
        edge = db.session.get(Link, reconcile["links"][0])
        assert (edge.source_interface, edge.target_interface) == ("new0", "remote-new0")
        assert (
            edge.line_color,
            edge.line_width,
            edge.line_style,
            edge.font_size,
            edge.enabled,
        ) == ("#123456", 4, "dashed", 14, False)
        assert edge.manual_route == {
            "mode": "segments",
            "points": [{"weight": 0.4, "distance": 20}],
        }
        assert [l.id for l in edge.map_layers] == [reconcile["layer"]]
        assert Link.query.count() == 2 and (edge.target.pos_x, edge.target.pos_y) == (
            250,
            100,
        )


def test_reverse_direction_keeps_endpoint_order(app, client, login, reconcile):
    login("testuser")
    with app.app_context():
        edge = db.session.get(Link, reconcile["links"][0])
        edge.source_device_id, edge.target_device_id = (
            reconcile["target"],
            reconcile["source"],
        )
        db.session.commit()
    result = confirm(client, reconcile, body(reconcile))
    assert result.status_code == 200, result.json
    changed = result.json["updated_links"][0]
    assert (
        changed["source_interface"] == "remote-new0"
        and changed["target_interface"] == "new0"
    )
    assert changed["source_device_id"] == reconcile["target"]


def add_binding(state, side="source", name="old0", enabled=True, standalone=False):
    did = state["source"] if side == "source" else state["target"]
    interface = SnmpInterface(
        device_id=did, if_index=1, name=name, details={}, active=True
    )
    db.session.add(interface)
    db.session.flush()
    db.session.add(
        SnmpInterfaceMonitor(
            interface_id=interface.id, standalone=standalone, latest={"state": "up"}
        )
    )
    db.session.add(
        SnmpLinkInterface(
            link_id=state["links"][0],
            side=side,
            interface_id=interface.id,
            enabled=enabled,
        )
    )
    db.session.commit()
    return interface.id


def test_default_detaches_wrong_binding_without_deleting_shared_monitor(
    app, client, login, reconcile, emit_recorder
):
    login("testuser")
    with app.app_context():
        iid = add_binding(reconcile, standalone=True)
        db.session.add(
            SnmpInterfaceHistory(
                interface_id=iid,
                timestamp=datetime.now(),
                metrics={"state": "up", "rx_bps": 100},
            )
        )
        db.session.add(
            SnmpLinkInterface(
                link_id=reconcile["links"][1],
                side="source",
                interface_id=iid,
                enabled=True,
            )
        )
        db.session.commit()
    checked = review(client, reconcile, body(reconcile))
    assert checked["summary"]["detached_bindings"] == 1
    result = confirm(client, reconcile, body(reconcile))
    assert result.status_code == 200, result.json
    with app.app_context():
        assert (
            db.session.get(SnmpLinkInterface, (reconcile["links"][0], "source")) is None
        )
        assert db.session.get(
            SnmpLinkInterface, (reconcile["links"][1], "source")
        ).enabled
        assert db.session.get(SnmpInterfaceMonitor, iid).standalone
        assert SnmpInterfaceHistory.query.filter_by(interface_id=iid).count() == 1
    assert any(e["event"] == "snmp_bindings_updated" for e in emit_recorder)


def test_matching_binding_is_preserved_and_explicit_rebind_retains_enabled(
    app, client, login, reconcile
):
    login("testuser")
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        old = add_binding(reconcile, side="target", name="remote-new0")
        original = add_binding(reconcile, enabled=False)
        new = SnmpInterface(
            device_id=reconcile["source"],
            if_index=2,
            name="new0",
            details={},
            active=True,
        )
        db.session.add(new)
        db.session.commit()
        new_id = new.id
    checked = review(client, reconcile, body(reconcile, rebind_snmp=True))
    assert [b["action"] for b in checked["updates"][0]["bindings"]] == [
        "rebind",
        "keep",
    ]
    result = confirm(client, reconcile, body(reconcile, rebind_snmp=True))
    assert result.status_code == 200, result.json
    with app.app_context():
        binding = db.session.get(SnmpLinkInterface, (reconcile["links"][0], "source"))
        assert binding.interface_id == new_id and binding.enabled is False
        assert (
            db.session.get(
                SnmpLinkInterface, (reconcile["links"][0], "target")
            ).interface_id
            == old
        )
        assert db.session.get(SnmpInterfaceMonitor, original) is not None


def test_rebind_unknown_or_ambiguous_interface_never_guesses(
    app, client, login, reconcile
):
    login("testuser")
    with app.app_context():
        add_binding(reconcile)
    assert (
        client.post(
            url(reconcile, "preview"), json=body(reconcile, rebind_snmp=True)
        ).status_code
        == 400
    )
    with app.app_context():
        for index in (2, 3):
            db.session.add(
                SnmpInterface(
                    device_id=reconcile["source"],
                    if_index=index,
                    name="new0",
                    details={},
                    active=True,
                )
            )
        db.session.commit()
    assert (
        client.post(
            url(reconcile, "preview"), json=body(reconcile, rebind_snmp=True)
        ).status_code
        == 400
    )


def test_duplicate_parallel_target_and_stale_review_are_rejected(
    app, client, login, reconcile
):
    login("testuser")
    data = body(reconcile)
    checked = review(client, reconcile, data)
    with app.app_context():
        db.session.get(Link, reconcile["links"][0]).source_interface = (
            "edited-elsewhere"
        )
        db.session.commit()
    assert (
        client.post(
            url(reconcile, "confirm"), json={**data, "review": checked["review"]}
        ).status_code
        == 409
    )
    with app.app_context():
        other = db.session.get(Link, reconcile["links"][1])
        other.source_interface = "new0"
        other.target_interface = "remote-new0"
        db.session.commit()
    assert (
        client.post(url(reconcile, "preview"), json=body(reconcile)).status_code == 400
    )


def test_invalid_or_foreign_link_and_map_lock(app, client, login, map_ids, reconcile):
    login("testuser")
    for fields in [
        dict(update_link_id=True),
        dict(update_link_id=999999),
        dict(rebind_snmp="true"),
        dict(create_link=True),
    ]:
        data = body(reconcile)
        data["selections"][0].update(fields)
        assert client.post(url(reconcile, "preview"), json=data).status_code == 400
    login("admin")
    with app.app_context():
        db.session.get(Map, reconcile["map"]).is_locked = True
        db.session.commit()
    assert (
        client.post(url(reconcile, "preview"), json=body(reconcile)).status_code == 403
    )


def test_second_update_failure_rolls_back_first_ports_and_binding_changes(
    app, client, login, reconcile, monkeypatch, emit_recorder
):
    from services import link_service

    login("testuser")
    with app.app_context():
        iid = add_binding(reconcile)
    data = body(reconcile)
    data["selections"].append(dict(index=1, update_link_id=reconcile["links"][1]))
    checked = review(client, reconcile, data)
    original = link_service.update_link
    calls = []

    def fail(*args, **kwargs):
        calls.append(True)
        if len(calls) == 2:
            raise RuntimeError("Controlled failure")
        return original(*args, **kwargs)

    monkeypatch.setattr(link_service, "update_link", fail)
    result = client.post(
        url(reconcile, "confirm"), json={**data, "review": checked["review"]}
    )
    assert result.status_code == 500
    with app.app_context():
        assert db.session.get(Link, reconcile["links"][0]).source_interface == "old0"
        assert (
            db.session.get(
                SnmpLinkInterface, (reconcile["links"][0], "source")
            ).interface_id
            == iid
        )
        assert not db.session.get(SnmpDiscovery, reconcile["source"]).results.get(
            "topology_batches"
        )
    assert not emit_recorder


def test_enabled_rebind_validates_policy_and_uses_one_shared_monitor(
    app, client, login, reconcile
):
    from services.snmp_monitoring import active_monitors

    login("testuser")
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        db.session.add(DeviceIP(device_id=reconcile["source"], ip_address="192.0.2.1"))
        db.session.commit()
        snmp_configuration.save_profile(
            {
                "options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]},
                "secrets": {"community": "fixture-only"},
            }
        )
        old = add_binding(reconcile)
        port = SnmpInterface(
            device_id=reconcile["source"],
            if_index=2,
            name="new0",
            details={},
            active=True,
        )
        db.session.add(port)
        db.session.commit()
        new_id = port.id
    data = body(reconcile, rebind_snmp=True)
    checked = review(client, reconcile, data)
    assert checked["summary"]["monitored_interfaces"] == 1
    with app.app_context():
        snmp_configuration.save_profile({"options": {"enabled": False}})
    assert (
        client.post(
            url(reconcile, "confirm"), json={**data, "review": checked["review"]}
        ).status_code
        == 400
    )
    with app.app_context():
        assert (
            db.session.get(
                SnmpLinkInterface, (reconcile["links"][0], "source")
            ).interface_id
            == old
        )
        snmp_configuration.save_profile({"options": {"enabled": True}})
    result = confirm(client, reconcile, data)
    assert result.status_code == 200, result.json
    with app.app_context():
        binding = db.session.get(SnmpLinkInterface, (reconcile["links"][0], "source"))
        assert binding.interface_id == new_id and binding.enabled
        assert [m.interface_id for m in active_monitors().all()] == [new_id]


def test_batch_cannot_create_and_update_the_same_physical_connection(
    app, client, login, reconcile
):
    login("testuser")
    with app.app_context():
        job = db.session.get(SnmpDiscovery, reconcile["source"])
        rows = copy.deepcopy(job.results["neighbors"])
        rows[1] = rows[0].copy()
        job.results = {"neighbors": rows}
        db.session.commit()
    for first in (True, False):
        data = body(reconcile)
        extra = dict(index=1, target_device_id=reconcile["target"])
        data["selections"].insert(0 if first else 1, extra)
        assert client.post(url(reconcile, "preview"), json=data).status_code == 400
