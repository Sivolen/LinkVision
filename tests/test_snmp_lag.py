"""Controlled IEEE8023-LAG-MIB and IF-MIB fixtures, no vendor hardware claims."""

from copy import deepcopy
import asyncio
import time
import pytest
from pysnmp.proto.rfc1902 import ObjectName, OctetString
from services.snmp_client import checked
from models import Device, SnmpInterface, SnmpInterfaceMonitor, db
from services import snmp_lag as lag, snmp_interfaces, snmp_monitoring


def inventory():
    return [
        dict(
            if_index=100,
            name="bundle0",
            description="aggregate",
            mac="",
            if_type=161,
            speed_bps=200000000000,
        ),
        dict(
            if_index=1,
            name="port1",
            description="physical1",
            mac="",
            if_type=6,
            speed_bps=100000000000,
        ),
        dict(
            if_index=2,
            name="port2",
            description="physical2",
            mac="",
            if_type=6,
            speed_bps=100000000000,
        ),
    ]


def raw_sample(index=100, **changes):
    return (
        dict(
            interface_id=index,
            name=f"if{index}",
            time=100,
            if_index=index,
            speed_bps=200000000000 if index == 100 else 100000000000,
            speed_override=None,
            uptime=10000,
            discontinuity=0,
            admin_status=1,
            oper_status=1,
            rx_counter=1000,
            tx_counter=2000,
            rx_bits=64,
            tx_bits=64,
            in_errors=0,
            out_errors=0,
            in_discards=0,
            out_discards=0,
            attached_agg_index=100 if index != 100 else None,
            lacp_flags=None,
            **changes,
        )
        if not changes
        else {**raw_sample(index), **changes}
    )


def bundle_sample():
    return raw_sample(
        lag_members={"1": raw_sample(1), "2": raw_sample(2)},
        lag_membership_complete=True,
    )


def next_sample(previous):
    current = deepcopy(previous)
    current.update(
        time=160,
        uptime=16000,
        rx_counter=1000 + 60_000_000_000,
        tx_counter=2000 + 30_000_000_000,
    )
    for member in current["lag_members"].values():
        member.update(
            time=160,
            uptime=16000,
            rx_counter=1000 + 30_000_000_000,
            tx_counter=2000 + 15_000_000_000,
        )
    return current


def test_standard_membership_and_stack():
    rows = lag.attach_inventory(
        inventory(),
        {
            lag.AGGREGATE + ".100": "1",
            lag.ATTACHED + ".1": "100",
            lag.STACK + ".100.2": "1",
        },
        True,
    )
    assert rows[0]["lag"]["member_if_indices"] == [1, 2]
    assert rows[1]["lag_parent_if_index"] == 100
    assert rows[2]["lag_parent_if_index"] == 100


def test_name_alone_does_not_create_lag():
    rows = [dict(if_index=1, name="Eth-Trunk1", if_type=6)]
    assert "lag" not in lag.attach_inventory(rows, {}, True)[0]


def test_own_counters_are_not_added_to_members():
    previous = bundle_sample()
    current = next_sample(previous)
    result = lag.derive_metrics(current, previous, 60)
    assert result["source"] == "interface"
    assert result["rx_bps"] == 8_000_000_000
    assert result["lag"]["effective_speed_bps"] == 200_000_000_000
    assert result["lag"]["degraded"] is False


def test_fallback_is_explicit_and_needs_complete_members():
    previous = bundle_sample()
    previous.update(rx_counter=None, tx_counter=None, rx_bits=None, tx_bits=None)
    current = next_sample(previous)
    current.update(rx_counter=None, tx_counter=None, rx_bits=None, tx_bits=None)
    result = lag.derive_metrics(current, previous, 60)
    assert result["source"] == "members"
    assert result["rx_bps"] == 8_000_000_000
    assert result["tx_bps"] == 4_000_000_000
    assert result["rx_percent"] == 4
    current["lag_membership_complete"] = False
    result = lag.derive_metrics(current, previous, 60)
    assert result["rx_bps"] is None
    assert result["state"] == "unsupported"


def test_degradation_and_lacp_forwarding():
    previous = bundle_sample()
    current = next_sample(previous)
    current["lag_members"]["2"]["oper_status"] = 2
    result = lag.derive_metrics(current, previous, 60)
    assert result["state"] == "degraded"
    assert result["lag"]["active_members"] == 1
    assert result["lag"]["effective_speed_bps"] == 100_000_000_000
    current["lag_members"]["2"]["oper_status"] = 1
    current["lag_members"]["2"]["attached_agg_index"] = 0
    assert lag.derive_metrics(current, previous, 60)["lag"]["degraded"] is True
    assert lag.lacp_flags("0x1c") == dict(
        synchronized=True, collecting=True, distributing=True
    )
    assert lag.lacp_flags(bytes([0x10]))["distributing"] is False


def test_reboot_and_membership_change_reset_fallback():
    previous = bundle_sample()
    previous.update(rx_counter=None, tx_counter=None, rx_bits=None, tx_bits=None)
    current = next_sample(previous)
    current.update(
        rx_counter=None, tx_counter=None, rx_bits=None, tx_bits=None, uptime=1
    )
    assert lag.derive_metrics(current, previous, 60)["rx_bps"] is None
    current["uptime"] = 16000
    del current["lag_members"]["2"]
    assert lag.derive_metrics(current, previous, 60)["rx_bps"] is None


def test_inventory_keeps_stable_members_when_ifindex_changes(app, map_ids):
    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        rows = lag.attach_inventory(
            inventory(), {lag.ATTACHED + ".1": "100", lag.ATTACHED + ".2": "100"}, True
        )
        saved = snmp_interfaces.reconcile_inventory(device.id, rows)
        parent = next(row for row in saved if row.name == "bundle0")
        ids = parent.details["lag"]["member_ids"]
        updated = inventory()
        for row in updated:
            row["if_index"] += 10
        rows = lag.attach_inventory(
            updated, {lag.ATTACHED + ".11": "110", lag.ATTACHED + ".12": "110"}, True
        )
        saved = snmp_interfaces.reconcile_inventory(device.id, rows)
        parent = next(row for row in saved if row.name == "bundle0")
        assert parent.details["lag"]["member_ids"] == ids
        assert parent.if_index == 110
        assert all(
            row.details["lag_parent_id"] == parent.id for row in saved if row.id in ids
        )


def test_poll_deduplicates_aggregate_and_selected_member(monkeypatch):
    requests = []

    async def request(config, oids, *, raw=False):
        requests.extend(oids)
        values = {oid: "0" for oid in oids}
        # Printable octets are returned as text by prettyPrint(), losing LACP bits.
        values.update(
            checked(
                (
                    None,
                    0,
                    0,
                    [
                        (ObjectName(lag.ACTOR_STATE + ".1"), OctetString(b"\x3c")),
                    ],
                ),
                raw=raw,
            )
        )
        for index in (100, 1, 2):
            values[f'{snmp_monitoring.COUNTERS["oper_status"]}.{index}'] = "1"
            values[f'{snmp_monitoring.COUNTERS["admin_status"]}.{index}'] = "1"
        return values

    monkeypatch.setattr(snmp_monitoring, "request", request)
    specs = [
        dict(
            id=100,
            if_index=100,
            name="bundle0",
            speed_override=None,
            lag_is_aggregate=True,
            lag_member_ids=[1, 2],
            lag_membership_complete=True,
        ),
        dict(id=1, if_index=1, name="port1", speed_override=None, lag_parent_id=100),
        dict(id=2, if_index=2, name="port2", speed_override=None, lag_parent_id=100),
    ]
    samples = asyncio.run(snmp_monitoring.poll({}, specs))
    assert requests.count(snmp_monitoring.COUNTERS["rx64"] + ".1") == 1
    assert set(samples[100]["lag_members"]) == {"1", "2"}
    assert len(requests) <= 64
    assert samples[1]["lacp_flags"] == dict(
        synchronized=True, collecting=True, distributing=True
    )


def test_fallback_does_not_count_port_moved_to_other_aggregate():
    previous = bundle_sample()
    previous.update(rx_counter=None, tx_counter=None, rx_bits=None, tx_bits=None)
    current = next_sample(previous)
    current.update(rx_counter=None, tx_counter=None, rx_bits=None, tx_bits=None)
    current["lag_members"]["2"]["attached_agg_index"] = 200
    result = lag.derive_metrics(current, previous, 60)
    assert result["rx_bps"] is None
    assert result["lag"]["degraded"] is True


def test_no_active_members_has_zero_capacity_not_reported_speed():
    previous = bundle_sample()
    current = next_sample(previous)
    for member in current["lag_members"].values():
        member["oper_status"] = 2
    result = lag.derive_metrics(current, previous, 60)
    assert result["lag"]["effective_speed_bps"] == 0
    assert result["speed_bps"] == 0
    assert result["utilization"] is None
    assert result["state"] == "degraded"


def test_optional_failure_preserves_membership_but_marks_unknown(app, map_ids):
    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        rows = lag.attach_inventory(
            inventory(), {lag.ATTACHED + ".1": "100", lag.ATTACHED + ".2": "100"}, True
        )
        saved = snmp_interfaces.reconcile_inventory(device.id, rows)
        parent = next(row for row in saved if row.name == "bundle0")
        before = parent.details["lag"]["member_ids"]
        saved = snmp_interfaces.reconcile_inventory(
            device.id, lag.attach_inventory(inventory(), {}, False)
        )
        parent = next(row for row in saved if row.name == "bundle0")
        assert parent.details["lag"]["member_ids"] == before
        assert parent.details["lag"]["membership_complete"] is False


def test_persist_lag_does_not_create_member_subscriptions(app, map_ids):
    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        port = SnmpInterface(
            device_id=device.id, if_index=100, name="bundle0", details={}, active=True
        )
        db.session.add(port)
        db.session.flush()
        monitor = SnmpInterfaceMonitor(interface_id=port.id, standalone=True)
        db.session.add(monitor)
        db.session.commit()
        first = bundle_sample()
        first["time"] = time.time()
        snmp_monitoring.persist([monitor], {port.id: first}, 60)
        assert SnmpInterfaceMonitor.query.count() == 1
        current = snmp_monitoring.current(monitor)
        assert current["lag"]["total_members"] == 2
        snmp_monitoring.persist([monitor], {}, 60)
        current = snmp_monitoring.current(monitor)
        assert current["state"] == "snmp_unreachable"
        assert current["lag"]["degraded"] is None
        assert all(
            member["state"] == "snmp_unreachable"
            for member in current["lag"]["members"]
        )


def test_scheduler_includes_members_once_without_creating_monitors(
    app, map_ids, monkeypatch
):
    from services import snmp_configuration
    from services.snmp_scheduler import SnmpScheduler

    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        saved = snmp_interfaces.reconcile_inventory(
            device.id,
            lag.attach_inventory(
                inventory(),
                {lag.ATTACHED + ".1": "100", lag.ATTACHED + ".2": "100"},
                True,
            ),
        )
        parent = next(row for row in saved if row.name == "bundle0")
        member = next(row for row in saved if row.name == "port1")
        db.session.add_all(
            [
                SnmpInterfaceMonitor(
                    interface_id=parent.id, standalone=True, next_poll=0
                ),
                SnmpInterfaceMonitor(
                    interface_id=member.id, standalone=True, next_poll=0
                ),
            ]
        )
        db.session.commit()
        parent_id, member_id = parent.id, member.id

    monkeypatch.setattr(
        snmp_configuration, "resolve", lambda device, **kwargs: {"poll_interval": 60}
    )
    calls = []

    async def poll(config, specs):
        calls.append(specs)
        assert len(specs) == 3
        assert len({row["id"] for row in specs}) == 3
        assert next(row for row in specs if row["id"] == parent_id)["lag_is_aggregate"]
        assert (
            next(row for row in specs if row["id"] == member_id)["lag_parent_id"]
            == parent_id
        )
        return {
            row["id"]: raw_sample(row["if_index"], time=time.time()) for row in specs
        }

    monkeypatch.setattr(snmp_monitoring, "poll", poll)
    asyncio.run(SnmpScheduler(app).cycle())
    assert len(calls) == 1
    with app.app_context():
        assert SnmpInterfaceMonitor.query.count() == 2
