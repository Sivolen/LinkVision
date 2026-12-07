"""Card history and LAG comparison: controlled data, no hardware acceptance."""

from datetime import datetime, timedelta
import pytest
from models import (
    Device,
    Map,
    SnmpInterface,
    SnmpInterfaceHistory,
    SnmpDeviceSchedule,
    db,
)
from services import (
    snmp_monitoring,
    snmp_lag_comparison as comparison,
    snmp_lag,
    snmp_interfaces,
)


def seed(app, mid):
    with app.app_context():
        device = Device.query.filter_by(map_id=mid).first()
        if device is None:
            device = Device(map_id=mid, name="Card fixture")
            db.session.add(device)
            db.session.flush()
        interface = SnmpInterface(
            device_id=device.id,
            if_index=1,
            name="Eth1",
            description="port",
            mac="",
            active=True,
            details={},
        )
        db.session.add(interface)
        db.session.commit()
        return device.id, interface.id


def add_history(iid, start, samples):
    for offset, state in samples:
        db.session.add(
            SnmpInterfaceHistory(
                interface_id=iid,
                timestamp=start + timedelta(seconds=offset),
                metrics={"state": state},
            )
        )
    db.session.commit()


def test_state_runs_gaps_carry_and_last_segment(app, map_ids):
    _, iid = seed(app, map_ids["Own Map"])
    with app.app_context():
        start = datetime.now().replace(microsecond=0) - timedelta(hours=1)
        add_history(iid, start, [(-30, "up"), (30, "up"), (90, "down"), (400, "up")])
        data = snmp_monitoring.state_history(
            iid, start, start + timedelta(seconds=600), 30, 120
        )
        segments = data["segments"]
        assert not data["aggregated"]
        assert [x["state"] for x in segments] == [
            "up",
            "down",
            "no_data",
            "up",
            "no_data",
        ]
        assert segments[0]["start"] == start.timestamp()
        assert segments[1]["end"] == (start + timedelta(seconds=210)).timestamp()
        assert segments[-1]["end"] == (start + timedelta(seconds=600)).timestamp()
        assert all(a["end"] == b["start"] for a, b in zip(segments, segments[1:]))


def test_state_flapping_is_bounded_and_preserves_both_states(app, map_ids):
    _, iid = seed(app, map_ids["Own Map"])
    with app.app_context():
        start = datetime.now().replace(microsecond=0) - timedelta(hours=1)
        add_history(iid, start, [(i, "up" if i % 2 else "down") for i in range(600)])
        data = snmp_monitoring.state_history(
            iid, start, start + timedelta(seconds=600), 10, 120
        )
        assert data["aggregated"] and len(data["segments"]) == 10
        assert all(s["state"] == "mixed" for s in data["segments"])
        assert sum(sum(s["observations"].values()) for s in data["segments"]) == 600
        assert (
            data["segments"][-1]["end"] == (start + timedelta(seconds=600)).timestamp()
        )


def test_state_api_validation_and_viewer_permissions(app, client, login, map_ids):
    _, iid = seed(app, map_ids["Shared Viewer Map"])
    login("testuser")
    response = client.get(f"/api/interfaces/{iid}/snmp/history?kind=states&points=10")
    assert response.status_code == 200
    assert response.json["segments"][0]["state"] == "no_data"
    assert (
        client.get(f"/api/interfaces/{iid}/snmp/history?kind=invalid").status_code
        == 400
    )
    _, foreign = seed(app, map_ids["Foreign Map"])
    assert (
        client.get(f"/api/interfaces/{foreign}/snmp/history?kind=states").status_code
        == 403
    )


def inventory(member=True, index=1):
    rows = [
        dict(
            if_index=100,
            name="bundle0",
            description="aggregate",
            mac="",
            if_type=161,
            speed_bps=200000000000,
        ),
        dict(
            if_index=index,
            name="Eth1",
            description="port",
            mac="",
            if_type=6,
            speed_bps=100000000000,
        ),
    ]
    return snmp_lag.attach_inventory(
        rows,
        {
            snmp_lag.AGGREGATE + ".100": "1",
            **({snmp_lag.ATTACHED + f".{index}": "100"} if member else {}),
        },
        True,
    )


def test_lag_stable_ids_incomplete_removal_and_ack(app, map_ids):
    did, _ = seed(app, map_ids["Own Map"])
    with app.app_context():
        row = SnmpDeviceSchedule(device_id=did, next_inventory=0, next_discovery=0)
        db.session.add(row)
        snmp_interfaces.reconcile_inventory(did, inventory())
        assert comparison.observe(row)["status"] == "normal"
        snmp_interfaces.reconcile_inventory(did, inventory(index=9))
        assert (
            comparison.observe(row)["status"] == "normal"
        ), "ifIndex changes must preserve identity"
        uncertain = inventory(member=False)
        uncertain[0]["lag"]["membership_complete"] = False
        snmp_interfaces.reconcile_inventory(did, uncertain)
        assert comparison.observe(row)["status"] == "incomplete"
        snmp_interfaces.reconcile_inventory(did, inventory(member=False))
        result = comparison.observe(row)
        assert result["status"] == "changed"
        assert result["changes"][0]["removed"] == ["Eth1"]
        with pytest.raises(ValueError):
            comparison.acknowledge(row, "stale")
        assert comparison.acknowledge(row, result["fingerprint"])["status"] == "normal"
        db.session.commit()
        assert (
            comparison.describe(db.session.get(SnmpDeviceSchedule, did))["status"]
            == "normal"
        )
        # A subsequently unsupported aggregation MIB cannot prove removal of
        # every aggregate or replace the accepted stable-ID baseline.
        accepted = row.alert_state["lag_inventory"]["baseline"]
        snmp_interfaces.reconcile_inventory(did, inventory()[1:])
        assert comparison.observe(row)["status"] == "incomplete"
        assert row.alert_state["lag_inventory"]["baseline"] == accepted


def test_empty_unsupported_lag_tables_are_not_complete():
    rows = snmp_lag.attach_inventory([dict(if_index=1, if_type=161)], {}, True)
    assert not rows[0]["lag"]["membership_complete"]


def test_lag_accept_api_permissions_and_stale_fingerprint(app, client, login, map_ids):
    did, _ = seed(app, map_ids["Own Map"])
    with app.app_context():
        row = SnmpDeviceSchedule(device_id=did, next_inventory=0, next_discovery=0)
        db.session.add(row)
        snmp_interfaces.reconcile_inventory(did, inventory())
        comparison.observe(row)
        snmp_interfaces.reconcile_inventory(did, inventory(member=False))
        result = comparison.observe(row)
        db.session.commit()
    login("testuser")
    url = f"/api/devices/{did}/snmp/lag/accept"
    assert client.post(url, json={"fingerprint": "old"}).status_code == 409
    assert (
        client.post(url, json={"fingerprint": result["fingerprint"]}).json[
            "lag_comparison"
        ]["status"]
        == "normal"
    )
    with app.app_context():
        db.session.get(Map, map_ids["Own Map"]).is_locked = True
        db.session.commit()
    assert (
        client.post(url, json={"fingerprint": result["fingerprint"]}).status_code == 403
    )
    viewer, _ = seed(app, map_ids["Shared Viewer Map"])
    assert (
        client.post(f"/api/devices/{viewer}/snmp/lag/accept", json={}).status_code
        == 403
    )


def test_empty_lag_observation_does_not_confirm_membership(app, map_ids):
    did, _ = seed(app, map_ids["Own Map"])
    with app.app_context():
        row = SnmpDeviceSchedule(device_id=did, next_inventory=0, next_discovery=0)
        db.session.add(row)
        snmp_interfaces.reconcile_inventory(did, inventory()[1:])
        assert comparison.observe(row)["status"] == "unknown"
        assert "baseline" not in row.alert_state["lag_inventory"]
        # Existing empty baselines from older versions also cannot confirm a LAG.
        memo = row.alert_state["lag_inventory"]
        row.alert_state = {"lag_inventory": {**memo, "baseline": memo["current"]}}
        assert comparison.describe(row)["status"] == "unknown"
