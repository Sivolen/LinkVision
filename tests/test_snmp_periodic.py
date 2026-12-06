"""Schedule and inventory integration with controlled replies, no SNMP packets."""

import time
from datetime import datetime
from threading import BoundedSemaphore
import pytest
from cryptography.fernet import Fernet
from models import (
    Device,
    DeviceIP,
    Map,
    SnmpConfiguration,
    SnmpDeviceSchedule,
    SnmpDiscovery,
    SnmpInterface,
    Link,
    db,
)
from services import (
    snmp_configuration as settings,
    snmp_periodic as periodic,
    snmp_inventory as inventory,
    snmp_jobs as jobs,
)


@pytest.fixture
def setup_schedule(app, map_ids, monkeypatch):
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    calls = []
    monkeypatch.setattr(jobs, "_slots", BoundedSemaphore(4))
    monkeypatch.setattr(
        jobs._executor, "submit", lambda fn, *args: calls.append((fn, args))
    )
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        second = Device(map_id=source.map_id, name="Second")
        db.session.add(second)
        db.session.flush()
        db.session.add_all(
            [
                DeviceIP(device_id=source.id, ip_address="192.0.2.1"),
                DeviceIP(device_id=second.id, ip_address="192.0.2.2"),
            ]
        )
        port = SnmpInterface(
            device_id=source.id,
            if_index=1,
            name="eth0",
            description="port",
            mac="001122334455",
            active=True,
            details={},
        )
        db.session.add(port)
        db.session.commit()
        settings.save_profile(
            {
                "options": {
                    "enabled": True,
                    "allowed_networks": ["192.0.2.0/24"],
                    "reconciliation_enabled": True,
                    "reconciliation_interval": 300,
                    "reconciliation_map_ids": [source.map_id],
                    "interface_refresh": 300,
                },
                "secrets": {"community": "fixture-only"},
            }
        )
        return source.id, second.id, port.id, calls


def force_due(app, now):
    periodic.plan(app, now=now, force=True)
    with app.app_context():
        SnmpDeviceSchedule.query.update(
            {
                SnmpDeviceSchedule.next_discovery: now - 1,
                SnmpDeviceSchedule.next_inventory: now - 1,
            }
        )
        db.session.commit()


def test_off_by_default_and_explicit_scope_validation(app, client, login, map_ids):
    assert settings.DEFAULTS["reconciliation_enabled"] is False
    assert settings.DEFAULTS["interface_refresh_enabled"] is False
    periodic.plan(app, force=True)
    with app.app_context():
        assert SnmpDeviceSchedule.query.count() == 0
    login("admin")
    url = "/api/snmp/settings"
    assert (
        client.put(url, json={"options": {"reconciliation_enabled": True}}).status_code
        == 400
    )
    assert (
        client.put(
            url, json={"options": {"reconciliation_map_ids": [999999]}}
        ).status_code
        == 400
    )
    assert (
        client.put(
            url, json={"options": {"reconciliation_device_ids": [True]}}
        ).status_code
        == 400
    )
    assert (
        client.put(url, json={"options": {"management_ip": "192.0.2.1"}}).status_code
        == 400
    )
    assert client.get("/api/snmp/schedule-targets").status_code == 200
    login("testuser")
    assert client.get("/api/snmp/schedule-targets").status_code == 403


def test_periodic_scope_busy_and_durable_due_times(app, map_ids, setup_schedule):
    source, second, _, calls = setup_schedule
    now = time.time() + 1000
    force_due(app, now)
    with app.app_context():
        other = Device.query.filter_by(map_id=map_ids["Foreign Map"]).first()
        other_id = other.id
        db.session.add(DeviceIP(device_id=other_id, ip_address="192.0.2.3"))
        jobs.start(app, db.session.get(Device, second))
        db.session.commit()
    periodic.plan(app, now=now, force=True)
    with app.app_context():
        assert db.session.get(SnmpDiscovery, source).priority == -1
        assert db.session.get(SnmpDiscovery, second).priority == 1
        assert db.session.get(SnmpDiscovery, other_id) is None
        token = db.session.get(SnmpDiscovery, source).token
        assert db.session.get(SnmpDeviceSchedule, source).next_discovery > now
    periodic.plan(app, now=now, force=True)
    with app.app_context():
        assert db.session.get(SnmpDiscovery, source).token == token
    assert not calls, "Planning must not issue network requests"


def test_disable_after_queue_cancels_without_transport(
    app, map_ids, setup_schedule, monkeypatch
):
    source, _, _, calls = setup_schedule
    now = time.time() + 1000
    force_due(app, now)
    periodic.plan(app, now=now, force=True)

    async def forbidden(*args):
        pytest.fail("Disabled automatic discovery contacted transport")

    monkeypatch.setattr(jobs.snmp_discovery, "discover", forbidden)
    with app.app_context():
        settings.save_profile({"options": {"reconciliation_enabled": False}})
    jobs.dispatch(app)
    for fn, args in calls:
        fn(*args)
    with app.app_context():
        assert db.session.get(SnmpDiscovery, source).status == "cancelled"


def test_periodic_results_report_observations_without_topology_changes(
    app, map_ids, setup_schedule, monkeypatch
):
    source, _, _, calls = setup_schedule
    now = time.time() + 1000
    first = dict(
        local_port="p1",
        remote_port="p2",
        chassis_id="001122334455",
        chassis_type=4,
        protocols=["LLDP"],
        management_ips=[],
        system_name="Leaf",
    )
    second = {**first, "local_port": "p3", "remote_port": "p4"}
    with app.app_context():
        db.session.add(
            SnmpDiscovery(
                device_id=source,
                token="previous",
                status="complete",
                updated_at=datetime.fromtimestamp(now - 1000),
                results={"neighbors": [first], "protocols": ["LLDP"]},
            )
        )
        db.session.commit()
    force_due(app, now)
    periodic.plan(app, now=now, force=True)

    async def found(*args):
        return {
            "neighbors": [first, second],
            "protocols": ["LLDP"],
            "unavailable_protocols": [],
        }

    monkeypatch.setattr(jobs.snmp_discovery, "discover", found)
    jobs.dispatch(app)
    for fn, args in calls:
        fn(*args)
    with app.app_context():
        row = db.session.get(SnmpDiscovery, source)
        assert row.results["scheduled"] is True
        assert row.results["changes"] == {"baseline": True, "added": 1, "missing": 0}
        assert Device.query.filter_by(map_id=map_ids["Own Map"]).count() == 2
        assert Link.query.filter_by(map_id=map_ids["Own Map"]).count() == 0


def test_inventory_lease_and_stable_interface_id(
    app, map_ids, setup_schedule, monkeypatch, emit_recorder
):
    source, _, port_id, _ = setup_schedule
    with app.app_context():
        token = inventory.acquire_manual(db.session.get(Device, source))
        with pytest.raises(ValueError, match="already refreshing"):
            inventory.acquire_manual(db.session.get(Device, source))

    async def found(config):
        return [dict(if_index=22, name="eth0", description="port", mac="001122334455")]

    monkeypatch.setattr(inventory.snmp_interfaces, "discover", found)
    assert inventory.execute(app, source, token, map_ids["Own Map"]) is True
    with app.app_context():
        assert db.session.get(SnmpInterface, port_id).if_index == 22
        row = db.session.get(SnmpDeviceSchedule, source)
        assert row.inventory_status == "complete" and row.inventory_success
        assert row.next_inventory > row.inventory_success
    assert any(
        e["event"] == "snmp_inventory_updated"
        and e["room"] == f"map_{map_ids['Own Map']}"
        for e in emit_recorder
    )


@pytest.mark.parametrize("change", ["token", "address", "lock", "empty", "ambiguous"])
def test_inventory_discards_invalid_results_and_keeps_old_inventory(
    app, map_ids, setup_schedule, monkeypatch, change
):
    source, _, port_id, _ = setup_schedule
    with app.app_context():
        token = inventory.acquire_manual(db.session.get(Device, source))

    async def found(config):
        if change == "token":
            row = db.session.get(SnmpDeviceSchedule, source)
            row.inventory_token = "replacement"
            db.session.commit()
        if change == "address":
            settings.save_profile(
                {"mode": "individual", "options": {"management_ip": "192.0.2.9"}},
                source,
            )
        if change == "lock":
            db.session.get(Map, map_ids["Own Map"]).is_locked = True
            db.session.commit()
        rows = [dict(if_index=22, name="eth0", description="port", mac="001122334455")]
        return [] if change == "empty" else rows * 2 if change == "ambiguous" else rows

    monkeypatch.setattr(inventory.snmp_interfaces, "discover", found)
    assert inventory.execute(app, source, token, map_ids["Own Map"]) is False
    with app.app_context():
        assert db.session.get(SnmpInterface, port_id).if_index == 1
        assert db.session.get(SnmpInterface, port_id).active is True
        row = db.session.get(SnmpDeviceSchedule, source)
        if change == "token":
            assert (
                row.inventory_token == "replacement"
                and row.inventory_status == "running"
            )
        else:
            assert row.inventory_status in {"cancelled", "failed", "unsupported"}


def test_inventory_scheduler_reuses_shared_pool_and_only_known_devices(
    app, map_ids, setup_schedule, monkeypatch
):
    source, second, _, calls = setup_schedule
    now = time.time() + 1000
    with app.app_context():
        settings.save_profile(
            {
                "options": {
                    "reconciliation_enabled": False,
                    "interface_refresh_enabled": True,
                    "max_workers": 1,
                }
            }
        )
    force_due(app, now)
    periodic.plan(app, now=now, force=True)

    async def found(config):
        return [dict(if_index=2, name="eth0", description="port", mac="001122334455")]

    monkeypatch.setattr(inventory.snmp_interfaces, "discover", found)
    jobs.dispatch(app)
    assert len(calls) == 1 and calls[0][0] == jobs.run_inventory
    fn, args = calls.pop()
    fn(*args)
    with app.app_context():
        assert db.session.get(SnmpDeviceSchedule, source).inventory_status == "complete"
        assert db.session.get(SnmpDeviceSchedule, second) is None


def test_inventory_api_and_global_policy_not_overridable(
    app, client, login, map_ids, setup_schedule, monkeypatch
):
    source, _, _, _ = setup_schedule
    login("testuser")
    url = f"/api/devices/{source}/snmp"
    assert (
        client.put(
            url,
            json={
                "mode": "individual",
                "options": {"reconciliation_device_ids": [source]},
            },
        ).status_code
        == 400
    )

    async def empty(config):
        return []

    monkeypatch.setattr(inventory.snmp_interfaces, "discover", empty)
    response = client.post(url + "/interfaces")
    assert response.status_code == 422, response.json
    state = client.get(url + "/interfaces").json["refresh"]
    assert state["status"] == "unsupported" and "inventory_token" not in state
    assert "fixture-only" not in str(response.json)


def test_planning_large_scope_is_bounded(app, map_ids, setup_schedule, monkeypatch):
    _, _, _, calls = setup_schedule
    now = time.time() + 1000
    with app.app_context():
        db.session.add_all(
            [
                Device(map_id=map_ids["Own Map"], name=f"periodic-{i}")
                for i in range(998)
            ]
        )
        db.session.commit()
    monkeypatch.setattr(
        settings,
        "resolve",
        lambda device, **kw: {"reconciliation_interval": 300, "interface_refresh": 300},
    )
    periodic.plan(app, now=now, force=True)
    with app.app_context():
        assert SnmpDeviceSchedule.query.count() == 1000
        SnmpDeviceSchedule.query.update({SnmpDeviceSchedule.next_discovery: now - 1})
        db.session.commit()
    periodic.plan(app, now=now, force=True)
    with app.app_context():
        assert (
            SnmpDiscovery.query.filter_by(status="queued").count()
            <= periodic.PLAN_LIMIT + 4
        )
    assert not calls


def test_inventory_queued_work_yields_to_manual_refresh(app, setup_schedule):
    source, _, _, _ = setup_schedule
    with app.app_context():
        device = db.session.get(Device, source)
        queued = inventory.reserve(device, automatic=True, queued=True)
        old_token = queued.inventory_token
        db.session.commit()
        manual_token = inventory.acquire_manual(device)
        assert manual_token != old_token
        row = db.session.get(SnmpDeviceSchedule, source)
        assert row.inventory_status == "running"
        assert row.inventory_automatic is False


def test_inventory_automatic_disable_cancels_before_network(
    app, map_ids, setup_schedule, monkeypatch
):
    source, _, _, _ = setup_schedule
    with app.app_context():
        row = inventory.reserve(db.session.get(Device, source), automatic=True)
        db.session.commit()
        token = row.inventory_token

    async def forbidden(*args):
        pytest.fail("Disabled automatic inventory contacted transport")

    monkeypatch.setattr(inventory.snmp_interfaces, "discover", forbidden)
    assert inventory.execute(app, source, token, map_ids["Own Map"]) is False
    with app.app_context():
        assert db.session.get(SnmpDeviceSchedule, source).inventory_status == "cancelled"


def test_management_address_is_device_specific_even_for_legacy_globals(
    app, setup_schedule
):
    source, _, _, _ = setup_schedule
    with app.app_context():
        global_profile = settings.profile()
        global_profile.options = {**global_profile.options, "management_ip": "192.0.2.99"}
        db.session.commit()
        assert settings.resolve(db.session.get(Device, source))["target"] == "192.0.2.1"
        # Old global addresses are ignored; an explicit individual address wins.
        settings.save_profile(
            {"mode": "individual", "options": {"management_ip": "192.0.2.9"}}, source
        )
        assert settings.resolve(db.session.get(Device, source))["target"] == "192.0.2.9"
