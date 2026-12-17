"""Synthetic identity and MIB fixtures. No network access or production DB."""
import asyncio
import copy
import json
from types import SimpleNamespace

import pytest

from models import Device, DeviceIP, DeviceType, Link, Map, NetworkDiscoveryJob, NetworkDeviceIdentity, User, db
from services.network_identity import normalize_scope, consolidate, resolve_links, strong_match
from services.network_discovery import validate_settings, build_results, scan
from services.network_import import import_results, review
from services.network_scan import parse_hardware, parse_addresses, ENTITY, IP_ADDRESS, LEGACY_IP
from tests.test_api_resources import login


def observed(ip, serial="serial", engine="engine", chassis="00:11:22:33:44:55", **changes):
    return dict(ip=ip, context="", snmp=True, icmp=False, system={"sysName": "same", "sysDescr": "switch"},
        identity=dict(context="", serials=[serial], engine=[engine], chassis=chassis),
        addresses=[], interfaces=[], neighbors=[], errors=[], **changes)


def test_overlapping_scope_exclusions_count_and_bounded_expansion():
    assert normalize_scope(["192.0.2.0/29", "192.0.2.4–192.0.2.9", "192.0.2.1"],
                           ["192.0.2.6/31"]) == ["192.0.2." + str(i) for i in [1, 2, 3, 4, 5, 8, 9]]
    with pytest.raises(ValueError):
        normalize_scope(["0.0.0.0/0"])
    with pytest.raises(ValueError):
        normalize_scope(["::/64"])
    assert normalize_scope(["192.0.2.1"], ["0.0.0.0/0"]) == []


def test_five_management_addresses_consolidate_independent_of_completion_order():
    rows = [observed(ip) for ip in ["10.0.0.1", "172.16.0.1", "192.168.0.1", "10.1.1.1", "10.255.0.1"]]
    result, conflicts = consolidate(rows)
    reverse, _ = consolidate(list(reversed(rows)))
    assert result == reverse
    assert len(result) == 1 and len(result[0]["ips"]) == 5
    assert not conflicts


@pytest.mark.parametrize("changes", [
    {"serials": ["other"]}, {"engine": ["independent"]}, {"context": "VRF-B"},
    {"serials": [], "engine": [], "chassis": "virtual"},
])
def test_shared_hostname_model_mac_does_not_override_identity_conflict(changes):
    a, b = observed("192.0.2.1"), observed("192.0.2.2")
    b["identity"].update(changes)
    b["context"] = b["identity"].get("context", "")
    assert not strong_match(a["identity"], b["identity"])
    assert len(consolidate([a, b])[0]) == 2


def test_chassis_serials_ignore_fans_and_preserve_managed_stack_members():
    values = {}
    for idx, kind, serial in [(1, 3, "switch-a"), (2, 3, "switch-b"), (3, 7, "fan-serial")]:
        values[f"{ENTITY}.5.{idx}"] = str(kind)
        values[f"{ENTITY}.11.{idx}"] = serial
    assert parse_hardware(values)["serials"] == ["switch-a", "switch-b"]


def test_ip_mib_maps_ifindex_and_flags_anycast_without_using_arp():
    values = {f"{IP_ADDRESS}.3.1.4.192.0.2.1": "42", f"{IP_ADDRESS}.4.1.4.192.0.2.1": "1",
              f"{IP_ADDRESS}.3.1.4.192.0.2.2": "42", f"{IP_ADDRESS}.4.1.4.192.0.2.2": "2"}
    result = parse_addresses(values, [{"if_index": 42, "name": "Loopback0"}])
    assert result[0]["interface"] == "Loopback0" and not result[0]["virtual"]
    assert result[1]["virtual"]


def test_lldp_additional_ip_and_four_ports_keep_physical_parallel_links():
    rows = [observed("192.0.2.1"), observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")]
    rows[1]["addresses"] = [{"address": "10.0.0.2", "source": "IP-MIB", "virtual": False}]
    for row in rows:
        row["interfaces"] = [{"if_index": i, "name": "Gi0/" + str(i)} for i in range(1, 5)]
    for i in range(1, 5):
        for source, target in [(0, 1), (1, 0)]:
            rows[source]["neighbors"].append(dict(local_port="GigabitEthernet0/" + str(i),
                remote_port="Gi0/" + str(i), management_ips=["10.0.0.2" if target else "192.0.2.1"],
                protocols=["LLDP", "CDP"]))
    devices, _ = consolidate(rows)
    links, unresolved = resolve_links(devices)
    assert len(links) == 4 and not unresolved
    assert all(link["confidence"] == "bidirectional" for link in links)


def test_reciprocal_lldp_recovers_missing_management_address_and_interface_walk():
    a = observed("192.0.2.1")
    b = observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")
    a["system"]["sysName"] = "core.example"
    b["system"]["sysName"] = "access.example"
    for row, name, local, remote in ((a, "access.example", "Gi0/1", "Gi0/2"),
                                      (b, "core.example", "Gi0/2", "Gi0/1")):
        row["neighbors"] = [dict(system_name=name, local_port=local, remote_port=remote,
            management_ips=[], protocols=["LLDP"])]
    links, unresolved = resolve_links(consolidate([a, b])[0])
    assert not unresolved
    assert len(links) == 1 and links[0]["selected"]
    assert links[0]["confidence"] == "bidirectional"


def test_hostname_without_reciprocal_ports_does_not_invent_link():
    a = observed("192.0.2.1")
    b = observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")
    a["system"]["sysName"] = "core.example"
    b["system"]["sysName"] = "access.example"
    a["neighbors"] = [dict(system_name="access.example", local_port="Gi0/1",
        remote_port="Gi0/2", management_ips=[], protocols=["LLDP"])]
    links, unresolved = resolve_links(consolidate([a, b])[0])
    assert not links and unresolved


def test_existing_map_discovery_tries_its_enabled_individual_snmp_profile(app):
    from services import snmp_configuration
    from services.network_discovery import profiles_for
    from cryptography.fernet import Fernet
    with app.app_context():
        app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        target = Map.query.filter_by(name="Own Map").one()
        device = Device.query.filter_by(map_id=target.id).first()
        address = "192.0.2.45"
        device.ips.append(DeviceIP(ip_address=address))
        db.session.flush()
        snmp_configuration.save_profile(dict(options=dict(enabled=True, allowed_networks=["0.0.0.0/0"]),
            secrets=dict(community="global-fixture")))
        snmp_configuration.save_profile(dict(mode="individual", options=dict(enabled=True),
            secrets=dict(community="device-fixture")), device.id)
        settings = validate_settings({"scope": [address]})
        profiles = profiles_for(settings, target.id)
        assert profiles[0][0] == f"device:{device.id}"
        assert profiles[0][1]["community"] == "device-fixture"
        assert profiles[0][1]["_addresses"] == {address}
        assert profiles_for(settings, None)[0][0] == f"device:{device.id}"


def test_discovery_uses_lldp_mac_description_and_network_chassis_to_resolve_ports():
    rows = [observed("192.0.2.1"), observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")]
    rows[0]["interfaces"] = [{"if_index": 1, "name": "100GE1/0/1", "description": "First uplink"}]
    rows[1]["interfaces"] = [{"if_index": 2, "name": "Gi0/2", "mac": "0011-2233-4455"}]
    rows[0]["neighbors"] = [dict(local_port="unknown", local_port_description="First uplink",
        remote_port="00:11:22:33:44:55", port_type=3, chassis_type=5, chassis_id="192.0.2.2",
        protocols=["LLDP"])]
    rows[1]["neighbors"] = [dict(local_port="Gi0/2", remote_port="HundredGigE1/0/1",
        management_ips=["192.0.2.1"], protocols=["LLDP"])]
    links, unresolved = resolve_links(consolidate(rows)[0])
    assert not unresolved and len(links) == 1
    assert links[0]["confidence"] == "bidirectional"
    assert {links[0]["source_interface"], links[0]["target_interface"]} == {"100GE1/0/1", "Gi0/2"}


def test_icmp_alias_requires_unique_nonvirtual_ownership():
    owner = observed("192.0.2.1")
    alias = observed("192.0.2.9")
    alias.update(snmp=False, identity={})
    owner["addresses"] = [{"address": alias["ip"], "virtual": True}]
    assert len(consolidate([owner, alias])[0]) == 2
    owner["addresses"][0]["virtual"] = False
    assert len(consolidate([owner, alias])[0]) == 1
    other = observed("192.0.2.2", "other", "other", "other")
    other["addresses"] = copy.deepcopy(owner["addresses"])
    assert len(consolidate([owner, other, alias])[0]) == 3


def test_snmp_probe_runs_even_with_no_icmp_and_respects_scope(monkeypatch):
    from services import network_discovery as module
    calls = []
    async def probe(ip, profiles, options, *args):
        calls.append(ip)
        row = observed(ip)
        row["profile"] = "global"
        row["interfaces"] = [{"if_index": 1, "name": "Gi0/1"}]
        return row
    async def enrich(row, *args):
        return row
    monkeypatch.setattr(module, "collect", probe)
    monkeypatch.setattr(module, "enrich", enrich)
    settings = validate_settings({"scope": ["192.0.2.1", "192.0.2.1-192.0.2.2"], "options": {"icmp": False}})
    progress = []
    def record(counters, **kwargs):
        progress.append((counters.get("stage"), counters.get("inventory_checked"), counters.get("inventory_total")))
    rows, counts = asyncio.run(scan(settings, [("global", {})], record, lambda: False))
    assert sorted(calls) == ["192.0.2.1", "192.0.2.2"]
    assert counts["snmp"] == 2 and len(rows) == 2
    assert ("interfaces-neighbors", 0, 1) in progress
    assert ("interfaces-neighbors", 1, 1) in progress


def test_cancel_before_probe_has_partial_results_and_no_requests(monkeypatch):
    settings = validate_settings({"scope": ["192.0.2.0/24"]})
    rows, counters = asyncio.run(scan(settings, [], lambda *args, **kwargs: None, lambda: True))
    assert rows == [] and counters["checked"] == 0


def test_job_api_admin_only_and_icmp_job_queues_without_touching_map(app, client):
    login(client, "testuser", "User123!")
    assert client.get("/api/network-discovery/jobs").status_code == 403
    with app.app_context():
        user = User.query.filter_by(username="testuser").one()
        user.is_admin = True
        db.session.commit()
    response = client.post("/api/network-discovery/jobs", json={"scope": ["192.0.2.1"], "options": {"snmp": False}})
    assert response.status_code == 202
    jid = response.get_json()["id"]
    assert client.get("/api/network-discovery/jobs/" + jid).get_json()["status"] == "queued"
    summary = client.get("/api/network-discovery/jobs/" + jid + "?summary=1").get_json()
    assert summary["status"] == "queued" and summary["progress"]["total"] == 1
    assert "results" not in summary and "settings" not in summary
    assert "address_results" not in summary["progress"]
    assert client.delete("/api/network-discovery/jobs/" + jid).get_json()["status"] == "cancelled"


def test_transactional_import_repeated_job_and_second_job_reconcile(app):
    with app.app_context():
        user = User.query.filter_by(username="testuser").one()
        target = Map.query.filter_by(name="Own Map").one()
        typ = DeviceType.query.first()
        settings = validate_settings({"scope": ["192.0.2.1"], "options": {"snmp": False}})
        row = observed("192.0.2.1")
        row.update(snmp=False, icmp=True, identity={})
        job = NetworkDiscoveryJob(id="job-a", owner_id=user.id, map_id=target.id, settings=settings,
            results=build_results([row], settings, target.id), status="completed")
        db.session.add(job)
        job.results["devices"][0]["type_id"] = typ.id
        # JSON assignment ensures the reviewed value is persisted.
        job.results = copy.deepcopy(job.results)
        did = job.results["devices"][0]["id"]
        payload = dict(revision=job.results["revision"], positions={did: {"x": 100, "y": 120}})
        result = import_results(job, payload, user.id)
        db.session.commit()
        assert len(result["devices"]) == 1
        assert import_results(job, payload, user.id) == result
        second = NetworkDiscoveryJob(id="job-b", owner_id=user.id, map_id=target.id, settings=settings,
            results=build_results([row], settings, target.id), status="completed")
        db.session.add(second)
        value = import_results(second, dict(revision=second.results["revision"]), user.id)
        db.session.commit()
        assert value["devices"] == []
        assert DeviceIP.query.filter_by(ip_address="192.0.2.1").count() == 1


def test_failed_discovery_probe_does_not_disable_explicit_snmp_monitoring(app):
    from cryptography.fernet import Fernet
    from models import SnmpConfiguration
    from services import snmp_configuration
    with app.app_context():
        app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        snmp_configuration.save_profile(dict(options=dict(enabled=True, allowed_networks=["192.0.2.0/24"]),
            secrets=dict(community="fixture")))
        user = User.query.filter_by(username="testuser").one()
        kind = DeviceType.query.first()
        settings = validate_settings({"scope": ["192.0.2.58"]})
        row = observed("192.0.2.58")
        row.update(snmp=False, icmp=True, identity={}, snmp_state="unavailable")
        result = build_results([row], settings, None)
        result["devices"][0]["type_id"] = kind.id
        job = NetworkDiscoveryJob(id="icmp-with-snmp-opt-in", owner_id=user.id, settings=settings,
            results=result, status="completed")
        db.session.add(job)
        imported = import_results(job, dict(revision=result["revision"], map_name="SNMP fallback",
            positions={result["devices"][0]["id"]: {"x": 1, "y": 1}}, snmp_monitoring=True), user.id)
        db.session.commit()
        device_id = imported["devices"][0]
        profile = db.session.get(SnmpConfiguration, f"device:{device_id}")
        assert profile.options["enabled"] is True
        assert profile.options["management_ip"] == "192.0.2.58"


def test_snmp_probe_reports_authentication_failure_without_disabling_snmp(monkeypatch):
    from services import network_scan
    from services.snmp_client import SnmpRequestError
    async def fail(*args, **kwargs):
        raise SnmpRequestError("agent_status_16")
    monkeypatch.setattr(network_scan, "request", fail)
    options = validate_settings({"scope": ["192.0.2.60"], "options": {"icmp": False}})["options"]
    row = asyncio.run(network_scan.collect("192.0.2.60", [("global", dict(
        allowed_networks=["192.0.2.0/24"], context_name=""))], options,
        network_scan.RequestLimiter(100), asyncio.Semaphore(1), asyncio.Semaphore(1)))
    assert row["snmp_state"] == "auth_error"
    assert row["snmp"] is False


def test_manual_partition_rebuilds_every_link_and_can_split(app):
    with app.app_context():
        settings = validate_settings({"scope": ["192.0.2.1-192.0.2.2"]})
        result = build_results([observed("192.0.2.1"), observed("192.0.2.2")], settings, None)
        assert len(result["devices"]) == 1
        job = NetworkDiscoveryJob(results=result, settings=settings)
        value = review(job, dict(revision=result["revision"], partitions=[["192.0.2.1"], ["192.0.2.2"]]))
        assert len(value["devices"]) == 2
        with pytest.raises(ValueError):
            review(job, dict(revision=value["revision"], partitions=[["192.0.2.1"]]))



def test_probe_keeps_anycast_metadata_and_does_not_resolve_virtual_ip():
    row = observed("192.0.2.1")
    row["addresses"] = [{"address": "192.0.2.1", "virtual": True, "if_index": 42}]
    device = consolidate([row])[0][0]
    assert device["ips"][0]["virtual"]
    other = observed("192.0.2.2", "different", "different", "other")
    other["neighbors"] = [dict(local_port="Gi0/1", remote_port="Gi0/2", management_ips=["192.0.2.1"])]
    links, unresolved = resolve_links(consolidate([row, other])[0])
    assert not links and unresolved


def test_complete_link_prevents_transitive_identity_merge():
    rows = [observed("192.0.2." + str(i)) for i in [1, 2, 3]]
    for row, serials in zip(rows, [["a"], ["a", "b"], ["b"]]):
        row["identity"]["serials"] = serials
    assert len(consolidate(rows)[0]) == 2
    assert consolidate(rows) == consolidate(list(reversed(rows)))


def test_scanner_uses_real_collect_with_icmp_blocked_and_standard_oids(monkeypatch):
    from services import network_scan as module
    from services.snmp_client import SYSTEM_OIDS
    from services import monitor
    calls = []
    async def request(config, oids, operation="get", raw=False):
        calls.append((tuple(oids), operation))
        if oids == list(SYSTEM_OIDS.values()):
            return {SYSTEM_OIDS["sysName"]: "fixture", SYSTEM_OIDS["sysObjectID"]: "1.3.6.1.4.1.2011.1"}
        if oids == [module.ENGINE, module.CHASSIS_TYPE, module.CHASSIS]:
            return {module.ENGINE: b"engine", module.CHASSIS_TYPE: 4, module.CHASSIS: bytes.fromhex("001122334455")}
        return {ENTITY + ".5.1": "3", ENTITY + ".11.1": "SERIAL"}
    monkeypatch.setattr(module, "request", request)
    monkeypatch.setattr(monitor, "ping_host", lambda *args: ([], 1))
    async def execute():
        return await module.collect("192.0.2.1", [("global", {"allowed_networks": ["192.0.2.0/24"], "context_name": ""})],
            validate_settings({"scope": ["192.0.2.1"]})["options"], module.RequestLimiter(100), asyncio.Semaphore(1), asyncio.Semaphore(1))
    row = asyncio.run(execute())
    assert row["snmp"] and not row["icmp"] and row["vendor"] == "Huawei"
    assert row["identity"]["serials"] == ["serial"] and row["identity"]["chassis"] == "00:11:22:33:44:55"
    assert len(calls) == 4


def test_discovery_finds_ping_only_and_snmp_only_and_inventories_only_snmp(monkeypatch):
    from services import monitor, network_scan, network_discovery
    from services.snmp_client import SYSTEM_OIDS
    from services.windows_icmp import WindowsIcmpError
    enriched = []

    def ping(ip, *_):
        if ip.endswith(".1"):
            raise WindowsIcmpError("fixture")
        return [], 1

    async def request(config, oids, **kwargs):
        if config["target"].endswith(".2") and SYSTEM_OIDS["sysName"] in oids:
            return {SYSTEM_OIDS["sysName"]: "Managed switch"}
        return {}

    async def enrich(row, *_):
        enriched.append(row["ip"])
        return row

    monkeypatch.setattr(monitor, "ping_host", ping)
    monkeypatch.setattr(monitor, "_ping_host_subprocess", lambda *_: ([0.0], 1))
    monkeypatch.setattr(network_scan, "request", request)
    monkeypatch.setattr(network_discovery, "enrich", enrich)
    options = validate_settings({"scope": ["192.0.2.1", "192.0.2.2"]})
    profiles = [("global", {"allowed_networks": ["192.0.2.0/24"], "context_name": ""})]
    rows, counts = asyncio.run(scan(options, profiles, lambda *args, **kwargs: None, lambda: False))
    assert {(row["ip"], row["icmp"], row["snmp"]) for row in rows} == {
        ("192.0.2.1", True, False), ("192.0.2.2", False, True)}
    assert counts["icmp_only"] == counts["snmp_only"] == 1
    assert enriched == ["192.0.2.2"]


def test_discovery_keeps_ping_result_when_snmp_runs_out_of_time(monkeypatch):
    from services import network_discovery
    clock = SimpleNamespace(now=0)

    async def collect(ip, profiles, options, *args):
        row = observed(ip)
        row.update(icmp=True, snmp=False)
        options["_on_icmp"](row)
        clock.now = 10
        await asyncio.sleep(10)

    monkeypatch.setattr(network_discovery, "collect", collect)
    monkeypatch.setattr(network_discovery, "time", SimpleNamespace(monotonic=lambda: clock.now))
    options = validate_settings({"scope": ["192.0.2.1"], "options": {"duration": 5}})
    rows, counts = asyncio.run(scan(options, [], lambda *args, **kwargs: None, lambda: False))
    assert len(rows) == 1 and rows[0]["icmp"] and not rows[0]["snmp"]
    assert counts["icmp_only"] == 1 and counts["limit_reason"] == "duration-limit"


def test_enrichment_uses_legacy_ip_fallback_and_existing_lldp_decoder(monkeypatch):
    from services import network_scan as module
    from tests.test_snmp_discovery import lldp_values
    async def request(config, oids, operation="get", raw=False):
        prefix = oids[0]
        if prefix == "1.3.6.1.2.1.2.2.1":
            return {prefix + ".1.300": "300", prefix + ".2.300": "Ethernet1", prefix + ".3.300": "6"}
        if prefix == "1.3.6.1.2.1.31.1.1.1":
            return {prefix + ".1.300": "Ethernet1"}
        if prefix == LEGACY_IP:
            return {prefix + ".1.192.0.2.1": "192.0.2.1", prefix + ".2.192.0.2.1": "300", prefix + ".3.192.0.2.1": "255.255.255.0"}
        return {key: value for key, value in lldp_values().items() if key.startswith(prefix + ".")}
    monkeypatch.setattr(module, "request", request)
    async def execute():
        return await module.enrich(observed("192.0.2.1"), {}, validate_settings({"scope": ["192.0.2.1"]})["options"], module.RequestLimiter(100))
    result = asyncio.run(execute())
    assert result["addresses"][0]["interface"] == "Ethernet1"
    assert result["neighbors"][0]["local_interface_id"] == 300
    assert result["neighbors"][0]["local_port"] == "Ethernet1"


def test_optional_inventory_cancellation_keeps_topology_evidence(monkeypatch):
    from services import network_scan as module
    from services import snmp_lag
    from tests.test_snmp_discovery import lldp_values

    async def request(config, oids, operation="get", raw=False):
        prefix = oids[0]
        if prefix == snmp_lag.AGGREGATE:
            raise asyncio.CancelledError
        if prefix == "1.3.6.1.2.1.2.2.1":
            return {prefix + ".1.300": "300", prefix + ".2.300": "Ethernet1", prefix + ".3.300": "6"}
        return {key: value for key, value in lldp_values().items() if key.startswith(prefix + ".")}

    monkeypatch.setattr(module, "request", request)
    row = observed("192.0.2.1")
    options = validate_settings({"scope": ["192.0.2.1"]})["options"]
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(module.enrich(row, {}, options, module.RequestLimiter(20)))
    assert row["interfaces"][0]["name"] == "Ethernet1"
    assert row["neighbors"][0]["local_port"] == "Ethernet1"


def test_reuse_history_confirms_and_imports_link_between_existing_devices(app, client):
    login(client, "admin", "Admin123!")
    with app.app_context():
        owner = User.query.filter_by(username="admin").one()
        source = Map.query.filter_by(name="Foreign Map").one()
        target = Map.query.filter_by(name="Own Map").one()
        kind = DeviceType.query.first()
        rows = [observed("192.0.2.51"), observed("192.0.2.52", "other", "other", "00:12:34:56:78:90")]
        for index, row in enumerate(rows):
            db.session.add(Device(map_id=target.id, type_id=kind.id, name=f"Fixture {index}",
                                  ips=[DeviceIP(ip_address=row["ip"])], pos_x=index * 300, pos_y=0))
            row["interfaces"] = [dict(if_index=1, name="Gi0/1", if_type=6)]
        rows[0]["neighbors"] = [dict(local_port="Gi0/1", remote_port="unknown", management_ips=[rows[1]["ip"]],
                                    protocols=["LLDP"])]
        settings = validate_settings({"scope": [row["ip"] for row in rows]})
        original = build_results(rows, settings, source.id)
        db.session.add(NetworkDiscoveryJob(id="previous-topology", owner_id=owner.id, map_id=source.id,
                                          status="imported", results=original, settings=settings))
        db.session.commit()
        target_id = target.id
    path = "/api/network-discovery/jobs/"
    reuse = client.post(path + "previous-topology/reuse", json={"map_id": target_id})
    assert reuse.status_code == 201
    job = reuse.get_json()
    assert job["map_id"] == target_id
    result = job["results"]
    assert "observations" not in result and all("interfaces" not in row for row in result["devices"])
    assert all(row["match"] == "existing" for row in result["devices"])
    link, = result["links"]
    assert link["confidence"] == "incomplete" and "evidence" not in link
    device = client.get(path + job["id"] + "/devices/" + link["target"])
    assert device.get_json()["interfaces"][0]["name"] == "Gi0/1"
    reviewed = client.patch(path + job["id"] + "?view=review",
        json={"revision": result["revision"], "links": [
            {"id": link["id"], "target_interface": "Gi0/1", "confirm": True, "selected": True}]}).get_json()["results"]
    assert reviewed["links"][0]["confidence"] == "manual" and reviewed["links"][0]["selected"]
    imported = client.post(path + job["id"] + "/import", json={"revision": reviewed["revision"], "map_id": target_id})
    assert imported.status_code == 200
    assert len(imported.get_json()["links"]) == 1 and not imported.get_json()["devices"]
    assert client.get(path + "previous-topology?view=review").get_json()["status"] == "imported"


def test_import_retains_lldp_neighbor_without_ping_snmp_or_ip(app):
    with app.app_context():
        target = Map.query.filter_by(name="Own Map").one()
        owner = User.query.filter_by(username="admin").one()
        kind = DeviceType.query.first()
        db.session.add(Device(map_id=target.id, type_id=kind.id, name="Managed switch",
                              ips=[DeviceIP(ip_address="192.0.2.51")], pos_x=30, pos_y=0))
        db.session.flush()
        source = observed("192.0.2.51")
        source["interfaces"] = [dict(if_index=1, name="Gi0/1", if_type=6)]
        source["neighbors"] = [dict(local_port="Gi0/1", remote_port="Ethernet1", chassis_id="00:12:34:56:78:90",
                                    chassis_type=4, protocols=["LLDP"], system_name="Unmanaged neighbor")]
        settings = validate_settings({"scope": ["192.0.2.51"]})
        original = build_results([source], settings, target.id)
        neighbor = next(device for device in original["devices"] if device.get("lldp_only"))
        assert not neighbor["ips"] and neighbor["name"] == "Unmanaged neighbor"
        assert original["links"][0]["confidence"] == "unidirectional"
        job = NetworkDiscoveryJob(id="lldp-only-import", owner_id=owner.id, map_id=target.id, status="completed",
                                  results=original, settings=settings)
        db.session.add(job)
        result = review(job, dict(revision=original["revision"], devices=[
            dict(id=neighbor["id"], type_id=kind.id, primary_ip="", selected=True, ips=[])]))
        payload = dict(revision=result["revision"], positions={neighbor["id"]: dict(x=200, y=0)}, icmp_monitoring=True)
        imported = import_results(job, payload, owner.id)
        db.session.commit()
        device = db.session.get(Device, imported["devices"][0])
        assert not device.ips and not device.monitoring_enabled
        assert len(imported["links"]) == 1
        again = build_results([source], settings, target.id)
        assert next(row for row in again["devices"] if row.get("lldp_only"))["existing_id"] == device.id
        assert again["links"][0]["existing_id"] == imported["links"][0]


def test_scan_has_bounded_workers_and_cancelled_requests(monkeypatch):
    from services import network_discovery as module
    state = dict(active=0, peak=0, calls=0)
    async def probe(ip, *args):
        state["active"] += 1
        state["peak"] = max(state["peak"], state["active"])
        state["calls"] += 1
        await asyncio.sleep(.01)
        state["active"] -= 1
        return dict(ip=ip, icmp=False, snmp=False)
    monkeypatch.setattr(module, "collect", probe)
    settings = validate_settings({"scope": ["192.0.2.0/24"], "options": {"workers": 3, "snmp": False}})
    rows, counts = asyncio.run(scan(settings, [], lambda *args, **kwargs: None, lambda: state["calls"] >= 6))
    assert state["peak"] <= 3 and state["calls"] <= 8
    assert counts["checked"] < 254 and not rows


def test_review_preserves_inventory_primary_not_returned_by_snmp(app):
    with app.app_context():
        from services.network_discovery import reconcile
        target = Map.query.filter_by(name="Own Map").one()
        existing = Device.query.filter_by(map_id=target.id).first()
        existing.ips.append(DeviceIP(ip_address="192.0.2.1"))
        db.session.add(NetworkDeviceIdentity(device_id=existing.id, context="", evidence=observed("192.0.2.2")["identity"]))
        db.session.commit()
        settings = validate_settings({"scope": ["192.0.2.2"]})
        job = NetworkDiscoveryJob(map_id=target.id, settings=settings, results=build_results([observed("192.0.2.2")], settings, target.id))
        row = job.results["devices"][0]
        assert row["existing_id"] == existing.id
        assert row["primary_ip"] in {ip["address"] for ip in row["ips"]}
        review(job, dict(revision=job.results["revision"], devices=[dict(id=row["id"], primary_ip=row["primary_ip"])]))


def test_stale_map_rejected_before_import(app):
    with app.app_context():
        target = Map.query.filter_by(name="Own Map").one()
        settings = validate_settings({"scope": ["192.0.2.1"], "options": {"snmp": False}})
        row = observed("192.0.2.1"); row.update(snmp=False, identity={})
        job = NetworkDiscoveryJob(map_id=target.id, settings=settings, results=build_results([row], settings, target.id))
        existing = Device.query.filter_by(map_id=target.id).first(); existing.pos_x += 123
        db.session.commit()
        with pytest.raises(ValueError, match="Map changed"):
            import_results(job, dict(revision=job.results["revision"]), target.owner_id)
        db.session.rollback()


def test_migration_creates_discovery_tables_idempotently(app):
    from sqlalchemy import inspect
    from migrate_db import _ensure_supported_schema_objects
    with app.app_context():
        NetworkDeviceIdentity.__table__.drop(db.engine)
        NetworkDiscoveryJob.__table__.drop(db.engine)
        with db.engine.begin() as conn:
            _ensure_supported_schema_objects(conn)
            _ensure_supported_schema_objects(conn)
        assert {"network_device_identity", "network_discovery_job"} <= set(inspect(db.engine).get_table_names())



def test_named_profiles_share_encrypted_storage_and_range_policy(app, client):
    from cryptography.fernet import Fernet
    from models import SnmpConfiguration
    from services import snmp_configuration
    from services.network_discovery import profiles_for
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    login(client, "admin", "Admin123!")
    with app.app_context():
        snmp_configuration.save_profile({"options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]}, "secrets": {"community": "global-fixture"}})
    response = client.post("/api/network-discovery/profiles", json={"name": "Campus", "options": {"enabled": True}, "secrets": {"community": "campus-fixture"}})
    assert response.status_code == 201 and b"campus-fixture" not in response.data
    settings = validate_settings({"scope": ["198.51.100.1", "192.0.2.1-192.0.2.2"], "profiles": ["discovery:Campus"],
        "profile_ranges": {"discovery:Campus": "192.0.2.2"}})
    with app.app_context():
        configured = profiles_for(settings)
        assert configured[0][1]["community"] == "campus-fixture"
        assert configured[0][1]["_addresses"] == {"192.0.2.2"}
        assert snmp_configuration.decrypt(db.session.get(SnmpConfiguration, "global"))["community"] == "global-fixture"
        assert "campus-fixture" not in db.session.get(SnmpConfiguration, "discovery:Campus").encrypted_secrets
    assert b"campus-fixture" not in client.get("/api/network-discovery/jobs").data
    assert client.post("/api/network-discovery/profiles", json={"name": "bad", "options": {"allowed_networks": ["0.0.0.0/0"]}}).status_code == 400


def test_context_collision_cannot_merge_with_unscoped_inventory(app):
    with app.app_context():
        target = Map.query.filter_by(name="Own Map").one()
        existing = Device.query.filter_by(map_id=target.id).first(); existing.ips.append(DeviceIP(ip_address="192.0.2.1")); db.session.commit()
        row = observed("192.0.2.1"); row["context"] = "VRF-B"; row["identity"]["context"] = "VRF-B"
        settings = validate_settings({"scope": ["192.0.2.1"]})
        result = build_results([row], settings, target.id)
        assert result["devices"][0]["existing_id"] is None
        assert result["devices"][0]["match"] == "conflict"


def test_api_import_rolls_back_new_map_and_first_device_on_late_error(app, client):
    login(client, "admin", "Admin123!")
    with app.app_context():
        owner = User.query.filter_by(username="admin").one()
        settings = validate_settings({"scope": ["192.0.2.1-192.0.2.2"], "options": {"snmp": False}})
        rows = [observed("192.0.2.1"), observed("192.0.2.2")]
        for row in rows: row.update(snmp=False, identity={})
        result = build_results(rows, settings, None)
        for row in result["devices"]: row["type_id"] = DeviceType.query.first().id
        job = NetworkDiscoveryJob(id="rollback-job", owner_id=owner.id, settings=settings, results=result, status="completed")
        db.session.add(job); db.session.commit()
        counts = (Map.query.count(), Device.query.count())
        payload = dict(revision=result["revision"], map_id=None, map_name="Must rollback", positions={result["devices"][0]["id"]: dict(x=1,y=2)})
    response = client.post("/api/network-discovery/jobs/rollback-job/import", json=payload)
    assert response.status_code == 409
    with app.app_context():
        assert (Map.query.count(), Device.query.count()) == counts
        assert db.session.get(NetworkDiscoveryJob, "rollback-job").status == "completed"


def test_job_owner_isolation_between_administrators(app, client):
    with app.app_context():
        owner = User.query.filter_by(username="testuser").one(); owner.is_admin = True
        job = NetworkDiscoveryJob(id="private-job", owner_id=owner.id, settings={}, results={}, progress={})
        db.session.add(job); db.session.commit()
    login(client, "admin", "Admin123!")
    assert client.get("/api/network-discovery/jobs/private-job").status_code == 404
    assert "private-job" not in client.get("/api/network-discovery/jobs").get_data(as_text=True)


def test_existing_global_profile_works_after_out_of_policy_first_address(app):
    from cryptography.fernet import Fernet
    from services.snmp_configuration import save_profile
    from services.network_discovery import profiles_for
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        save_profile({"options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]}, "secrets": {"community": "fixture"}})
        settings = validate_settings({"scope": ["10.0.0.1", "192.0.2.1"]})
        assert profiles_for(settings)[0][1]["_addresses"] == {"192.0.2.1"}



def test_icmp_discovered_aliases_do_not_enable_extra_targets():
    from services.monitor import monitoring_addresses
    ips = [SimpleNamespace(ip_address=ip) for ip in ["192.0.2.1", "192.0.2.2"]]
    legacy = SimpleNamespace(ips=ips)
    discovered = SimpleNamespace(ips=ips, network_identity=SimpleNamespace(addresses=[{"address": "192.0.2.2", "primary": True}]))
    assert monitoring_addresses(legacy) == ["192.0.2.1", "192.0.2.2"]
    assert monitoring_addresses(discovered) == ["192.0.2.2"]
    discovered.ips = ips[:1]
    assert monitoring_addresses(discovered) == ["192.0.2.1"]



@pytest.mark.parametrize("chassis,subtype", [("00:00:5e:00:01:01",4), ("same-hostname",7), ("01:00:5e:00:00:01",4)])
def test_virtual_or_local_chassis_is_not_independent_hardware_evidence(chassis, subtype):
    a = dict(engine=["cloned"], serials=[], chassis=chassis, chassis_type=subtype)
    assert not strong_match(a, dict(a))



def test_shared_unicast_claims_do_not_turn_vrrp_into_owned_inventory():
    a, b = observed("192.0.2.1"), observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")
    for row in [a,b]: row["addresses"] = [dict(address="192.0.2.254",virtual=False)]
    devices, _ = consolidate([a,b])
    assert len(devices) == 2
    for device in devices:
        shared = next(ip for ip in device["ips"] if ip["address"] == "192.0.2.254")
        assert shared["ambiguous"] and not shared["selected"]


def test_import_persists_parallel_links_routes_evidence_and_selective_monitors(app):
    from cryptography.fernet import Fernet
    from models import NetworkLinkEvidence, SnmpLinkInterface, SnmpInterfaceMonitor
    from services.snmp_configuration import save_profile
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        save_profile({"options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]}, "secrets": {"community": "fixture"}})
        rows = [observed("192.0.2.1"), observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")]
        for i,row in enumerate(rows):
            row["profile"] = "global"
            row["interfaces"] = [dict(if_index=p,name="Gi0/"+str(p)) for p in [1,2]]
            row["neighbors"] = [dict(local_port="Gi0/"+str(p),remote_port="Gi0/"+str(p),management_ips=[rows[1-i]["ip"]],protocols=["LLDP","CDP"]) for p in [1,2]]
        settings = validate_settings({"scope": ["192.0.2.1-192.0.2.2"]})
        result = build_results(rows,settings,None)
        for row in result["devices"]: row["type_id"] = DeviceType.query.first().id
        owner = User.query.filter_by(username="admin").one()
        job = NetworkDiscoveryJob(id="links-job",owner_id=owner.id,settings=settings,results=result,status="completed")
        db.session.add(job);db.session.commit()
        route = dict(mode="segments",origin="layout",points=[dict(weight=.5,distance=30)])
        payload = dict(map_name="Parallel",map_id=None,revision=result["revision"],snmp_monitoring=True,monitor_links=True,
            positions={row["id"]:dict(x=i*300,y=0) for i,row in enumerate(result["devices"])}, routes={result["links"][0]["id"]:route})
        imported = import_results(job,payload,owner.id);db.session.commit()
        assert len(imported["links"]) == 2 and imported["monitoring_endpoints"] == 4
        assert NetworkLinkEvidence.query.filter(NetworkLinkEvidence.link_id.in_(imported["links"])).count() == 2
        assert SnmpLinkInterface.query.filter(SnmpLinkInterface.link_id.in_(imported["links"]),SnmpLinkInterface.enabled.is_(True)).count() == 4
        assert SnmpInterfaceMonitor.query.count() == 4
        assert sum(link.manual_route == route for link in Link.query.filter_by(map_id=imported["map_id"])) == 1
        second = NetworkDiscoveryJob(id="links-again",owner_id=owner.id,map_id=imported["map_id"],settings=settings,
            results=build_results(rows,settings,imported["map_id"]),status="completed")
        db.session.add(second)
        assert all(link["existing_id"] for link in second.results["links"])
        again = import_results(second,dict(revision=second.results["revision"]),owner.id);db.session.commit()
        assert not again["devices"] and not again["links"]


def test_discovery_creates_valid_initial_viewport_and_no_editor_page(app,client):
    from flask import render_template
    from flask_login import login_user
    from models import UserMapSettings
    with app.test_request_context('/'):
        owner = User.query.filter_by(username="admin").one();login_user(owner)
        html = render_template("no_maps.html")
        assert 'networkDiscoveryCreate' in html and 'network-discovery.min.js' in html
        settings = validate_settings({"scope":["192.0.2.1"],"options":{"snmp":False}})
        row=observed("192.0.2.1");row.update(snmp=False,identity={})
        result=build_results([row],settings,None); result["devices"][0]["type_id"]=DeviceType.query.first().id
        job=NetworkDiscoveryJob(id="view-job",owner_id=owner.id,settings=settings,results=result,status="completed")
        db.session.add(job)
        imported=import_results(job,dict(revision=result["revision"],map_name="Viewport",positions={result["devices"][0]["id"]:dict(x=10000,y=20)},
            viewport=dict(pan_x=-6900,pan_y=400,zoom=.75)),owner.id)
        db.session.commit()
        view=db.session.get(UserMapSettings,(owner.id,imported["map_id"]))
        assert view.pan_x == -6900 and view.zoom == .75



def test_gated_snmp_retries_are_visible_to_the_shared_rate_limit(monkeypatch):
    from services import snmp_client
    calls = []
    async def request(config, *args):
        calls.append(config["retries"])
        await config["_request_gate"]()
        if len(calls) == 1: raise snmp_client.SnmpRequestError("RequestTimedOut")
        return {"result": "ok"}
    gates = []
    async def gate(): gates.append(True)
    monkeypatch.setattr(snmp_client, "_request", request)
    assert asyncio.run(snmp_client.request({"retries":1,"_request_gate":gate}, ["1.3.6.1"])) == {"result":"ok"}
    assert calls == [0,0] and len(gates) == 2
