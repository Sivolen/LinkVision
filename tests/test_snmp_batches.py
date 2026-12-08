"""Finite map discovery with controlled workers and no external network calls."""

from datetime import datetime, timedelta
from threading import BoundedSemaphore
from types import SimpleNamespace
import pytest
from models import Device, Map, SnmpDiscovery, SnmpDiscoveryBatch, Link, db
from services import snmp_batches as batches, snmp_jobs as jobs


@pytest.fixture
def workers(monkeypatch):
    calls = []
    monkeypatch.setattr(jobs, "_slots", BoundedSemaphore(4))
    monkeypatch.setattr(
        jobs, "_start_worker", lambda fn, *args: calls.append((fn, args))
    )
    monkeypatch.setattr(
        jobs.snmp_configuration, "resolve", lambda device, **kw: {"poll_interval": 60}
    )

    async def discover(config, interfaces, cancelled):
        if cancelled():
            import asyncio

            raise asyncio.CancelledError()
        return {"neighbors": [], "protocols": ["LLDP"], "unavailable_protocols": []}

    monkeypatch.setattr(jobs.snmp_discovery, "discover", discover)
    return calls


def devices(app, map_id, count):
    with app.app_context():
        rows = Device.query.filter_by(map_id=map_id).all()
        for i in range(len(rows), count):
            row = Device(map_id=map_id, name=f"Fixture {i}")
            db.session.add(row)
            rows.append(row)
        db.session.commit()
        return [row.id for row in rows]


def drain(calls):
    while calls:
        fn, args = calls.pop(0)
        fn(*args)


def test_batch_uses_existing_queue_and_freezes_results(
    app, map_ids, workers, emit_recorder
):
    ids = devices(app, map_ids["Own Map"], 3)
    with app.app_context():
        batch = batches.start(map_ids["Own Map"], None, ids)
        bid = batch.id
        assert batches.snapshot(batch)["pending"] == 3
        assert not workers
    jobs.dispatch(app)
    assert len(workers) == 3
    fn, args = workers.pop(0)
    fn(*args)
    with app.app_context():
        assert batches.snapshot(db.session.get(SnmpDiscoveryBatch, bid))["success"] == 1
    drain(workers)
    with app.app_context():
        batch = db.session.get(SnmpDiscoveryBatch, bid)
        value = batches.snapshot(batch)
        assert value["status"] == "complete" and value["processed"] == 3
        assert value["success"] == 3 and value["neighbors"] == 0
        assert Device.query.filter_by(map_id=map_ids["Own Map"]).count() == 3
        assert Link.query.filter_by(map_id=map_ids["Own Map"]).count() == 0
        row = db.session.get(SnmpDiscovery, ids[0])
        row.token = "new-job"
        row.status = "running"
        db.session.commit()
        assert (
            batches.snapshot(batch)["success"] == 3
        ), "Finished progress must survive later jobs"
    events = [e for e in emit_recorder if e["event"] == "snmp_discovery_batch_updated"]
    assert 1 <= len(events) <= 3 and all(
        e["room"] == f"map_{map_ids['Own Map']}" for e in events
    )
    assert all(set(e["payload"]) == {"map_id", "batch_id"} for e in events)


def test_dispatch_limit_and_manual_priority(app, map_ids, workers, monkeypatch):
    ids = devices(app, map_ids["Own Map"], 5)
    monkeypatch.setattr(
        jobs.snmp_configuration,
        "profile",
        lambda: SimpleNamespace(options={"max_workers": 1}),
    )
    with app.app_context():
        batches.start(map_ids["Own Map"], None, ids[:4])
        jobs.start(app, db.session.get(Device, ids[4]))
    jobs.dispatch(app)
    assert len(workers) == 1 and workers[0][1][1] == ids[4]
    jobs.dispatch(app)
    assert len(workers) == 1
    drain(workers)
    jobs.dispatch(app)
    assert len(workers) == 1 and workers[0][1][1] in ids[:4]
    drain(workers)


def test_api_scope_rights_and_cancel_after_lock(app, client, login, map_ids, workers):
    login("testuser")
    ids = devices(app, map_ids["Own Map"], 2)
    url = f"/api/map/{map_ids['Own Map']}/snmp/discovery-batches"
    assert client.post(url, json={"device_ids": []}).status_code == 400
    assert client.post(url, json={"all": False}).status_code == 400
    assert client.post(url, json={"device_ids": [True]}).status_code == 400
    response = client.post(url, json={"device_ids": ids})
    assert response.status_code == 202, response.json
    bid = response.json["id"]
    assert response.json["can_cancel"] is True
    assert client.post(url, json={"all": True}).status_code == 409
    with app.app_context():
        db.session.get(Map, map_ids["Own Map"]).is_locked = True
        db.session.commit()
    cancelled = client.delete(url + "/" + bid)
    assert cancelled.status_code == 200
    assert cancelled.json["status"] == "cancelled" and cancelled.json["cancelled"] == 2
    assert client.post(url, json={"all": True}).status_code == 403
    foreign = f"/api/map/{map_ids['Foreign Map']}/snmp/discovery-batches"
    assert client.get(foreign).status_code == 403
    assert client.get(foreign + "/" + bid).status_code == 403
    viewer = f"/api/map/{map_ids['Shared Viewer Map']}/snmp/discovery-batches"
    assert client.get(viewer).status_code == 200
    assert client.post(viewer, json={"all": True}).status_code == 403


def test_cancel_does_not_cancel_newer_manual_job(app, map_ids, workers, monkeypatch):
    ids = devices(app, map_ids["Own Map"], 2)
    with app.app_context():
        batch = batches.start(map_ids["Own Map"], None, ids)
        bid = batch.id
    monkeypatch.setattr(
        jobs.snmp_configuration,
        "profile",
        lambda: SimpleNamespace(options={"max_workers": 1}),
    )
    jobs.dispatch(app)
    drain(workers)
    with app.app_context():
        batch = db.session.get(SnmpDiscoveryBatch, bid)
        jobs.start(app, db.session.get(Device, ids[0]))
        batches.cancel(batch)
        assert db.session.get(SnmpDiscovery, ids[0]).status == "queued"
        assert db.session.get(SnmpDiscovery, ids[1]).status == "cancelled"
        jobs.start(app, db.session.get(Device, ids[1]))
        saved = batches.snapshot(batch)
        assert saved["cancelled"] == 1 and saved["success"] == 1


def test_skip_disabled_and_busy_and_reject_foreign_selection(
    app, map_ids, workers, monkeypatch
):
    ids = devices(app, map_ids["Own Map"], 3)
    with app.app_context():
        jobs.start(app, db.session.get(Device, ids[0]))

        def resolve(device, **kw):
            if device.id == ids[1]:
                raise ValueError("not configured")
            return {}

        monkeypatch.setattr(jobs.snmp_configuration, "resolve", resolve)
        batch = batches.start(map_ids["Own Map"], None, ids)
        assert {row.device_id for row in batch.items} == {ids[2]}
        assert len(batch.skipped) == 2
        batches.cancel(batch)
        foreign = Device.query.filter_by(map_id=map_ids["Foreign Map"]).first().id
        with pytest.raises(ValueError, match="another map"):
            batches.start(map_ids["Own Map"], None, [ids[2], foreign])


def test_restart_stale_worker_and_moved_device(app, map_ids, workers):
    ids = devices(app, map_ids["Own Map"], 2)
    with app.app_context():
        batch = batches.start(map_ids["Own Map"], None, ids)
        bid = batch.id
        first = db.session.get(SnmpDiscovery, ids[0])
        first.status = "running"
        first.updated_at = datetime.now() - timedelta(minutes=6)
        db.session.get(Device, ids[1]).map_id = map_ids["Foreign Map"]
        db.session.commit()
    jobs.dispatch(app)
    assert (
        not workers
    ), "A moved device must not be queried under its previous map authorization"
    with app.app_context():
        data = batches.snapshot(db.session.get(SnmpDiscoveryBatch, bid))
        assert data["status"] == "complete" and data["failed"] == 1
        assert (
            next(row for row in data["items"] if row["device_id"] == ids[1])[
                "available"
            ]
            is False
        )


def test_individual_cancel_is_durable_and_map_lock_stops_queue(
    app, client, login, map_ids, workers
):
    login("testuser")
    ids = devices(app, map_ids["Own Map"], 2)
    url = f"/api/map/{map_ids['Own Map']}/snmp/discovery-batches"
    response = client.post(url, json={"device_ids": ids})
    bid = response.json["id"]
    with app.app_context():
        token = db.session.get(SnmpDiscovery, ids[0]).token
    device_url = f"/api/devices/{ids[0]}/snmp/discovery"
    assert client.delete(device_url, json={"token": token}).status_code == 200
    assert client.post(device_url).status_code == 202
    value = client.get(url + "/" + bid).json
    assert value["cancelled"] == 1 and value["pending"] == 1
    with app.app_context():
        db.session.get(Map, map_ids["Own Map"]).is_locked = True
        db.session.commit()
    jobs.dispatch(app)
    assert not workers
    value = client.get(url + "/" + bid).json
    assert value["status"] == "cancelled" and value["cancelled"] == 2


def test_eventlet_worker_owns_separate_asyncio_loop():
    import subprocess
    import sys
    import textwrap

    script = textwrap.dedent("""
        import eventlet
        eventlet.monkey_patch()
        import asyncio
        import sys
        if sys.platform == 'win32':
            asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
        from eventlet import patcher
        from services import snmp_jobs
        native = patcher.original('threading')
        done = native.Event()
        errors = []
        async def discover():
            from scripts.benchmark_snmp import LoopbackAgent
            from services.snmp_client import request
            transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(
                LoopbackAgent, local_addr=('127.0.0.1', 0)
            )
            try:
                config = dict(target='127.0.0.1', port=transport.get_extra_info('sockname')[1],
                              version='2c', community='fixture', timeout=1, retries=0,
                              context_name='')
                values = await request(config, ['1.3.6.1.2.1.1.3.0'])
                assert values['1.3.6.1.2.1.1.3.0'] is not None
                return 'ok'
            finally:
                transport.close()
        def worker():
            try:
                assert asyncio.run(discover()) == 'ok'
            except BaseException as error:
                errors.append(repr(error))
            finally:
                done.set()
        async def scheduler():
            snmp_jobs._start_worker(worker)
            if not done.wait(8):
                import faulthandler
                faulthandler.dump_traceback()
                raise AssertionError('worker timed out')
            assert not errors, errors
        asyncio.run(scheduler())
    """)
    result = subprocess.run([sys.executable, '-W', 'error::RuntimeWarning', '-c', script],
                            capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr


def test_all_skipped_preserves_diagnostics(app, map_ids, workers, monkeypatch):
    ids = devices(app, map_ids["Own Map"], 2)
    def disabled(*args, **kwargs):
        raise ValueError("Invalid SNMP configuration")
    monkeypatch.setattr(jobs.snmp_configuration, "resolve", disabled)
    with app.app_context():
        batch = batches.start(map_ids["Own Map"], None, ids)
        result = batches.snapshot(batch)
        assert result["status"] == "complete"
        assert result["total"] == 0
        assert len(result["skipped"]) == 2
        assert all(row["error"] == "Invalid SNMP configuration" for row in result["skipped"])


def test_port_difference_counted_once(app, map_ids, workers, monkeypatch):
    ids = devices(app, map_ids["Own Map"], 2)
    with app.app_context():
        source = db.session.get(Device, ids[0])
        link = Link(map_id=source.map_id, source_device_id=ids[0],
                    target_device_id=ids[1], source_interface="p1", target_interface="p2")
        db.session.add(link)
        db.session.flush()
        neighbor = dict(ignored=False, status="new_link", related_link_ids=[link.id], link_ids=[])
        monkeypatch.setattr(batches.snmp_discovery, "match_topology", lambda *args: [neighbor])
        result = batches.outcome(SnmpDiscovery(status="complete", results={}), source)
        assert result["discrepancies"] == 1
        assert result["new_links"] == 0
        assert result["unconfirmed"] == 0
        monkeypatch.setattr(batches.snmp_discovery, "match_topology", lambda *args: [])
        result = batches.outcome(SnmpDiscovery(status="complete", results={}), source)
        assert result["discrepancies"] == 0 and result["unconfirmed"] == 1
