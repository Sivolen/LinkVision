"""Discovery fixtures use numeric standard MIB OIDs, never real infrastructure."""

import asyncio
from types import SimpleNamespace
import pytest
from models import Device, DeviceIP, Link, SnmpDiscovery, db
from services import snmp_discovery as discovery


def lldp_values():
    p = discovery.LLDP
    return {
        p + ".1.3.7.1.2.77": b"5",
        p + ".1.3.7.1.3.77": b"Ethernet1",
        p + ".1.4.1.1.4.0.77.1": "4",
        p + ".1.4.1.1.5.0.77.1": bytes.fromhex("001122334455"),
        p + ".1.4.1.1.6.0.77.1": "5",
        p + ".1.4.1.1.7.0.77.1": b"Ethernet49",
        p + ".1.4.1.1.9.0.77.1": b"Leaf",
        p + ".1.4.2.1.3.0.77.1.1.4.192.0.2.2": "2",
    }


def neighbor(**changes):
    return dict(
        local_port="Ethernet1",
        remote_port="Ethernet49",
        local_interface_id=1,
        protocols=["LLDP"],
        chassis_id="00:11:22:33:44:55",
        management_ips=["192.0.2.2"],
        system_name="Leaf",
        **changes,
    )


def test_lldp_port_number_is_not_ifindex():
    interface = SimpleNamespace(
        id=12, if_index=300, name="Ethernet1", description="", mac=""
    )
    row = discovery.parse_lldp(lldp_values(), [interface])[0]
    assert row["local_interface_id"] == 12
    assert row["chassis_id"] == "00:11:22:33:44:55"
    assert row["management_ips"] == ["192.0.2.2"]
    assert row["remote_port"] == "Ethernet49"


def test_cdp_binary_management_address():
    prefix = discovery.CDP
    values = {
        prefix + ".3.300.1": "1",
        prefix + ".4.300.1": bytes([192, 0, 2, 2]),
        prefix + ".6.300.1": b"Leaf",
        prefix + ".7.300.1": b"Ethernet49",
    }
    interface = SimpleNamespace(id=12, if_index=300, name="Ethernet1")
    row = discovery.parse_cdp(values, [interface])[0]
    assert row["management_ips"] == ["192.0.2.2"]
    assert row["local_interface_id"] == 12


def test_protocol_dedup_preserves_parallel_links():
    a = neighbor()
    b = {**neighbor(), "protocols": ["CDP"], "chassis_id": ""}
    c = {**neighbor(), "local_port": "Ethernet2", "remote_port": "Ethernet50"}
    rows = discovery.deduplicate([a, b, c])
    assert len(rows) == 2
    assert rows[0]["protocols"] == ["CDP", "LLDP"]


def test_dedup_preserves_conflicting_chassis_on_same_address_and_ports():
    first = neighbor(chassis_type=4)
    second = {**first, "chassis_id": "00:11:22:33:44:66"}
    assert len(discovery.deduplicate([first, second])) == 2


def test_partial_lldp_record_is_retained_with_original_port_id():
    values = lldp_values()
    del values[discovery.LLDP + ".1.4.1.1.7.0.77.1"]
    row, = discovery.parse_lldp(values, [])
    assert row["remote_port"] == "" and row["local_port_id"] == "Ethernet1"
    assert row["local_port_number"] == 77 and row["local_if_index"] is None
    assert row["management_ips"] == ["192.0.2.2"]


def test_hostname_alone_is_not_identity(app, map_ids):
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        target = Device(map_id=source.map_id, name="Leaf")
        db.session.add(target)
        db.session.commit()
        rows = discovery.match_topology(source, [neighbor()])
        assert rows[0]["target_device_id"] is None
        assert rows[0]["status"] == "needs_matching"
        db.session.add(DeviceIP(device_id=target.id, ip_address="192.0.2.2"))
        db.session.commit()
        rows = discovery.match_topology(source, [neighbor()])
        assert rows[0]["target_device_id"] == target.id
        assert rows[0]["status"] == "new_link"
        duplicate = Device(map_id=source.map_id, name="Duplicate")
        db.session.add(duplicate)
        db.session.flush()
        db.session.add(DeviceIP(device_id=duplicate.id, ip_address="192.0.2.2"))
        db.session.commit()
        assert (
            discovery.match_topology(source, [neighbor()])[0]["status"]
            == "needs_matching"
        )


def test_cdp_failure_does_not_discard_lldp(monkeypatch):
    async def request(config, oids, **kwargs):
        assert kwargs["raw"]
        if kwargs["operation"] == "get":
            return {oid: lldp_values()[oid] for oid in oids if oid in lldp_values()}
        if oids == [discovery.CDP]:
            raise ValueError("unsupported")
        return lldp_values()

    monkeypatch.setattr(discovery, "request", request)
    results = asyncio.run(discovery.discover({}, []))
    assert len(results["neighbors"]) == 1
    assert results["unavailable_protocols"] == ["CDP"]


def test_cancel_stops_before_network(monkeypatch):
    async def request(*args, **kwargs):
        pytest.fail("Cancelled operation contacted network")

    monkeypatch.setattr(discovery, "request", request)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(discovery.discover({}, [], lambda: True))


def prepare_job(app, mid):
    with app.app_context():
        source = Device.query.filter_by(map_id=mid).first()
        target = Device(map_id=mid, name="Leaf")
        db.session.add(target)
        db.session.flush()
        db.session.add(DeviceIP(device_id=target.id, ip_address="192.0.2.2"))
        job = SnmpDiscovery(
            device_id=source.id,
            token="fixture",
            status="complete",
            results={"neighbors": [neighbor()]},
        )
        db.session.add(job)
        db.session.commit()
        return source.id, target.id


def test_confirm_repeat_reverse_and_parallel(
    app, client, login, map_ids, emit_recorder
):
    login("testuser")
    source, target = prepare_job(app, map_ids["Own Map"])
    url = f"/api/devices/{source}/snmp/discovery/links"
    body = dict(token="fixture", selections=[dict(index=0)])
    first = client.post(url, json=body)
    assert first.status_code == 200
    assert len(first.json["created"]) == 1
    assert client.post(url, json=body).json["created"] == []
    with app.app_context():
        job = db.session.get(SnmpDiscovery, source)
        reverse = {
            **neighbor(),
            "management_ips": [],
            "local_port": "Ethernet49",
            "remote_port": "Ethernet1",
        }
        db.session.add(
            SnmpDiscovery(
                device_id=target,
                token="reverse",
                status="complete",
                results={"neighbors": [reverse]},
            )
        )
        parallel = {
            **neighbor(),
            "local_port": "Ethernet2",
            "remote_port": "Ethernet50",
        }
        job.results = {"neighbors": [neighbor(), parallel]}
        db.session.commit()
    reverse_response = client.post(
        f"/api/devices/{target}/snmp/discovery/links",
        json=dict(token="reverse", selections=[dict(index=0, target_device_id=source)]),
    )
    assert reverse_response.status_code == 200
    assert reverse_response.json["created"] == []
    assert (
        len(
            client.post(
                url, json=dict(token="fixture", selections=[dict(index=1)])
            ).json["created"]
        )
        == 1
    )
    with app.app_context():
        assert Link.query.filter_by(map_id=map_ids["Own Map"]).count() == 2
    assert len([e for e in emit_recorder if e["event"] == "link_created"]) == 2


def test_confirmation_is_atomic_and_rejects_stale_token(
    app, client, login, map_ids, emit_recorder
):
    login("testuser")
    source, target = prepare_job(app, map_ids["Own Map"])
    url = f"/api/devices/{source}/snmp/discovery/links"
    assert (
        client.post(url, json=dict(token="old", selections=[dict(index=0)])).status_code
        == 400
    )
    response = client.post(
        url, json=dict(token="fixture", selections=[dict(index=0), dict(index=999)])
    )
    assert response.status_code == 400
    with app.app_context():
        assert Link.query.filter_by(map_id=map_ids["Own Map"]).count() == 0
    assert emit_recorder == []


def test_discovery_permissions(app, client, login, map_ids):
    login("testuser")
    with app.app_context():
        foreign = Device.query.filter_by(map_id=map_ids["Foreign Map"]).first().id
    assert client.get(f"/api/devices/{foreign}/snmp/discovery").status_code == 403
    assert client.post(f"/api/devices/{foreign}/snmp/discovery").status_code == 403


def test_if_inventory_uses_walk(monkeypatch):
    from services import snmp_interfaces

    operations = []

    async def request(config, oids, operation):
        operations.append(operation)
        return {}

    monkeypatch.setattr(snmp_interfaces, "request", request)
    asyncio.run(snmp_interfaces.discover({}))
    assert operations == ["walk"] * 5


def test_job_worker_and_duplicate_start(app, map_ids, monkeypatch):
    from services import snmp_jobs

    submissions = []
    monkeypatch.setattr(snmp_jobs.snmp_configuration, "resolve", lambda device: {})
    monkeypatch.setattr(
        snmp_jobs, "_start_worker", lambda *args: submissions.append(args)
    )

    async def discovered(config, interfaces, cancelled):
        return {
            "neighbors": [neighbor()],
            "protocols": ["LLDP"],
            "unavailable_protocols": ["CDP"],
        }

    monkeypatch.setattr(discovery, "discover", discovered)
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        did = source.id
        token = snmp_jobs.start(app, source)
        job = db.session.get(SnmpDiscovery, did)
        job.results = {"ignored_keys": [discovery.result_key(neighbor())]}
        job.results["created_devices"] = {"receipt": 123}
        db.session.commit()
        with pytest.raises(ValueError, match="already running"):
            snmp_jobs.start(app, source)
        assert len(submissions) == 0
        snmp_jobs.dispatch(app)
        assert len(submissions) == 1
        snmp_jobs.run(app, did, token)
        db.session.expire_all()
        assert db.session.get(SnmpDiscovery, did).status == "complete"
        assert len(db.session.get(SnmpDiscovery, did).results["neighbors"]) == 1
        assert db.session.get(SnmpDiscovery, did).results["ignored_keys"] == [
            discovery.result_key(neighbor())
        ]
        assert db.session.get(SnmpDiscovery, did).results["created_devices"] == {
            "receipt": 123
        }


def test_cancel_token_does_not_cancel_newer_job(app, client, login, map_ids):
    login("testuser")
    source, target = prepare_job(app, map_ids["Own Map"])
    with app.app_context():
        row = db.session.get(SnmpDiscovery, source)
        row.status = "running"
        db.session.commit()
    url = f"/api/devices/{source}/snmp/discovery"
    assert client.delete(url, json={"token": "old"}).status_code == 409
    assert client.delete(url, json={"token": "fixture"}).json["status"] == "cancelled"


def test_lldp_ipv6_management_address():
    import ipaddress

    values = lldp_values()
    octets = ".".join(str(i) for i in ipaddress.ip_address("2001:db8::1").packed)
    values[discovery.LLDP + ".1.4.2.1.3.0.77.1.2.16." + octets] = "2"
    assert "2001:db8::1" in discovery.parse_lldp(values, [])[0]["management_ips"]


def test_raw_octets_preserve_mac_and_ip():
    from pysnmp.proto.rfc1902 import ObjectName, OctetString
    from services.snmp_client import checked

    payload = bytes.fromhex("001122334455")
    result = checked(
        (None, 0, 0, [(ObjectName("1.2.3"), OctetString(payload))]), raw=True
    )
    assert result["1.2.3"] == payload


def test_ignored_result_identity_changes_only_with_observation():
    row = neighbor()
    same = {
        **row,
        "protocols": ["CDP", "LLDP"],
        "system_name": "renamed",
        "target_device_id": 123,
    }
    assert discovery.result_key(row) == discovery.result_key(same)
    assert discovery.result_key(row) != discovery.result_key(
        {**row, "remote_port": "Ethernet50"}
    )
    assert discovery.result_key(row) != discovery.result_key(
        {**row, "chassis_id": "other"}
    )


def test_ignore_restore_stale_requests_and_locked_map(
    app, client, login, map_ids, emit_recorder
):
    login("testuser")
    source, target = prepare_job(app, map_ids["Own Map"])
    url = f"/api/devices/{source}/snmp/discovery"
    body = {"token": "fixture", "index": 0, "ignored": True}
    assert client.put(url + "/ignored", json=body).status_code == 200
    message = next(
        event for event in emit_recorder if event["event"] == "snmp_discovery_updated"
    )
    assert message["room"] == f"map_{map_ids['Own Map']}"
    assert message["payload"] == {"map_id": map_ids["Own Map"], "device_id": source}
    result = client.get(url).json
    assert result["neighbors"][0]["ignored"] is True
    assert "ignored_keys" not in result
    assert (
        client.post(
            url + "/links", json={"token": "fixture", "selections": [{"index": 0}]}
        ).status_code
        == 400
    )
    assert (
        client.put(url + "/ignored", json={**body, "token": "old"}).status_code == 409
    )
    assert client.put(url + "/ignored", json={**body, "index": 999}).status_code == 400
    assert (
        client.put(url + "/ignored", json={**body, "ignored": "true"}).status_code
        == 400
    )
    assert (
        client.put(url + "/ignored", json={**body, "ignored": False}).status_code == 200
    )
    assert client.get(url).json["neighbors"][0]["ignored"] is False
    from models import Map

    with app.app_context():
        # Use the same lock field as production permission checks.
        locked = db.session.get(Map, map_ids["Own Map"])
        locked.is_locked = True
        db.session.commit()
    assert client.put(url + "/ignored", json=body).status_code == 403


def test_unconfirmed_links_are_advisory_and_map_scoped(app, client, login, map_ids):
    login("testuser")
    source, target = prepare_job(app, map_ids["Own Map"])
    with app.app_context():
        exact = Link(
            map_id=map_ids["Own Map"],
            source_device_id=target,
            target_device_id=source,
            source_interface="Ethernet49",
            target_interface="Ethernet1",
        )
        other = Link(
            map_id=map_ids["Own Map"],
            source_device_id=source,
            target_device_id=target,
            source_interface="Ethernet2",
            target_interface="Ethernet50",
        )
        db.session.add_all([exact, other])
        db.session.commit()
        other_id = other.id
    result = client.get(f"/api/devices/{source}/snmp/discovery").json
    assert result["neighbors"][0]["status"] == "confirmed"
    assert [row["id"] for row in result["unconfirmed_links"]] == [other_id]
    with app.app_context():
        assert Link.query.filter_by(map_id=map_ids["Own Map"]).count() == 2


def test_protocol_timeouts_are_reported_without_credentials(monkeypatch):
    from services.snmp_client import checked
    from pysnmp.proto import errind
    messages = []
    monkeypatch.setattr(discovery.snmp_logger, "warning", lambda fmt, *args: messages.append(fmt % args))
    async def timeout(*args, **kwargs):
        return checked((errind.requestTimedOut, 0, 0, []))
    monkeypatch.setattr(discovery, "request", timeout)
    config = dict(target="192.0.2.1", port=161, version="2c", source="global", community="hidden-fixture")
    with pytest.raises(ValueError, match="requests timed out"):
        asyncio.run(discovery.discover(config, []))
    assert len(messages) == 2
    assert all("reason=RequestTimedOut" in message and "hidden-fixture" not in message for message in messages)


def test_failed_lldp_and_empty_cdp_is_not_successful_empty_discovery(monkeypatch):
    async def reply(config, oids, **kwargs):
        if oids == [discovery.CDP]:
            return {}
        from services.snmp_client import SnmpRequestError
        raise SnmpRequestError("RequestTimedOut")
    monkeypatch.setattr(discovery, "request", reply)
    with pytest.raises(ValueError, match="discovery incomplete"):
        asyncio.run(discovery.discover({}, []))


def test_lldp_reads_only_neighbor_port_and_management_tables(monkeypatch):
    calls = []
    async def reply(config, oids, **kwargs):
        calls.extend(oids)
        return {oid: value for oid, value in lldp_values().items() if oid.startswith(oids[0] + ".")}
    monkeypatch.setattr(discovery, "request", reply)
    values = asyncio.run(discovery.read_lldp({}))
    assert len(discovery.parse_lldp(values, [])) == 1
    assert calls == [discovery.LLDP + f".1.4.1.1.{column}" for column in (4, 5, 6, 7, 9)] + [
        discovery.LLDP + suffix for suffix in (".1.3.7.1", ".1.4.2.1.3", ".1.4.1.1.8", ".1.4.1.1.10")
    ]


def test_lldp_missing_chassis_subtype_does_not_discard_other_columns(monkeypatch):
    async def reply(config, oids, **kwargs):
        prefix = oids[0]
        if prefix == discovery.LLDP + ".1.4.1.1.4":
            return {}
        return {oid: value for oid, value in lldp_values().items() if oid.startswith(prefix + ".")}
    monkeypatch.setattr(discovery, "request", reply)
    values = asyncio.run(discovery.read_lldp({}))
    rows = discovery.parse_lldp(values, [])
    assert len(rows) == 1
    assert rows[0]["management_ips"] == ["192.0.2.2"]


def test_missing_lldp_ip_matches_unique_name_and_existing_port_pair(app, map_ids):
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        target = Device(map_id=source.map_id, name="Leaf")
        db.session.add(target)
        db.session.flush()
        db.session.add(DeviceIP(device_id=target.id, ip_address="192.0.2.2"))
        link = Link(map_id=source.map_id, source_device_id=target.id, target_device_id=source.id,
                    source_interface="Ethernet49", target_interface="Ethernet1")
        db.session.add(link)
        db.session.commit()
        row = neighbor()
        row.update(system_name="Leaf", chassis_type=4, management_ips=[])
        result = discovery.match_topology(source, [row])[0]
        assert result["status"] == "confirmed"
        assert result["link_ids"] == [link.id]
        assert result["candidates"][0]["ips"] == ["192.0.2.2"]
        row["remote_port"] = "Ethernet50"
        assert discovery.match_topology(source, [row])[0]["status"] == "needs_matching"
        row["remote_port"] = "Ethernet49"
        row["management_ips"] = ["198.51.100.1"]
        assert discovery.match_topology(source, [row])[0]["status"] == "needs_matching"
        row["management_ips"] = []
        db.session.add(Device(map_id=source.map_id, name="Leaf"))
        db.session.commit()
        assert discovery.match_topology(source, [row])[0]["status"] == "needs_matching"


def test_lldp_keeps_management_addresses_read_before_a_timeout(monkeypatch):
    from services.snmp_client import SnmpWalkError
    async def reply(config, oids, **kwargs):
        assert config["_walk_repetitions"] == 2
        values = {oid: value for oid, value in lldp_values().items() if oid.startswith(oids[0] + ".")}
        if oids == [discovery.LLDP + ".1.4.2.1.3"]:
            raise SnmpWalkError("RequestTimedOut", values)
        return values
    monkeypatch.setattr(discovery, "request", reply)
    values = asyncio.run(discovery.read_lldp({}))
    assert discovery.parse_lldp(values, [])[0]["management_ips"] == ["192.0.2.2"]


def test_link_orientation_is_separate_from_reversed_port_assignments(app, map_ids):
    with app.app_context():
        source = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        target = Device(map_id=source.map_id, name="Leaf")
        db.session.add(target)
        db.session.flush()
        db.session.add(DeviceIP(device_id=target.id, ip_address="192.0.2.2"))
        link = Link(map_id=source.map_id, source_device_id=target.id, target_device_id=source.id,
                    source_interface="Ethernet49", target_interface="Ethernet1")
        db.session.add(link)
        db.session.commit()
        result = discovery.match_topology(source, [neighbor()])[0]
        assert result["status"] == "confirmed"
        assert result["reversed_port_link_ids"] == []
        link.source_interface, link.target_interface = "Ethernet1", "Ethernet49"
        db.session.commit()
        result = discovery.match_topology(source, [neighbor()])[0]
        assert result["link_ids"] == []
        assert result["reversed_port_link_ids"] == [link.id]
        from services.snmp_reconciliation import prepare
        observed = neighbor()
        plan = prepare(source, target.id, observed, link, False, {}, {}, set())
        assert plan["after"] == dict(source_interface="Ethernet49", target_interface="Ethernet1")
        assert link.source_device_id == target.id and link.target_device_id == source.id
