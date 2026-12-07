"""Selective SNMP polling and counter processing regression tests."""

import asyncio
import time
from datetime import datetime, timedelta
import pytest
from models import (
    Device,
    SnmpInterface,
    SnmpInterfaceMonitor,
    SnmpInterfaceHistory,
    SnmpLinkInterface,
    Link,
    db,
)
from services.snmp_metrics import process_sample
from services import snmp_monitoring as monitoring


def sample(**changes):
    return (
        dict(
            time=100,
            if_index=1,
            speed_bps=100_000_000_000,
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
            **changes,
        )
        if not changes
        else {**sample(), **changes}
    )


def test_100g_full_duplex_does_not_add_directions():
    result = process_sample(
        sample(
            time=160,
            rx_counter=1000 + 600_000_000_000,
            tx_counter=2000 + 300_000_000_000,
        ),
        sample(),
        60,
    )
    assert result["rx_bps"] == 80_000_000_000
    assert result["tx_bps"] == 40_000_000_000
    assert result["utilization"] == 80


@pytest.mark.parametrize(
    "change",
    [
        dict(if_index=9),
        dict(uptime=1),
        dict(discontinuity=22),
        dict(speed_bps=800_000_000_000),
        dict(time=1000),
    ],
)
def test_reset_never_generates_spike(change):
    current = sample(
        time=160, rx_counter=5000, **{k: v for k, v in change.items() if k != "time"}
    )
    current.update(change)
    result = process_sample(current, sample(), 60)
    assert result["rx_bps"] is None


def test_32bit_wrap_and_ambiguous_intervals():
    previous = sample(speed_bps=100_000_000, rx_bits=32, rx_counter=2**32 - 100)
    current = sample(time=101, speed_bps=100_000_000, rx_bits=32, rx_counter=100)
    assert process_sample(current, previous, 60)["rx_bps"] == 1600
    current["time"] = 1000
    assert process_sample(current, previous, 600)["rx_bps"] is None


def test_missing_speed_and_states():
    previous = sample(speed_bps=None)
    result = process_sample(
        sample(time=160, speed_bps=None, rx_counter=7000), previous, 60
    )
    assert result["rx_bps"] == 800 and result["utilization"] is None
    assert (
        process_sample(sample(admin_status=2), None, 60)["state"]
        == "administratively_down"
    )
    assert process_sample(sample(oper_status=2), None, 60)["state"] == "down"
    assert process_sample(sample(), None, 60)["state"] == "initializing"


def interface_fixture(app, mid):
    with app.app_context():
        device = Device.query.filter_by(map_id=mid).first()
        interface = SnmpInterface(
            device_id=device.id,
            if_index=1,
            name="Ethernet1",
            description="",
            mac="",
            details={},
            active=True,
        )
        db.session.add(interface)
        db.session.commit()
        return device.id, interface.id


def test_selective_consumer_reuse_and_permissions(
    app, client, login, map_ids, monkeypatch
):
    from services import snmp_configuration

    monkeypatch.setattr(snmp_configuration, "resolve", lambda d: {})
    login("testuser")
    did, iid = interface_fixture(app, map_ids["Own Map"])
    with app.app_context():
        target = Device(map_id=map_ids["Own Map"], name="Leaf")
        db.session.add(target)
        db.session.flush()
        links = [
            Link(
                map_id=map_ids["Own Map"],
                source_device_id=did,
                target_device_id=target.id,
            )
            for _ in range(2)
        ]
        db.session.add_all(links)
        db.session.commit()
        ids = [link.id for link in links]
    for lid in ids:
        response = client.put(
            f"/api/links/{lid}/snmp",
            json={"source": {"interface_id": iid, "enabled": True}},
        )
        assert response.status_code == 200
    details = client.get(f"/api/device/{did}/details")
    assert details.status_code == 200
    related = [neighbor for neighbor in details.json["neighbors"] if neighbor["link_id"] in ids]
    assert len(related) == 2
    assert all(neighbor["snmp_interfaces_bound"] and neighbor["snmp_monitoring_enabled"] for neighbor in related)
    with app.app_context():
        assert monitoring.active_monitors().count() == 1
    assert (
        client.put(
            f"/api/links/{ids[0]}/snmp",
            json={"source": {"interface_id": iid, "enabled": False}},
        ).status_code
        == 200
    )
    with app.app_context():
        assert monitoring.active_monitors().count() == 1
        db.session.delete(db.session.get(Link, ids[1]))
        db.session.commit()
        assert monitoring.active_monitors().count() == 0
    assert (
        client.put(
            f"/api/interfaces/{iid}/snmp/monitor", json={"enabled": True}
        ).status_code
        == 200
    )
    with app.app_context():
        assert monitoring.active_monitors().count() == 1


def test_history_preserves_peak_missing_and_retention(app, map_ids):
    did, iid = interface_fixture(app, map_ids["Own Map"])
    with app.app_context():
        db.session.add(SnmpInterfaceMonitor(interface_id=iid, standalone=True))
        db.session.commit()
        monitor = db.session.get(SnmpInterfaceMonitor, iid)
        monitoring.persist([monitor], {iid: sample(time=time.time())}, 60)
        previous = monitor.baseline
        monitoring.persist(
            [monitor],
            {
                iid: sample(
                    time=previous["time"] + 60, rx_counter=previous["rx_counter"] + 6000
                )
            },
            60,
        )
        monitoring.persist([monitor], {}, 60)
        end = datetime.now() + timedelta(minutes=3)
        result = monitoring.history(iid, end - timedelta(hours=1), end, 10)
        assert len(result) <= 10
        totals = [point["metrics"]["rx_bps"] for point in result]
        assert max(p["max"] or 0 for p in totals) == 800
        assert sum(p["count"] for p in totals) == 1
        assert sum(p["samples"] for p in result) == 3
        db.session.add(
            SnmpInterfaceHistory(
                interface_id=iid,
                timestamp=datetime.now() - timedelta(days=40),
                metrics={},
            )
        )
        db.session.commit()
        monitoring.cleanup(30)
        assert SnmpInterfaceHistory.query.count() == 3


def test_poller_gets_selected_interfaces_only(monkeypatch):
    requested = []

    async def request(config, oids, *, raw=False):
        requested.extend(oids)
        return {oid: "0" for oid in oids}

    monkeypatch.setattr(monitoring, "request", request)
    result = asyncio.run(
        monitoring.poll({}, [{"id": 11, "if_index": 77, "speed_override": None}])
    )
    assert set(result) == {11}
    assert all(oid.endswith(".77") or oid == monitoring.UPTIME for oid in requested)
    assert len(requested) < 64


def test_host_lock_excludes_second_scheduler(tmp_path):
    from services.snmp_scheduler import HostLock

    path = str(tmp_path / "snmp.lock")
    first, second = HostLock(path), HostLock(path)
    assert first.acquire()
    assert not second.acquire()
    first.close()
    assert second.acquire()
    second.close()


def test_scheduler_discards_disabled_consumer_during_request(app, map_ids, monkeypatch):
    from cryptography.fernet import Fernet
    from models import DeviceIP
    from services import snmp_configuration
    from services.snmp_scheduler import SnmpScheduler

    did, iid = interface_fixture(app, map_ids["Own Map"])
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        db.session.add(DeviceIP(device_id=did, ip_address="192.0.2.1"))
        db.session.add(
            SnmpInterfaceMonitor(interface_id=iid, standalone=True, next_poll=0)
        )
        db.session.commit()
        snmp_configuration.save_profile(
            {
                "options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]},
                "secrets": {"community": "fixture"},
            }
        )

    async def poll(config, specs):
        monitor = db.session.get(SnmpInterfaceMonitor, iid)
        monitor.standalone = False
        db.session.commit()
        return {iid: sample(time=time.time())}

    monkeypatch.setattr(monitoring, "poll", poll)
    scheduler = SnmpScheduler(app)
    asyncio.run(scheduler.cycle())
    with app.app_context():
        assert SnmpInterfaceHistory.query.count() == 0
        assert monitoring.active_monitors().count() == 0
    assert scheduler.health["active_tasks"] == 0


def test_monitor_api_stale_and_clear_binding(app, client, login, map_ids, monkeypatch):
    from services import snmp_configuration

    monkeypatch.setattr(snmp_configuration, "resolve", lambda d: {})
    login("testuser")
    did, iid = interface_fixture(app, map_ids["Own Map"])
    with app.app_context():
        target = Device(map_id=map_ids["Own Map"], name="target")
        db.session.add(target)
        db.session.flush()
        link = Link(
            map_id=map_ids["Own Map"], source_device_id=did, target_device_id=target.id
        )
        db.session.add(link)
        db.session.commit()
        lid = link.id
    url = f"/api/links/{lid}/snmp"
    assert (
        client.put(
            url, json={"source": {"interface_id": iid, "enabled": True}}
        ).status_code
        == 200
    )
    with app.app_context():
        monitor = db.session.get(SnmpInterfaceMonitor, iid)
        monitor.latest = dict(
            observed_at=time.time() - 1000,
            last_success=time.time() - 1000,
            rx_bps=12,
            tx_bps=24,
            utilization=1,
            state="up",
        )
        db.session.commit()
    response = client.get(url)
    assert response.json["endpoints"]["source"]["metrics"]["state"] == "stale"
    assert response.json["endpoints"]["source"]["metrics"]["rx_bps"] is None
    assert (
        client.put(
            url, json={"source": {"interface_id": None, "enabled": False}}
        ).status_code
        == 200
    )
    with app.app_context():
        assert monitoring.active_monitors().count() == 0
    assert client.get(url).json["endpoints"] == {}


def test_host_lock_across_processes(tmp_path):
    import subprocess
    import sys
    from services.snmp_scheduler import HostLock

    path = str(tmp_path / "process.lock")
    first = HostLock(path)
    assert first.acquire()
    try:
        code = f"from services.snmp_scheduler import HostLock; lock=HostLock({path!r}); print(lock.acquire()); lock.close()"
        result = subprocess.run(
            [sys.executable, "-c", code], capture_output=True, text=True, timeout=20
        )
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == "False"
    finally:
        first.close()


def test_scheduler_websocket_is_map_scoped_and_contains_no_credentials(
    app, map_ids, monkeypatch, emit_recorder
):
    from services import snmp_configuration
    from services.snmp_scheduler import SnmpScheduler

    did, iid = interface_fixture(app, map_ids["Own Map"])
    with app.app_context():
        db.session.add(
            SnmpInterfaceMonitor(interface_id=iid, standalone=True, next_poll=0)
        )
        db.session.commit()
    monkeypatch.setattr(
        snmp_configuration,
        "resolve",
        lambda device, **kwargs: {
            "poll_interval": 60,
            "community": "must-never-be-emitted",
        },
    )

    async def poll(config, specs):
        assert config["community"] == "must-never-be-emitted"
        return {iid: sample(time=time.time())}

    monkeypatch.setattr(monitoring, "poll", poll)
    asyncio.run(SnmpScheduler(app).cycle())
    messages = [event for event in emit_recorder if event["event"] == "snmp_metrics"]
    assert len(messages) == 1
    assert messages[0]["room"] == f"map_{map_ids['Own Map']}"
    assert messages[0]["payload"]["interfaces"][0]["interface_id"] == iid
    assert "must-never-be-emitted" not in str(messages)
    assert "rx_counter" not in str(messages)

def test_map_utilization_snapshot_permissions_and_redaction(app,client,login,map_ids,monkeypatch):
    from services import snmp_configuration
    monkeypatch.setattr(snmp_configuration,'resolve',lambda d:{})
    login('testuser')
    did,iid=interface_fixture(app,map_ids['Own Map'])
    with app.app_context():
        target=Device(map_id=map_ids['Own Map'],name='Leaf');db.session.add(target);db.session.flush()
        link=Link(map_id=map_ids['Own Map'],source_device_id=did,target_device_id=target.id)
        db.session.add(link);db.session.commit();lid=link.id
    assert client.put(f'/api/links/{lid}/snmp',json={'source':{'interface_id':iid,'enabled':True}}).status_code==200
    with app.app_context():
        monitor=db.session.get(SnmpInterfaceMonitor,iid)
        monitor.baseline={'rx_counter':2**62,'community':'not-a-real-credential'}
        monitor.latest=dict(observed_at=time.time(),state='up',rx_bps=100,tx_bps=200,utilization=90)
        db.session.commit()
    response=client.get(f"/api/map/{map_ids['Own Map']}/snmp")
    assert response.status_code==200
    assert response.json['links'][0]['endpoints']['source']['interface_id']==iid
    assert response.json['interfaces'][0]['metrics']['utilization']==90
    assert b'rx_counter' not in response.data and b'not-a-real-credential' not in response.data
    assert client.get(f"/api/map/{map_ids['Foreign Map']}/snmp").status_code==403


def test_scheduler_keeps_pool_in_one_event_loop_and_closes_it(app, tmp_path, monkeypatch):
    from services import snmp_jobs, snmp_periodic
    from services.snmp_scheduler import SnmpScheduler

    app.config["SNMP_LOCK_PATH"] = str(tmp_path / "poller.lock")
    monkeypatch.setattr(snmp_periodic, "plan", lambda app: None)
    monkeypatch.setattr(snmp_jobs, "dispatch", lambda app: None)
    scheduler = SnmpScheduler(app)
    loops = []
    closed = []

    class Session:
        def close(self):
            closed.append(asyncio.get_running_loop())

    async def cycle(sessions):
        loops.append(asyncio.get_running_loop())
        if len(loops) == 1:
            sessions.append(Session())
        else:
            scheduler.stop_event.set()
            assert len(sessions) == 1

    monkeypatch.setattr(scheduler, "cycle", cycle)
    scheduler.run()
    assert len(loops) == 2 and loops[0] is loops[1]
    assert closed == [loops[0]]
    assert not scheduler.health["leader"]
