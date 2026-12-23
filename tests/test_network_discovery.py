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


def test_ip_mib_reciprocal_ownership_can_corroborate_a_chassis_but_never_a_virtual_address():
    a = observed("192.0.2.1")
    b = observed("198.51.100.1")
    for row in (a, b):
        row["identity"].update(serials=[], engine=[])
        row["addresses"] = [dict(address=item["ip"], if_index=1, source="IP-MIB") for item in (a, b)]
    assert len(consolidate([a, b])[0]) == 1
    a["addresses"][1]["virtual"] = True
    devices, _ = consolidate([a, b])
    assert len(devices) == 2
    assert all(ip.get("virtual") for row in devices for ip in row["ips"] if ip["address"] == b["ip"])


def test_partial_lldp_retries_only_missing_tables_on_a_confirmed_alias(monkeypatch, app):
    from services import network_discovery, network_scan, snmp_discovery
    from services.snmp_client import SnmpRequestError
    from tests.test_snmp_discovery import lldp_values

    addresses = ["192.0.2.1", "198.51.100.1", "203.0.113.1", "192.0.2.2"]
    calls = []

    async def collect(ip, *_):
        if ip == addresses[-1]:
            return observed(ip, serial="leaf", engine="leaf", chassis="00:11:22:33:44:55", profile="global")
        return observed(ip, chassis="00:11:22:33:44:66", profile="global")

    async def request(config, oids, **kwargs):
        ip, oid = config["target"], oids[0]
        calls.append((ip, oid))
        if oid in {network_scan.IF_TABLE, network_scan.IFX_TABLE}:
            port = "Ethernet49" if ip == addresses[-1] else "Eth1"
            return {oid + ".1.300": "300", oid + ".2.300": port} if oid == network_scan.IF_TABLE else {oid + ".1.300": port}
        if oid.startswith(snmp_discovery.LLDP) and ip == addresses[0]:
            raise SnmpRequestError("agent_status_16")
        if ip == addresses[1]:
            return {key: value for key, value in lldp_values().items() if key.startswith(oid + ".")}
        return {}

    monkeypatch.setattr(network_discovery, "collect", collect)
    monkeypatch.setattr(network_scan, "request", request)
    settings = validate_settings({"scope": addresses, "options": {
        "icmp": False, "cdp": False, "additional_ips": False, "rate": 100}})
    rows, _ = asyncio.run(scan(settings, [("global", {})], lambda *args, **kwargs: None, lambda: False))
    with app.app_context():
        result = build_results(rows, settings, None)
    assert len(result["devices"]) == 2
    core = next(row for row in result["devices"] if len(row["members"]) == 3)
    assert core["primary_ip"] == addresses[0]
    assert core["discovery_snmp_ip"] == addresses[1]
    assert set(core["members"]) == set(addresses[:3])
    assert result["links"][0]["confidence"] == "unidirectional"
    assert {oid for ip, oid in calls if ip == addresses[1]} and all(
        oid.startswith(snmp_discovery.LLDP) for ip, oid in calls if ip == addresses[1])
    assert not any(ip == addresses[2] for ip, _ in calls)
    assert next(row for row in rows if row["ip"] == addresses[0])["table_states"]["LLDP"] == "access-denied"


def test_two_maps_use_the_same_physical_evidence_and_manual_port_resolution(app):
    from models import SnmpInterface
    from services.snmp_discovery import match_topology

    with app.app_context():
        map_a = Map.query.filter_by(name="Own Map").one()
        map_b = Map.query.filter_by(name="Foreign Map").one()
        a = observed("192.0.2.81")
        b = observed("192.0.2.82", serial="edge", engine="edge", chassis="00:11:22:33:44:77")
        a["system"]["sysName"], b["system"]["sysName"] = "core", "edge"
        a["interfaces"] = [dict(if_index=41, name="GE1/0/1")]
        b["interfaces"] = [dict(if_index=52, name="10GE1/0/2")]
        a["neighbors"] = [dict(local_port="GigabitEthernet1/0/1", remote_port="TenGigabitEthernet1/0/2",
                               management_ips=[b["ip"]], protocols=["LLDP"])]
        source = Device(map_id=map_a.id, name="Inventory core", ips=[DeviceIP(ip_address=a["ip"])])
        target = Device(map_id=map_a.id, name="Inventory edge", ips=[DeviceIP(ip_address=b["ip"])])
        db.session.add_all([source, target])
        db.session.flush()
        db.session.add_all([SnmpInterface(device_id=source.id, if_index=41, name="GE1/0/1"),
                            SnmpInterface(device_id=target.id, if_index=52, name="10GE1/0/2"),
                            Link(map_id=map_a.id, source_device_id=source.id, target_device_id=target.id,
                                 source_interface="GE1/0/1", target_interface="10GE1/0/2")])
        db.session.flush()
        settings = validate_settings({"scope": [a["ip"], b["ip"]]})
        first = build_results([a, b], settings, map_a.id)["links"][0]
        second = build_results([b, a], settings, map_b.id)["links"][0]
        manual = match_topology(source, a["neighbors"])[0]
        assert first["id"] == second["id"]
        assert first["existing_id"] and not second["existing_id"]
        assert manual["target_device_id"] == target.id and manual["link_ids"] == [first["existing_id"]]
        assert manual["confidence"] == second["confidence"] == "unidirectional"
        assert manual["resolved_remote_port"] == second["target_interface"] == "10GE1/0/2"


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


def test_s5700_lldp_neighbors_outside_scan_scope_and_their_monitoring(app):
    with app.app_context():
        source = observed("10.255.100.200")
        source["interfaces"] = [dict(if_index=i, name=f"GE0/0/{i}") for i in range(1, 4)]
        source["neighbors"] = [dict(protocols=["LLDP"], chassis_id=f"cisco-{i}", chassis_type=7,
            management_ips=[f"10.255.104.{161 + i}"], local_port=f"GigabitEthernet0/0/{i}",
            remote_port="Gi1/0/1", system_name=f"cisco-{i}") for i in range(1, 4)]
        settings = validate_settings({"scope": ["10.255.100.0/24"]})
        results = build_results([source], settings, None)
        assert len(results["devices"]) == 4 and len(results["links"]) == 3
        assert all(link["selected"] and link["confidence"] == "unidirectional" for link in results["links"])
        owner = User.query.filter_by(username="admin").one()
        kind = DeviceType.query.first()
        for row in results["devices"]:
            row["type_id"] = kind.id
        job = NetworkDiscoveryJob(id="huawei-outside-scope", owner_id=owner.id, settings=settings,
                                  results=results, status="completed")
        db.session.add(job)
        imported = import_results(job, dict(revision=results["revision"], map_name="S5700",
            layout=False, icmp_monitoring=True), owner.id)
        db.session.commit()
        assert len(imported["links"]) == 3 and imported["icmp_enabled"] == 4
        assert not imported["icmp_without_address"]


@pytest.mark.parametrize("icmp_neighbor", [False, True])
def test_s5700_raw_lldp_review_reuse_import_and_manual_parity(app, client, monkeypatch, icmp_neighbor):
    from services import network_discovery, network_scan, snmp_discovery
    from tests.test_snmp_discovery import lldp_values

    source_ip, remote_ip, alias_ip = "10.255.100.200", "10.255.104.10", "10.255.100.201"
    scope = [source_ip, alias_ip] + ([remote_ip] if icmp_neighbor else [])
    settings = validate_settings({"scope": scope, "options": {"rate": 100, "cdp": False, "additional_ips": False}})
    calls = []
    values = {key.replace("192.0.2.2", remote_ip): value for key, value in lldp_values().items()}
    values[snmp_discovery.LLDP + ".1.3.7.1.3.77"] = b"XGigabitEthernet0/0/1"
    values[snmp_discovery.LLDP + ".1.4.1.1.7.0.77.1"] = b"Gi1/0/48"
    values[network_scan.IFX_TABLE + ".1.900"] = "XGE0/0/1"
    values[network_scan.IF_TABLE + ".2.900"] = "XGigabitEthernet0/0/1"

    async def collect(ip, *_):
        calls.append(ip)
        row = observed(ip, chassis="00:11:22:33:44:66", profile="global")
        if ip == remote_ip:
            row.update(snmp=False, icmp=True, identity={}, system={})
        return row

    async def request(config, oids, operation="walk", **kwargs):
        assert config["target"] == source_ip or config["target"] == alias_ip
        if operation == "get":
            return {key: values[key] for key in oids if key in values}
        if oids == [snmp_discovery.LLDP + ".1.3.7.1"]:
            from services.snmp_client import SnmpRequestError
            raise SnmpRequestError("RequestTimedOut")
        return {key: value for key, value in values.items() if key.startswith(oids[0] + ".")}

    monkeypatch.setattr(network_discovery, "collect", collect)
    monkeypatch.setattr(network_scan, "request", request)
    samples, progress = asyncio.run(scan(settings, [("global", {})], lambda *a, **k: None, lambda: False))
    assert set(calls) == set(scope)  # No active SNMP on the out-of-range neighbor.
    login(client, "admin", "Admin123!")
    with app.app_context():
        owner = User.query.filter_by(username="admin").one()
        map_id = Map.query.filter_by(name="Own Map").one().id
        results = build_results(samples, settings, map_id)
        assert len(results["devices"]) == 2 and len(results["links"]) == 1
        assert results["links"][0]["selected"] and results["links"][0]["confidence"] == "unidirectional"
        assert results["links"][0]["source_interface"] == "XGE0/0/1"
        assert len(next(d for d in results["devices"] if d["snmp"])["members"]) == 2
        job = NetworkDiscoveryJob(id="huawei-pipeline", owner_id=owner.id, map_id=map_id,
            settings=settings, results=results, progress=progress, status="completed")
        if icmp_neighbor:
            # Explicitly merged/split members must survive changing target maps.
            results = review(job, dict(revision=results["revision"], partitions=[[source_ip, alias_ip], [remote_ip]]))
        for device in results["devices"]:
            device["type_id"] = DeviceType.query.first().id
        expected_id = results["links"][0]["id"]
        job.results = results
        db.session.add(job)
        db.session.commit()
    path = "/api/network-discovery/jobs/"
    fresh = client.post(path + "huawei-pipeline/reuse", json={"map_id": None, "carry_review": True}).get_json()
    link, = fresh["results"]["links"]
    assert link["selected"] and link["id"] == expected_id
    reviewed = client.patch(path + fresh["id"] + "?view=review", json={"revision": fresh["results"]["revision"],
        "links": [{"id": link["id"], "selected": True}]}).get_json()["results"]
    report = client.get(path + fresh["id"] + "/diagnostics").get_json()
    assert report["statistics"]["physical_links"] == report["statistics"]["selected_links"] == 1
    record = report["records"][0]
    assert record["source_ip"] == source_ip and record["local_port_number"] == 77
    assert record["local_port_id"] == "XGigabitEthernet0/0/1" and record["local_matches"][0]["if_index"] == 900
    assert record["target"] == link["target"] and record["import_status"] == "ready"
    reply = client.post(path + fresh["id"] + "/import", json={"revision": reviewed["revision"], "map_id": None,
        "map_name": "Huawei discovery regression", "layout": False})
    assert reply.status_code == 200, reply.get_json()
    imported = reply.get_json()
    assert len(imported["devices"]) == 2 and len(imported["links"]) == 1
    report = client.get(path + fresh["id"] + "/diagnostics").get_json()
    assert report["statistics"]["imported_links"] == 1
    assert report["records"][0]["imported_link_id"] == imported["links"][0]
    with app.app_context():
        source = Device.query.filter_by(map_id=imported["map_id"], primary_ip=source_ip).one()
        manual = snmp_discovery.match_topology(source, next(sample for sample in samples if sample["ip"] == source_ip)["neighbors"])
        assert manual[0]["status"] == "confirmed" and manual[0]["confidence"] == "unidirectional"
        assert not manual[0]["reason"]
        assert manual[0]["link_ids"] == imported["links"]
    repeated = client.post(path + fresh["id"] + "/import", json={"revision": reviewed["revision"]}).get_json()
    assert repeated["links"] == imported["links"]


def test_huawei_numeric_port_id_uses_exact_advertised_port_description():
    from services.network_identity import interface_matches
    ports = [dict(if_index=104, name="10GE0/0/4", description="Ethernet interface")]
    assert interface_matches(ports, "4", description="TenGigabitEthernet0/0/4", subtype=7) == ports
    assert interface_matches(ports, "4", description="10GE0/0/5", subtype=7) == []


@pytest.mark.parametrize("long,short", [("GigabitEthernet", "GE"), ("XGigabitEthernet", "XGE"),
    ("TenGigabitEthernet", "10GE"), ("TwentyFiveGigE", "25GE"), ("FortyGigabitEthernet", "40GE"),
    ("HundredGigabitEthernet", "100GE")])
def test_huawei_interface_aliases_keep_ambiguity(long, short):
    from services.network_identity import interface_matches
    ports = [dict(if_index=900, name=short + "0/0/1")]
    assert interface_matches(ports, long + "0/0/1", subtype=5) == ports
    assert interface_matches(ports, "77", subtype=7) == []
    assert len(interface_matches(ports + [dict(if_index=901, name=long + "0/0/1")], short + "0/0/1")) == 2


def test_conflicting_advertised_chassis_cannot_confirm_an_icmp_endpoint():
    source, target = observed("10.255.100.200"), observed("10.255.104.10")
    target.update(snmp=False, icmp=True, identity={})
    source["interfaces"] = [dict(if_index=1, name="GE0/0/1"), dict(if_index=2, name="GE0/0/2")]
    source["neighbors"] = [dict(protocols=["LLDP"], local_port=f"GE0/0/{i}", remote_port="Gi1/0/48",
        chassis_id=f"00:12:34:56:78:0{i}", chassis_type=4, management_ips=[target["ip"]]) for i in (1, 2)]
    devices, _ = consolidate([source, target])
    links, unresolved = resolve_links(devices)
    assert links == [] and len(unresolved) == 2
    assert {row["reason"] for row in unresolved} == {"conflicting-identifiers"}


def test_lldp_chassis_matching_known_interface_mac_does_not_create_duplicate_device():
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200", chassis="00:11:22:33:44:66")
    target = observed("10.255.100.201", serial="leaf", engine="leaf", chassis="00:11:22:33:44:77")
    source["interfaces"] = [dict(if_index=1, name="GE0/0/44")]
    target["interfaces"] = [dict(if_index=2, name="Gi1/0/48", mac="00:11:22:33:44:88")]
    source["neighbors"] = [dict(protocols=["LLDP"], local_port="GE0/0/44", remote_port="Gi1/0/48",
        chassis_id="00:11:22:33:44:88", chassis_type=4, management_ips=["10.255.104.10"])]
    devices = add_lldp_neighbors(consolidate([source, target])[0], 1000)
    links, unresolved = resolve_links(devices)
    assert len(devices) == 2 and len(links) == 1 and not unresolved
    assert links[0]["selected"] and links[0]["target"] == devices[1]["id"]


def test_local_lldp_interface_name_survives_missing_if_mib_without_inventing_ifindex():
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200", chassis="00:11:22:33:44:66")
    neighbor = dict(protocols=["LLDP"], local_port="GE0/0/44", local_port_id="GE0/0/44",
        local_port_subtype=5, local_port_number=77, remote_port="Gi1/0/48", port_type=5,
        chassis_id="00:11:22:33:44:55", chassis_type=4, management_ips=["10.255.104.10"])
    source["neighbors"] = [neighbor]
    devices = add_lldp_neighbors(consolidate([source])[0], 1000)
    links, unresolved = resolve_links(devices)
    assert not unresolved and links[0]["selected"]
    assert not devices[0]["interfaces"] and links[0]["evidence"][0]["local_port_evidence"] == "LLDP-local-name"
    source["neighbors"].append({**neighbor, "local_port_number": 78})
    links, _ = resolve_links(add_lldp_neighbors(consolidate([source])[0], 1000))
    assert not links[0]["selected"] and links[0]["reason"] == "local-interface-not-found"
    source["neighbors"] = [{**neighbor, "local_port_subtype": 7}]
    links, _ = resolve_links(add_lldp_neighbors(consolidate([source])[0], 1000))
    assert not links[0]["selected"]


@pytest.mark.parametrize("port,interfaces,reason", [
    ("Gi0/44", [], "local-interface-not-found"),
    ("Eth-Trunk1", [dict(if_index=1, name="Eth-Trunk1", if_type=161)], "aggregate-members-unconfirmed"),
    ("Gi0/44", [dict(if_index=1, name="Gi0/44")], "remote-interface-not-found"),
])
def test_neighbor_is_retained_when_its_link_cannot_be_confirmed(port, interfaces, reason):
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200")
    source["interfaces"] = interfaces
    source["neighbors"] = [dict(protocols=["LLDP"], chassis_id="00:12:34:56:78:90", chassis_type=4,
        management_ips=["10.255.104.163"], local_port=port,
        remote_port="" if reason == "remote-interface-not-found" else "Gi2/0/48", system_name="Cisco")]
    devices = add_lldp_neighbors(consolidate([source])[0], 1000)
    assert len(devices) == 2
    assert devices[1]["primary_ip"] == "10.255.104.163"
    links, unresolved = resolve_links(devices)
    assert not unresolved and len(links) == 1
    assert links[0]["reason"] == reason and not links[0]["selected"]


def test_network_address_chassis_preserves_neighbor_ip():
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200")
    source["interfaces"] = [dict(if_index=1, name="Gi0/44")]
    source["neighbors"] = [dict(protocols=["LLDP"], chassis_id="10.0.70.253", chassis_type=5,
        management_ips=[], local_port="Gi0/44", remote_port="Gi1/0/48", system_name="Cisco")]
    devices = add_lldp_neighbors(consolidate([source])[0], 1000)
    assert devices[1]["primary_ip"] == "10.0.70.253"
    assert not resolve_links(devices)[0][0]["selected"]


def test_cdp_neighbor_without_chassis_is_visible_but_link_requires_confirmation():
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200")
    source["interfaces"] = [dict(if_index=1, name="Gi0/44")]
    source["neighbors"] = [dict(protocols=["CDP"], chassis_id="", chassis_type=None,
        management_ips=["10.255.104.163"], local_port="Gi0/44", remote_port="Gi2/0/48", system_name="Cisco")]
    devices = add_lldp_neighbors(consolidate([source])[0], 1000)
    assert len(devices) == 2 and devices[1]["primary_ip"] == "10.255.104.163"
    links, unresolved = resolve_links(devices)
    assert not unresolved and links[0]["reason"] == "insufficient-identity" and not links[0]["selected"]


def test_cdp_hint_does_not_remove_ip_from_lldp_identified_neighbor():
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200")
    source["neighbors"] = [dict(protocols=[protocol], chassis_id=chassis, chassis_type=subtype,
        management_ips=["10.255.104.163"], local_port="Gi0/44", remote_port="Gi2/0/48", system_name="Cisco")
        for protocol, chassis, subtype in [("CDP", "", None), ("LLDP", "00:12:34:56:78:90", 4)]]
    devices = add_lldp_neighbors(consolidate([source])[0], 1000)
    assert len(devices) == 2 and devices[1]["primary_ip"] == "10.255.104.163"


def test_cdp_only_scan_retains_out_of_scope_neighbor(app):
    with app.app_context():
        source = observed("10.255.100.200")
        source["neighbors"] = [dict(protocols=["CDP"], chassis_id="", chassis_type=None,
            management_ips=["10.255.104.163"], local_port="Gi0/44", remote_port="Gi2/0/48", system_name="Cisco")]
        settings = validate_settings({"scope": ["10.255.100.200"], "options": {"lldp": False, "cdp": True}})
        result = build_results([source], settings, None)
        assert len(result["devices"]) == 2
        assert result["devices"][1]["primary_ip"] == "10.255.104.163"


def test_shared_network_chassis_address_does_not_merge_different_named_neighbors():
    from services.network_identity import add_lldp_neighbors
    source = observed("10.255.100.200")
    source["neighbors"] = [dict(protocols=["LLDP"], chassis_id="192.0.2.254", chassis_type=5,
        management_ips=["192.0.2.254"], local_port=f"Gi0/{i}", remote_port="Gi0/1", system_name=f"switch-{i}")
        for i in (1, 2)]
    devices = add_lldp_neighbors(consolidate([source])[0], 1000)
    assert len(devices) == 1
    links, unresolved = resolve_links(devices)
    assert not links and len(unresolved) == 2


@pytest.mark.parametrize("local,remote", [("GE0/0/1.100", "Gi1/0/1.100"), ("Eth-Trunk1.100", "Port-channel1.100")])
def test_subinterface_links_are_identified_and_require_explicit_selection(local, remote):
    a = observed("192.0.2.1")
    b = observed("192.0.2.2", serial="edge", engine="edge", chassis="00:11:22:33:44:77")
    a["interfaces"] = [dict(if_index=1, name=local)]
    b["interfaces"] = [dict(if_index=1, name=remote)]
    a["neighbors"] = [dict(protocols=["LLDP"], management_ips=[b["ip"]],
        local_port=local, remote_port=remote)]
    links, unresolved = resolve_links(consolidate([a, b])[0])
    assert not unresolved
    assert links[0]["kind"] == "logical"
    assert not links[0]["selected"]


@pytest.mark.parametrize("include_logical", [False, True])
def test_logical_link_import_respects_option_for_older_snapshots(app, include_logical):
    with app.app_context():
        a = observed("192.0.2.1")
        b = observed("192.0.2.2", serial="edge", engine="edge", chassis="00:11:22:33:44:77")
        for row in (a, b):
            row["interfaces"] = [dict(if_index=1, name="GE0/0/1.100")]
        a["neighbors"] = [dict(protocols=["LLDP"], management_ips=[b["ip"]],
            local_port="GE0/0/1.100", remote_port="GE0/0/1.100")]
        settings = validate_settings({"scope": ["192.0.2.1-192.0.2.2"]})
        results = build_results([a, b], settings, None)
        owner = User.query.filter_by(username="admin").one()
        kind = DeviceType.query.first()
        for row in results["devices"]:
            row["type_id"] = kind.id
        results["links"][0].pop("kind")
        results["links"][0]["selected"] = True
        job = NetworkDiscoveryJob(id="logical-snapshot", owner_id=owner.id, settings=settings,
                                  results=results, status="completed")
        db.session.add(job)
        imported = import_results(job, dict(revision=results["revision"], map_name="Subinterfaces",
            layout=False, include_logical=include_logical), owner.id)
        assert len(imported["links"]) == int(include_logical)
        outcome = imported["link_outcomes"][results["links"][0]["id"]]
        assert outcome["reason"] == (None if include_logical else "logical-interface-opt-in")


def test_aggregate_observation_is_kept_for_review_and_does_not_hide_physical_members():
    a = observed("192.0.2.1")
    b = observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")
    a["interfaces"] = [dict(if_index=1, name="Eth-Trunk1", if_type=161), dict(if_index=2, name="GE1/0/1")]
    b["interfaces"] = [dict(if_index=1, name="Po1", if_type=161), dict(if_index=2, name="Gi1/0/1")]
    a["neighbors"] = [dict(local_port=local, remote_port=remote, management_ips=[b["ip"]], protocols=["LLDP"])
                      for local, remote in (("Eth-Trunk1", "Port-channel1"), ("GE1/0/1", "GigabitEthernet1/0/1"))]
    links, unresolved = resolve_links(consolidate([a, b])[0])
    assert not unresolved
    by_confidence = {link["confidence"]: link for link in links}
    assert by_confidence["unidirectional"]["selected"]
    assert by_confidence["logical-aggregate"]["reason"] == "aggregate-members-unconfirmed"
    assert not by_confidence["logical-aggregate"]["selected"]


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


def test_locked_map_can_start_discovery_but_cannot_receive_an_import(app, client):
    login(client, "admin", "Admin123!")
    api = "/api/network-discovery/jobs"
    payload = {"scope": ["192.0.2.1"], "options": {"snmp": False}}
    with app.app_context():
        target = Map.query.filter_by(name="Own Map").one()
        owner = User.query.filter_by(username="admin").one()
        target_id = target.id
        results = build_results([observed("192.0.2.1")], validate_settings(payload), target_id)
        db.session.add(NetworkDiscoveryJob(id="before-lock", owner_id=owner.id, map_id=target_id,
            settings=validate_settings(payload), status="completed", results=results))
        target.is_locked = True
        db.session.commit()
        device_count = Device.query.filter_by(map_id=target_id).count()

    scan_response = client.post(api, json={**payload, "map_id": target_id})
    assert scan_response.status_code == 202
    assert scan_response.get_json()["map_id"] is None
    assert scan_response.get_json()["status"] == "queued"
    assert client.post(api, json={**payload, "map_id": 1000000}).status_code == 403
    assert client.post(f"{api}/before-lock/reuse", json={"map_id": target_id}).status_code == 403
    response = client.post(f"{api}/before-lock/import", json={
        "revision": results["revision"], "map_id": target_id})
    assert response.status_code == 409
    assert "Целевая карта недоступна" in response.get_json()["error"]
    with app.app_context():
        assert Device.query.filter_by(map_id=target_id).count() == device_count


def test_locking_map_during_discovery_does_not_cancel_scan(app, monkeypatch):
    from services import network_discovery

    with app.app_context():
        target = Map.query.filter_by(name="Own Map").one()
        owner = User.query.filter_by(username="admin").one()
        target_id = target.id
        job = NetworkDiscoveryJob(id="lock-during-scan", owner_id=owner.id, map_id=target_id,
            settings=validate_settings({"scope": ["192.0.2.1"], "options": {"snmp": False}}),
            status="running")
        db.session.add(job)
        db.session.commit()

    async def lock_during_scan(settings, profiles, progress, cancelled):
        db.session.get(Map, target_id).is_locked = True
        db.session.commit()
        assert not cancelled()
        return [observed("192.0.2.1")], {"errors": 0}

    monkeypatch.setattr(network_discovery, "scan", lock_during_scan)
    monkeypatch.setattr(network_discovery, "emit_background", lambda *args, **kwargs: None)
    assert network_discovery.snmp_jobs._slots.acquire(blocking=False)
    network_discovery.run(app, "lock-during-scan")
    with app.app_context():
        saved = db.session.get(NetworkDiscoveryJob, "lock-during-scan")
        assert saved.status == "completed"
        assert len(saved.results["devices"]) == 1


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


@pytest.mark.parametrize("access", [True, False])
def test_import_without_layout_respects_manual_access_and_explicit_profile(app, access):
    from cryptography.fernet import Fernet
    from services import snmp_configuration
    with app.app_context():
        app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        snmp_configuration.save_profile(dict(options=dict(enabled=True, allowed_networks=["192.0.2.0/24"]),
            secrets=dict(community="fixture")))
        named = snmp_configuration.save_profile(dict(mode="individual", options=dict(enabled=True),
            secrets=dict(community="named-fixture")), discovery_name="Import")
        owner = User.query.filter_by(username="admin").one()
        settings = validate_settings({"scope": ["192.0.2.58"]})
        results = build_results([observed("192.0.2.58", profile="global")], settings, None)
        row = results["devices"][0]
        row["type_id"] = DeviceType.query.first().id
        job = NetworkDiscoveryJob(id="unplaced-access", owner_id=owner.id, settings=settings,
                                  results=results, status="completed")
        db.session.add(job)
        imported = import_results(job, dict(revision=results["revision"], map_name="Unplaced",
            layout=False, snmp_access=access, snmp_profile=named.scope, snmp_monitoring=False), owner.id)
        db.session.commit()
        device = db.session.get(Device, imported["devices"][0])
        assert device.unplaced and device.monitoring_enabled
        if access:
            config = snmp_configuration.resolve(device)
            assert config["community"] == "named-fixture"
            assert config["periodic_polling"] is False
        else:
            with pytest.raises(snmp_configuration.SnmpDisabled):
                snmp_configuration.resolve(device)


@pytest.mark.parametrize("periodic", [True, False])
def test_import_uses_saved_profile_and_separates_three_address_roles(app, periodic, monkeypatch):
    from blueprints.api.snmp import configuration
    from cryptography.fernet import Fernet
    from models import SnmpDeviceSchedule
    from services import snmp_configuration, snmp_interfaces, snmp_inventory, snmp_jobs, snmp_periodic
    from services.monitor import monitoring_addresses

    with app.app_context():
        app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        snmp_configuration.save_profile(dict(options=dict(enabled=True, allowed_networks=["192.0.2.0/24"]),
            secrets=dict(community="global-fixture")))
        named = snmp_configuration.save_profile(dict(mode="individual", options=dict(enabled=True, version="3",
            username="fixture-user", security_level="authNoPriv"),
            secrets=dict(auth_password="fixture-passphrase")), discovery_name="Fixture v3")
        user = User.query.filter_by(username="admin").one()
        a = observed("192.0.2.91", profile=named.scope)
        b = observed("192.0.2.92", profile=named.scope)
        a["addresses"] = [{"address": ip, "source": "IP-MIB"} for ip in ("192.0.2.93", "192.0.2.94")]
        a["interfaces"] = [dict(if_index=1, name="GE1/0/1")]
        settings = validate_settings({"scope": [a["ip"], b["ip"]]})
        snapshot = build_results([a, b], settings, None)
        row, = snapshot["devices"]
        row["type_id"] = DeviceType.query.first().id
        job = NetworkDiscoveryJob(id="addresses", owner_id=user.id, settings=settings,
                                  results=snapshot, status="completed")
        db.session.add(job)
        reviewed = review(job, dict(revision=snapshot["revision"], devices=[dict(
            id=row["id"], primary_ip=a["ip"], snmp_ip=b["ip"], monitoring_ip="192.0.2.93",
            ips=[a["ip"], b["ip"], "192.0.2.93"])]))
        value = import_results(job, dict(revision=reviewed["revision"], map_name="Addresses",
            positions={row["id"]: dict(x=0, y=0)}, snmp_monitoring=periodic), user.id)
        db.session.commit()
        device = db.session.get(Device, value["devices"][0])
        assert device.primary_ip == a["ip"] and device.monitoring_enabled
        assert {ip.ip_address for ip in device.ips} == {a["ip"], b["ip"], "192.0.2.93"}
        assert monitoring_addresses(device) == ["192.0.2.93"]
        assert snmp_configuration.resolve(device)["target"] == b["ip"]
        assert snmp_configuration.resolve(device)["version"] == "3"
        assert snmp_configuration.profile(device.id).encrypted_secrets is None
        assert snmp_configuration.profile(device.id).options["credential_profile"] == named.scope
        with app.test_request_context():
            public = configuration(device.id).get_json()
            assert public["credential_profile"] == "Fixture v3"
            assert public["inherited_options"]["version"] == "3"
            assert "fixture-passphrase" not in json.dumps(public)
        if periodic:
            schedule = db.session.get(SnmpDeviceSchedule, device.id)
            did = device.id
            snmp_periodic.plan(app, now=schedule.next_inventory + 1, force=True)
            db.session.expire_all()
            schedule = db.session.get(SnmpDeviceSchedule, did)
            assert schedule.inventory_status == "queued"

            async def discover(config):
                assert config["target"] == b["ip"]
                return [dict(if_index=1, name="GE1/0/1")]

            monkeypatch.setattr(snmp_interfaces, "discover", discover)
            schedule.inventory_status = "running"
            db.session.commit()
            assert snmp_inventory.execute(app, did, schedule.inventory_token, device.map_id)
        else:
            with pytest.raises(snmp_configuration.SnmpDisabled):
                snmp_configuration.resolve_monitoring(device)
            assert snmp_jobs.start(app, device)
            assert snmp_inventory.acquire_manual(device)
        snmp_configuration.save_profile(dict(options=dict(access_allowed=False)))
        with pytest.raises(snmp_configuration.SnmpDisabled):
            snmp_configuration.resolve(device)


def test_temporary_credentials_are_encrypted_and_absent_from_history_and_diagnostics(app, client):
    from cryptography.fernet import Fernet
    from models import SnmpConfiguration
    from services import snmp_configuration

    with app.app_context():
        app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        snmp_configuration.save_profile(dict(options=dict(allowed_networks=["192.0.2.0/24"])))
    login(client, "admin", "Admin123!")
    api = "/api/network-discovery/jobs"
    secret = "temporary-fixture-community"
    response = client.post(api, json=dict(scope=["192.0.2.1"], temporary_profile={
        "options": {"enabled": True, "version": "2c"}, "secrets": {"community": secret}}))
    assert response.status_code == 202
    job = response.get_json()["id"]
    profile_id = "temporary:" + job
    with app.app_context():
        profile = db.session.get(SnmpConfiguration, profile_id)
        assert secret not in profile.encrypted_secrets
        assert snmp_configuration.decrypt(profile)["community"] == secret
    assert all(profile["id"] != profile_id for profile in client.get(api).get_json()["profiles"])
    assert secret not in response.get_data(as_text=True)
    assert secret not in client.get(f"{api}/{job}/diagnostics").get_data(as_text=True)
    assert client.delete(f"{api}/{job}").get_json()["status"] == "cancelled"
    with app.app_context():
        assert db.session.get(SnmpConfiguration, profile_id) is None


def test_existing_device_snmp_access_changes_only_with_explicit_import_option(app):
    from cryptography.fernet import Fernet
    from services import snmp_configuration

    with app.app_context():
        app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        snmp_configuration.save_profile(dict(options=dict(enabled=True, allowed_networks=["192.0.2.0/24"]),
            secrets=dict(community="global-fixture")))
        user = User.query.filter_by(username="admin").one()
        target = Map.query.filter_by(name="Own Map").one()
        device = Device(name="Existing device", map_id=target.id, monitoring_enabled=False,
                        ips=[DeviceIP(ip_address="192.0.2.36")])
        db.session.add(device)
        db.session.flush()
        snmp_configuration.save_profile(dict(mode="individual", options=dict(enabled=False, poll_interval=180)), device.id)
        settings = validate_settings({"scope": ["192.0.2.36"]})
        for update in (False, True):
            results = build_results([observed("192.0.2.36", profile="global")], settings, target.id)
            job = NetworkDiscoveryJob(id=f"repair-{update}", owner_id=user.id, map_id=target.id,
                                      settings=settings, results=results, status="completed")
            db.session.add(job)
            imported = import_results(job, dict(revision=results["revision"], update_snmp_access=update), user.id)
            db.session.commit()
            assert imported["devices"] == [] and not device.monitoring_enabled
            if not update:
                with pytest.raises(snmp_configuration.SnmpDisabled):
                    snmp_configuration.resolve(device)
            else:
                target_config = snmp_configuration.resolve(device)
                assert target_config["target"] == "192.0.2.36"
                assert target_config["poll_interval"] == 180
                assert not target_config["periodic_polling"]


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


@pytest.mark.parametrize("interrupted_prefix", [
    "1.3.6.1.2.1.2.2.1", "1.3.6.1.4.1.9.9.23.1.2.1.1", "1.0.8802.1.1.2.1.4.1.1.10",
])
def test_huawei_port_identity_survives_optional_walk_timeout(monkeypatch, app, interrupted_prefix):
    from services import network_scan as module, snmp_discovery

    values = {}
    p = snmp_discovery.LLDP
    for i in range(7):
        local = f"GigabitEthernet0/0/{44 + i}" if i < 5 else f"XGigabitEthernet0/0/{i - 4}"
        # LLDP local port numbers, IF-MIB indices and DB IDs are unrelated.
        values.update({
            p + f".1.3.7.1.2.{77 + i}": b"5",
            p + f".1.3.7.1.3.{77 + i}": local.encode(),
            p + f".1.4.1.1.4.0.{77 + i}.1": "4",
            p + f".1.4.1.1.5.0.{77 + i}.1": bytes([0, 18, 52, 86, 120, i]),
            p + f".1.4.1.1.6.0.{77 + i}.1": "5",
            p + f".1.4.1.1.7.0.{77 + i}.1": b"Gi1/0/48",
            p + f".1.4.1.1.9.0.{77 + i}.1": f"neighbor-{i}".encode(),
            p + f".1.4.2.1.3.0.{77 + i}.1.1.4.10.255.104.{162 + i}": "2",
            module.IFX_TABLE + f".1.{900 + i}": local,
            module.IFX_TABLE + f".15.{900 + i}": "1000" if i < 5 else "10000",
            module.IF_TABLE + f".2.{900 + i}": local,
        })
    calls = []
    async def request(config, oids, **kwargs):
        prefix = oids[0]
        calls.append((prefix, config["_walk_repetitions"]))
        if prefix == interrupted_prefix:
            raise asyncio.CancelledError()
        return {key: value for key, value in values.items() if key.startswith(prefix + ".")}

    monkeypatch.setattr(module, "request", request)
    row = observed("10.255.100.200")
    settings = validate_settings({"scope": [row["ip"]]})
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(module.enrich(row, {}, settings["options"], module.RequestLimiter(100)))
    assert len(row["interfaces"]) == len(row["neighbors"]) == 7
    if interrupted_prefix != snmp_discovery.CDP:
        assert sorted(port["speed_bps"] for port in row["interfaces"]) == [10**9] * 5 + [10**10] * 2
    assert all(repetitions == 2 for prefix, repetitions in calls if prefix.startswith(p))
    with app.app_context():
        results = build_results([row], settings, None)
        assert len(results["devices"]) == 8
        assert len(results["links"]) == 7
        assert all(link["selected"] and not link["reason"] for link in results["links"])
        owner = User.query.filter_by(username="admin").one()
        for device in results["devices"]:
            device["type_id"] = DeviceType.query.first().id
        job = NetworkDiscoveryJob(id="huawei-interrupted", owner_id=owner.id,
            settings=settings, results=results, status="completed")
        db.session.add(job)
        imported = import_results(job, dict(revision=results["revision"],
            map_name="Huawei partial inventory", layout=False, icmp_monitoring=True), owner.id)
        assert len(imported["devices"]) == 8 and len(imported["links"]) == 7
        assert imported["icmp_enabled"] == 8
        source = Device.query.filter_by(map_id=imported["map_id"], primary_ip=row["ip"]).one()
        manual = snmp_discovery.match_topology(source, row["neighbors"])
        assert len(manual) == 7
        assert all(link["status"] == "confirmed" and link["reason"] != "local-interface-not-found"
                   for link in manual), [
            (link["status"], link["reason"]) for link in manual]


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
        assert imported["icmp_without_address"] == [device.id]
        assert imported["icmp_enabled"] == 0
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
    from blueprints.api.network_discovery import review_view
    from services.map_service import get_map_elements
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        save_profile({"options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]}, "secrets": {"community": "fixture"}})
        rows = [observed("192.0.2.1"), observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")]
        for i,row in enumerate(rows):
            row["profile"] = "global"
            row["interfaces"] = [dict(if_index=p,name="Gi0/"+str(p),speed_bps=p*10**9) for p in [1,2]]
            row["neighbors"] = [dict(local_port="Gi0/"+str(p),remote_port="Gi0/"+str(p),management_ips=[rows[1-i]["ip"]],protocols=["LLDP","CDP"]) for p in [1,2]]
        settings = validate_settings({"scope": ["192.0.2.1-192.0.2.2"]})
        result = build_results(rows,settings,None)
        for row in result["devices"]: row["type_id"] = DeviceType.query.first().id
        compact = review_view(result)
        assert sorted(link["layout_speed_bps"] for link in compact["links"]) == [10**9, 2*10**9]
        assert all("interfaces" not in row for row in compact["devices"])
        owner = User.query.filter_by(username="admin").one()
        job = NetworkDiscoveryJob(id="links-job",owner_id=owner.id,settings=settings,results=result,status="completed")
        db.session.add(job);db.session.commit()
        route = dict(mode="segments",origin="layout",points=[dict(weight=.5,distance=30)])
        payload = dict(map_name="Parallel",map_id=None,revision=result["revision"],snmp_monitoring=True,monitor_links=True,
            positions={row["id"]:dict(x=i*300,y=0) for i,row in enumerate(result["devices"])}, routes={result["links"][0]["id"]:route})
        imported = import_results(job,payload,owner.id);db.session.commit()
        assert len(imported["links"]) == 2 and imported["monitoring_endpoints"] == 4
        with app.test_request_context("/"):
            elements = get_map_elements(imported["map_id"])
            assert sorted(edge["data"]["layout_speed_bps"] for edge in elements["edges"]) == [10**9, 2*10**9]
            assert sorted(node["data"]["hostname"] for node in elements["nodes"]) == sorted(row["hostname"] for row in compact["devices"])
            assert len(elements["edges"]) == len(compact["links"])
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


@pytest.mark.parametrize(("port", "expected"), [
    ("FastEthernet0/1", 100_000_000),
    ("GE1/0/1", 1_000_000_000),
    ("XGi0/0/1", 10_000_000_000),
    ("TenGigabitEthernet1/1", 10_000_000_000),
    ("Ten-GigabitEthernet1/1", 10_000_000_000),
    ("xe-0/0/1", 10_000_000_000),
    ("TwentyFiveGigabitEthernet1/1", 25_000_000_000),
    ("40GE1/0/1", 40_000_000_000),
    ("HundredGigE1/1", 100_000_000_000),
    ("400GE1/0/1", 400_000_000_000),
    ("Ethernet1", None),
    ("Eth-Trunk1", None),
    ("TenGigabitEthernet1/1.100", None),
])
def test_discovery_link_capacity_uses_explicit_port_names(port, expected):
    from services.network_identity import discovered_link_capacity

    link = dict(source="a", target="b", source_interface=port, target_interface=port)
    assert discovered_link_capacity(link, {}) == (
        expected, "interface-name" if expected else None
    )


def test_discovery_import_applies_speed_presets_and_keeps_unknown_capacity_untyped(app):
    from blueprints.api.network_discovery import review_view
    from models import NetworkLinkEvidence
    from services.link_types import LINK_TYPE_PRESETS
    from services.map_service import get_map_elements, invalidate_map_elements_cache

    ports = [
        ("Ethernet1", {"speed_bps": 25_000_000_000}, {"speed_bps": 10_000_000_000}, "10G", 10_000_000_000, "snmp"),
        ("XGigabitEthernet0/0/2", {"speed_bps": 4294967295}, {}, "10G", 10_000_000_000, "interface-name"),
        ("Ethernet3", {"speed": 100_000_000}, {}, "100m", 100_000_000, "snmp"),
        ("25GE0/0/4", {"high_speed": 1000}, {}, "1G", 1_000_000_000, "snmp"),
        ("40GE0/0/5", {}, {}, "40G", 40_000_000_000, "interface-name"),
        ("Ethernet6", {}, {}, None, None, None),
        ("Ethernet7", {"speed_bps": 2_000_000_000}, {}, None, 2_000_000_000, "snmp"),
        ("Ethernet8", {"speed_bps": 4294967295}, {}, None, None, None),
    ]
    with app.app_context():
        samples = [observed("192.0.2.1"), observed("192.0.2.2", "other", "other", "aa:bb:cc:dd:ee:ff")]
        for side, sample in enumerate(samples):
            sample["interfaces"] = [
                dict(if_index=index, name=port[0], **port[side + 1])
                for index, port in enumerate(ports, 1)
            ]
            sample["neighbors"] = [
                dict(local_port=port[0], remote_port=port[0], management_ips=[samples[1 - side]["ip"]], protocols=["LLDP"])
                for port in ports
            ]
        settings = validate_settings({"scope": ["192.0.2.1-192.0.2.2"]})
        result = build_results(samples, settings, None)
        for row in result["devices"]:
            row["type_id"] = DeviceType.query.first().id
        preview = {row["source_interface"]: row for row in review_view(result)["links"]}
        owner = User.query.filter_by(username="admin").one()
        job = NetworkDiscoveryJob(id="link-capacity", owner_id=owner.id, settings=settings,
                                  results=result, status="completed")
        db.session.add(job)
        imported = import_results(job, dict(revision=result["revision"], map_name="Capacity",
            positions={row["id"]: dict(x=index * 300, y=0) for index, row in enumerate(result["devices"])},
            snmp_access=False), owner.id)
        db.session.commit()
        links = {link.source_interface: link for link in Link.query.filter_by(map_id=imported["map_id"])}
        invalidate_map_elements_cache(imported["map_id"])
        with app.test_request_context("/"):
            map_edges = {edge["data"]["source_interface"]: edge["data"]
                         for edge in get_map_elements(imported["map_id"])["edges"]}
        assert len(links) == len(ports)
        for name, _, _, link_type, capacity, source in ports:
            link = links[name]
            assert preview[name].get("link_type") == link.link_type == link_type
            assert preview[name]["speed_bps"] == capacity
            assert preview[name]["layout_speed_bps"] == map_edges[name]["layout_speed_bps"] == (capacity or 0)
            evidence = db.session.get(NetworkLinkEvidence, link.id).evidence
            assert (evidence["speed_bps"], evidence["speed_source"]) == (capacity, source)
            if link_type:
                preset = LINK_TYPE_PRESETS[link_type]
                assert (link.line_color, link.line_width, link.line_style) == (
                    preset["line_color"], preset["line_width"], preset["line_style"]
                )
            else:
                assert (link.line_color, link.line_width, link.line_style) == ("#6c757d", 2, "solid")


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


def test_repeat_discovery_uses_original_scope_and_preserves_history(app, client):
    login(client, "admin", "Admin123!")
    path = "/api/network-discovery/jobs"
    response = client.post(path, json={"scope": ["192.0.2.0/29"],
        "exclusions": ["192.0.2.4"], "preferred_scope": ["192.0.2.0/24"],
        "options": {"snmp": False, "workers": 3}})
    assert response.status_code == 202
    original = response.get_json()
    assert client.post(path, json={"repeat_job_id": original["id"]}).status_code == 409
    assert client.delete(path + "/" + original["id"]).status_code == 200
    response = client.post(path, json={"repeat_job_id": original["id"]})
    assert response.status_code == 202
    repeated = response.get_json()
    assert repeated["id"] != original["id"]
    assert repeated["settings"] == original["settings"]
    assert repeated["progress"]["checked"] == 0
    assert repeated["status"] == "queued"
    assert client.get(path + "/" + original["id"]).get_json()["status"] == "cancelled"


def test_delete_history_preserves_active_runs_other_owners_and_imported_objects(app, client):
    from models import NetworkLinkEvidence
    login(client, "admin", "Admin123!")
    path = "/api/network-discovery/jobs"
    with app.app_context():
        admin = User.query.filter_by(username="admin").one()
        other = User.query.filter_by(username="testuser").one()
        target = Map.query.first()
        rows = [
            NetworkDiscoveryJob(id="finished-job", owner_id=admin.id, status="completed"),
            NetworkDiscoveryJob(id="active-job", owner_id=admin.id, status="running"),
            NetworkDiscoveryJob(id="imported-job", owner_id=admin.id, status="imported", map_id=target.id),
            NetworkDiscoveryJob(id="other-job", owner_id=other.id, status="completed"),
        ]
        db.session.add_all(rows)
        device = Device.query.filter_by(map_id=target.id).first()
        peer = Device(map_id=target.id, type_id=device.type_id, name="Discovered peer")
        db.session.add(peer)
        db.session.flush()
        link = Link(map_id=target.id, source_device_id=device.id, target_device_id=peer.id)
        db.session.add(link)
        db.session.flush()
        db.session.add(NetworkLinkEvidence(link_id=link.id, job_id="imported-job", confidence="bidirectional"))
        db.session.commit()
        target_id, peer_id, link_id = target.id, peer.id, link.id
    assert client.delete(path, json=[]).status_code == 400
    assert client.delete(path, json={"job_id": "active-job"}).status_code == 409
    assert client.delete(path, json={"job_id": "other-job"}).status_code == 404
    assert client.delete(path, json={"job_id": "finished-job"}).get_json()["deleted"] == 1
    assert client.delete(path, json={}).get_json()["deleted"] == 1
    with app.app_context():
        assert {row.id for row in NetworkDiscoveryJob.query.all()} == {"active-job", "other-job"}
        assert db.session.get(Map, target_id) is not None
        assert db.session.get(Device, peer_id) is not None
        assert db.session.get(Link, link_id) is not None
        assert db.session.get(NetworkLinkEvidence, link_id).job_id is None
