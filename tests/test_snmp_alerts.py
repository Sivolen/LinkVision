"""Reproducible confirmation, hysteresis, isolation and recovery tests."""

import pytest
from models import (
    Device,
    SnmpInterface,
    SnmpInterfaceMonitor,
    SnmpEvent,
    SnmpDeviceSchedule,
    db,
)
from services import snmp_alerts as alerts, snmp_configuration as settings

POLICY = {
    **settings.DEFAULTS,
    "alert_samples": 2,
    "alert_min_seconds": 60,
    "alert_unreachable_seconds": 180,
}


def test_consecutive_samples_duration_and_restart():
    state, event = alerts.advance(None, "down", 100, POLICY, normal="up")
    assert event is None
    state, event = alerts.advance(dict(state), "down", 130, POLICY, normal="up")
    assert event is None
    state, event = alerts.advance(dict(state), "down", 160, POLICY, normal="up")
    assert event == ("up", "down")
    state, event = alerts.advance(dict(state), "down", 220, POLICY, normal="up")
    assert event is None
    state, event = alerts.advance(state, "up", 280, POLICY, normal="up")
    assert event is None
    state, event = alerts.advance(state, "up", 340, POLICY, normal="up")
    assert event == ("down", "up")


def test_stale_gap_unknown_and_duplicate_timestamp_do_not_confirm():
    state, _ = alerts.advance(None, "down", 100, POLICY, normal="up")
    state, event = alerts.advance(state, "down", 100, POLICY, normal="up")
    assert state["count"] == 1 and event is None
    state, event = alerts.advance(state, "down", 1000, POLICY, normal="up")
    assert state["count"] == 1 and event is None
    state, _ = alerts.advance(state, None, 1060, POLICY, normal="up")
    state, event = alerts.advance(state, "down", 1120, POLICY, normal="up")
    assert state["count"] == 1 and event is None


@pytest.mark.parametrize(
    "value,active,expected",
    [
        (85, None, "critical"),
        (84, "critical", "critical"),
        (79, "critical", "warning"),
        (59, "warning", "warning"),
        (54, "warning", "normal"),
        (None, "critical", None),
        (float("nan"), "warning", None),
        (True, None, None),
    ],
)
def test_utilization_hysteresis(value, active, expected):
    assert alerts.utilization_level(value, active, POLICY) == expected


@pytest.fixture
def port(app, map_ids):
    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        row = SnmpInterface(device_id=device.id, if_index=1, name="eth0", details={})
        db.session.add(row)
        db.session.flush()
        db.session.add(SnmpInterfaceMonitor(interface_id=row.id, standalone=True))
        db.session.commit()
        return row.id


def evaluate(
    port, now, state="up", utilization=10, *, error=None, options=POLICY, lag=None
):
    monitor = db.session.get(SnmpInterfaceMonitor, port)
    monitor.latest = dict(
        state=state, utilization=utilization, observed_at=now, lag=lag or {}
    )
    emitted = alerts.evaluate(
        [monitor], {} if error else {port: {}}, 60, error, options
    )
    db.session.commit()
    alerts.publish(emitted)
    return emitted


def test_durable_alarm_and_recovery_with_no_repeated_events(app, port, emit_recorder):
    with app.app_context():
        assert not evaluate(port, 100, "down")
    with app.app_context():
        assert len(evaluate(port, 160, "down")) == 1
        assert not evaluate(port, 220, "down")
        assert not evaluate(port, 280, "up")
        assert len(evaluate(port, 340, "up")) == 1
        assert [(e.kind, e.state) for e in SnmpEvent.query.order_by(SnmpEvent.id)] == [
            ("state", "down"),
            ("state", "up"),
        ]
    signals = [e for e in emit_recorder if e["event"] == "snmp_events_updated"]
    assert len(signals) == 2 and all("details" not in e["payload"] for e in signals)


def test_unreachable_is_device_level_and_does_not_invent_link_recovery(app, port):
    with app.app_context():
        for now in (100, 160, 220):
            assert not evaluate(
                port, now, "snmp_unreachable", None, error="snmp_unreachable"
            )
        events = evaluate(port, 280, "snmp_unreachable", None, error="snmp_unreachable")
        assert len(events) == 1 and events[0].kind == "availability"
        assert events[0].interface_id is None
        assert not evaluate(port, 340, "unknown", None, error="unknown")
        assert not evaluate(port, 400, "up")
        assert len(evaluate(port, 460, "up")) == 1
        assert SnmpEvent.query.count() == 2


def test_disabled_and_missing_metrics_are_not_false_recovery(app, port):
    with app.app_context():
        evaluate(port, 100, utilization=90)
        evaluate(port, 160, utilization=90)
        assert SnmpEvent.query.count() == 1
        evaluate(port, 220, "stale", None, error="unknown")
        evaluate(port, 280, "unsupported", None)
        assert SnmpEvent.query.count() == 1
        evaluate(port, 340, options={**POLICY, "notifications_enabled": False})
        assert db.session.get(SnmpInterfaceMonitor, port).alert_state is None
        assert SnmpEvent.query.count() == 1


def test_lag_and_load_recovery_are_independent(app, port):
    with app.app_context():
        for now in (100, 160):
            evaluate(port, now, "degraded", 90, lag={"degraded": True})
        assert {e.kind for e in SnmpEvent.query} == {"lag", "utilization"}
        for now in (220, 280):
            evaluate(port, now, "up", 50, lag={"degraded": False})
        assert SnmpEvent.query.count() == 4


def test_events_api_permissions_pagination_and_no_credentials(
    app, client, login, map_ids, port
):
    with app.app_context():
        evaluate(port, 100, "down")
        evaluate(port, 160, "down")
        evaluate(port, 220, "up")
        evaluate(port, 280, "up")
    login("testuser")
    endpoint = f"/api/map/{map_ids['Own Map']}/snmp/events"
    first = client.get(endpoint + "?limit=1")
    assert first.status_code == 200 and len(first.json["events"]) == 1
    second = client.get(endpoint + f"?before={first.json['next_before']}&limit=1")
    assert first.json["events"][0]["id"] != second.json["events"][0]["id"]
    assert second.json["next_before"] is None
    assert client.get(endpoint + "?limit=1000").status_code == 400
    assert (
        client.get(f"/api/map/{map_ids['Foreign Map']}/snmp/events").status_code == 403
    )
    assert "alert_state" not in str(first.json) and "community" not in str(first.json)


def test_events_cleanup_is_bounded_and_device_delete_cascades(app, port):
    with app.app_context():
        evaluate(port, 100, "down")
        evaluate(port, 160, "down")
        alerts.cleanup(30)
        db.session.commit()
        assert SnmpEvent.query.count() == 0
        evaluate(port, 220, "up")
        evaluate(port, 280, "up")
        device = db.session.get(SnmpInterface, port).device
        db.session.delete(device)
        db.session.commit()
        assert SnmpEvent.query.count() == 0


def test_periodic_discovery_confirms_changes_and_ignores_partial_scans(app, port):
    with app.app_context():
        did = db.session.get(SnmpInterface, port).device_id

        def result(names, **extra):
            return dict(
                neighbors=[
                    {
                        "local_port": n,
                        "remote_port": n,
                        "chassis_id": n,
                        "chassis_type": 4,
                    }
                    for n in names
                ],
                protocols=["LLDP", "CDP"],
                **extra,
            )

        assert not alerts.discovery(did, result(["p1"]), 100)
        db.session.commit()
        assert not alerts.discovery(did, result(["p1", "p2"]), 200)
        db.session.commit()
        events = alerts.discovery(did, result(["p1", "p2"]), 300)
        assert len(events) == 1 and events[0].details == {"added": 1, "missing": 0}
        db.session.commit()
        assert not alerts.discovery(did, result(["p1", "p2"]), 400)
        assert not alerts.discovery(did, result([], unavailable_protocols=["CDP"]), 500)
        db.session.commit()
        assert not alerts.discovery(did, result(["p1"]), 600)
        db.session.commit()
        events = alerts.discovery(did, result(["p1"]), 700)
        assert events[0].details == {"added": 0, "missing": 1}
        db.session.commit()
        assert SnmpEvent.query.count() == 2


def test_global_notification_policy_cannot_be_overridden_by_device(
    app, client, login, port
):
    with app.app_context():
        did = db.session.get(SnmpInterface, port).device_id
    login("testuser")
    assert (
        client.put(
            f"/api/devices/{did}/snmp", json={"options": {"alert_samples": 1}}
        ).status_code
        == 400
    )
    login("admin")
    assert (
        client.put(
            "/api/snmp/settings", json={"options": {"alert_samples": 0}}
        ).status_code
        == 400
    )
    assert (
        client.put(
            "/api/snmp/settings", json={"options": {"alert_hysteresis": 31}}
        ).status_code
        == 400
    )


def test_expected_unreachable_backoff_does_not_prevent_confirmation(app, port):
    with app.app_context():
        for failures, now in [(1, 100), (2, 220), (3, 460)]:
            monitor = db.session.get(SnmpInterfaceMonitor, port)
            monitor.failures = failures
            events = evaluate(
                port, now, "snmp_unreachable", None, error="snmp_unreachable"
            )
            assert bool(events) == (failures == 3)
        assert SnmpEvent.query.one().state == "unreachable"


def test_low_threshold_hysteresis_still_allows_zero_load_to_recover():
    assert (
        alerts.utilization_level(0, "warning", {**POLICY, "warning_percent": 1})
        == "normal"
    )


def test_partial_discovery_confirms_additions_and_preserves_missing(app, port):
    with app.app_context():
        did = db.session.get(SnmpInterface, port).device_id
        def scan(names):
            return dict(
                protocols=["LLDP"], unavailable_protocols=["CDP"],
                neighbors=[dict(local_port=n, remote_port=n, chassis_id=n,
                                protocols=["LLDP"]) for n in names])
        assert not alerts.discovery(did, scan(["p1"]), 100)
        db.session.commit()
        assert not alerts.discovery(did, scan(["p1", "p2"]), 200)
        db.session.commit()
        events = alerts.discovery(did, scan(["p1", "p2"]), 300)
        assert len(events) == 1 and events[0].details == {"added": 1, "missing": 0}
        db.session.commit()
        # A missing LLDP observation can be confirmed while unrelated CDP fails.
        assert not alerts.discovery(did, scan(["p1"]), 400)
        db.session.commit()
        events = alerts.discovery(did, scan(["p1"]), 500)
        assert events[0].details == {"added": 0, "missing": 1}


def test_missing_neighbor_from_failed_protocol_is_retained(app, port):
    with app.app_context():
        did = db.session.get(SnmpInterface, port).device_id
        neighbor = dict(local_port="p1", remote_port="p2", chassis_id="fixture",
                        protocols=["CDP"])
        assert not alerts.discovery(did, dict(protocols=["CDP"], neighbors=[neighbor]), 100)
        db.session.commit()
        for now in (200, 300, 400):
            assert not alerts.discovery(did, dict(protocols=["LLDP"],
                unavailable_protocols=["CDP"], neighbors=[]), now)
            db.session.commit()
        assert SnmpEvent.query.count() == 0
