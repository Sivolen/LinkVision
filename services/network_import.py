"""Review and transactional map import of normalized discovery snapshots."""
import copy
import math
import time
from datetime import datetime
from uuid import uuid4
from sqlalchemy.orm import selectinload

from models import Device, DeviceIP, DeviceType, Link, Map, UserMapSettings, NetworkDeviceIdentity, NetworkLinkEvidence, SnmpConfiguration, SnmpDeviceSchedule, SnmpInterface, SnmpInterfaceMonitor, SnmpLinkInterface, db
from services.network_identity import aggregate_name, discovered_link_capacity, interface_matches, is_aggregate, logical_interface, port_key
from services.link_types import link_preset_for_speed
from services.network_discovery import build_results, inventory_revision, reconcile, reconcile_links
from services import snmp_configuration, snmp_interfaces


def validate_ports(link, devices):
    if link["confidence"] == "logical-aggregate":
        raise ValueError("A logical aggregate is not a physical connection")
    for side in ("source", "target"):
        device = devices[link[side]]
        port = link[side + "_interface"]
        matches = interface_matches(device["interfaces"], port)
        if not port or len(port) > 32 or device["snmp"] and len(matches) != 1:
            raise ValueError("Choose a known interface for each SNMP endpoint")
        if aggregate_name(port) or any(is_aggregate(p) for p in matches):
            raise ValueError("A logical aggregate is not a physical connection")
        if len(matches) == 1:
            if len(matches[0]["name"]) > 32:
                raise ValueError("Interface labels must be 1 to 32 characters")
            link[side + "_interface"] = matches[0]["name"]


def keep_confirmed_ports(previous, result):
    confirmed = {link["id"]: link for link in previous if link["confidence"] == "manual"}
    devices = {row["id"]: row for row in result["devices"]}
    for link in result["links"]:
        old = confirmed.get(link["id"])
        if not old or (old["source"], old["target"]) != (link["source"], link["target"]):
            continue
        edited = {**link, "source_interface": old["source_interface"], "target_interface": old["target_interface"]}
        try:
            validate_ports(edited, devices)
        except ValueError:
            continue
        link.update(edited, confidence="manual", selected=old["selected"], reason=None,
            kind="logical" if logical_interface(edited["source_interface"]) or logical_interface(edited["target_interface"]) else "physical")


def carry_selection(previous, result):
    """Keep operator choices when the same scan is reconciled on another map."""
    devices = {row["id"]: row for row in previous["devices"]}
    links = {row["id"]: row for row in previous["links"]}
    for row in result["devices"]:
        old = devices.get(row["id"])
        if not old or old["match"] == "conflict" or row["match"] == "conflict":
            continue
        excluded = {ip["address"] for ip in old["ips"] if ip.get("selected") is False}
        for ip in row["ips"]:
            if ip["address"] in excluded and (ip["address"] != row["primary_ip"] or not row["existing_id"]):
                ip["selected"] = False
        eligible = {ip["address"] for ip in row["ips"] if ip.get("selected", True)
                    and not ip.get("virtual") and not ip.get("ambiguous")}
        if not row["existing_id"] and not old.get("existing_id"):
            for key in ("name", "type_id"):
                row[key] = old[key]
            if old["primary_ip"] in eligible:
                row["primary_ip"] = old["primary_ip"]
        row["selected"] = old["selected"] and valid_primary_ip(row)
        if not row["existing_id"]:
            for field in ("monitoring_ip", "snmp_ip"):
                if old.get(field) in eligible:
                    row[field] = old[field]
                elif row.get(field) not in eligible:
                    row[field] = None
    for row in result["links"]:
        old = links.get(row["id"])
        if old is not None and (old.get("selected") or old["confidence"] in {"unidirectional", "bidirectional", "manual"}):
            row["selected"] = bool(old.get("selected") and row["confidence"] in {"unidirectional", "bidirectional", "manual"})


def valid_primary_ip(row):
    if row.get("lldp_only") and not row["primary_ip"]:
        return True
    return row["primary_ip"] in {ip["address"] for ip in row["ips"]
        if ip.get("selected", True) and not ip.get("virtual") and not ip.get("ambiguous")}


def link_exclusion_reason(link, selected_devices, include_logical=False):
    """The same eligibility check for the import and its diagnostics."""
    if link["confidence"] not in {"unidirectional", "bidirectional", "manual"}:
        return link.get("reason") or "insufficient-identity"
    if link.get("kind") == "logical" or logical_interface(link["source_interface"]) or logical_interface(link["target_interface"]):
        if not include_logical:
            return "logical-interface-opt-in"
    if link["source"] not in selected_devices or link["target"] not in selected_devices:
        return "outside-import"
    if link.get("existing_id"):
        return "already-exists"
    if not link.get("selected"):
        return "excluded"
    return None


def save_snmp_access(device, row, data, global_profile, existing=None, *, preserve_polling=False):
    if data.get("snmp_access") is False:
        profile = existing or SnmpConfiguration(scope=f"device:{device.id}", device_id=device.id)
        profile.mode = "disabled"
        profile.options = {**(profile.options or {}), "periodic_polling": False}
        db.session.add(profile)
        return True
    observed = row["snmp"]
    if preserve_polling:
        prior = existing.options if existing else {}
        periodic = prior.get("periodic_polling")
        if existing and (existing.mode == "disabled" or periodic is None and prior.get("enabled") is False):
            periodic = False
    else:
        periodic = data.get("snmp_monitoring", observed)
    if not observed and (not periodic or data.get("snmp_verified_only") is True
                         or not row["primary_ip"] or row.get("lldp_only")):
        return False
    addresses = {ip["address"] for ip in row["ips"] if not ip.get("virtual") and not ip.get("ambiguous")}
    available_profiles = row.get("working_profiles", {})
    target = row.get("snmp_ip") or next((ip for ip in available_profiles if ip in addresses), None)
    if not target and not available_profiles:
        target = (row.get("monitoring_ip") if observed else None) or row["primary_ip"]
    if target not in addresses:
        return False
    scope = data.get("snmp_profile") or row.get("working_profiles", {}).get(target) or row.get("profile") or "global"
    if data.get("snmp_profile") and scope != "global" and not scope.startswith("discovery:"):
        raise ValueError("Choose a saved SNMP profile")
    if scope.startswith("temporary:"):
        return False
    source = global_profile if scope == "global" else db.session.get(SnmpConfiguration, scope)
    if source is None or source.mode == "disabled":
        return False
    revision = row.get("working_revisions", {}).get(target)
    if not data.get("snmp_profile") and revision and revision != snmp_configuration.credential_revision(source, global_profile):
        return False
    mode, encrypted = "inherit", None
    options = dict(management_ip=target)
    if periodic is not None:
        options["periodic_polling"] = bool(periodic)
    if not observed:
        options["enabled"] = True
    if scope.startswith("discovery:"):
        mode = "individual"
        options["credential_profile"] = scope
    elif scope != "global" and source.mode == "individual":
        mode = "individual"
        options = {**{key: value for key, value in source.options.items()
                      if key not in snmp_configuration.GLOBAL_POLICY_KEYS and key != "periodic_polling"}, **options}
        encrypted = source.encrypted_secrets
    if existing is not None:
        options.update({key: value for key, value in existing.options.items()
                        if key in snmp_configuration.DEVICE_POLLING_OPTIONS})
    profile = SnmpConfiguration(scope=f"device:{device.id}", device_id=device.id,
        mode=mode, options=options, encrypted_secrets=encrypted)
    try:
        snmp_configuration.resolve(device, global_row=global_profile, individual_row=profile)
    except ValueError:
        return False
    if existing is None:
        db.session.add(profile)
    else:
        existing.mode, existing.options, existing.encrypted_secrets = mode, options, encrypted
    if periodic and not db.session.get(SnmpDeviceSchedule, device.id):
        db.session.add(SnmpDeviceSchedule(device_id=device.id, next_inventory=time.time() + device.id % 10))
    return True


def review(job, data):
    if not isinstance(data, dict):
        raise ValueError("Invalid review")
    if data.get("revision") != job.results.get("revision"):
        raise ValueError("Results changed; reload the preview")
    result = copy.deepcopy(job.results)
    by_id = {d["id"]: d for d in result["devices"]}
    reconcile(result["devices"], job.map_id)
    type_ids = {row.id for row in DeviceType.query.with_entities(DeviceType.id)}
    patches = data.get("devices", [])
    if not isinstance(patches, list) or len(patches) > 1000:
        raise ValueError("Invalid device selection")
    allowed = {"id", "name", "primary_ip", "monitoring_ip", "snmp_ip", "type_id", "selected", "ips"}
    for patch in patches:
        if not isinstance(patch, dict) or set(patch) - allowed or patch.get("id") not in by_id:
            raise ValueError("Invalid device edit")
        row = by_id[patch["id"]]
        for field in ("name", "primary_ip", "monitoring_ip", "snmp_ip", "type_id", "selected"):
            if field in patch:
                row[field] = patch[field]
        if not isinstance(row["name"], str) or not 1 <= len(row["name"].strip()) <= 255:
            raise ValueError("Device name must be 1 to 255 characters")
        row["name"] = row["name"].strip()
        if type(row["selected"]) is not bool:
            raise ValueError("Invalid device selection")
        if "ips" in patch:
            available = {ip["address"]: ip for ip in row["ips"]}
            if not isinstance(patch["ips"], list) or not set(patch["ips"]) <= available.keys():
                raise ValueError("Invalid additional address selection")
            included = set(patch["ips"])
            row["ips"] = [{**ip, "selected": ip["address"] in included} for ip in row["ips"]]
        if row["selected"] and not valid_primary_ip(row):
            raise ValueError("Choose a nonvirtual address of this device")
        selected_ips = {ip["address"] for ip in row["ips"] if ip.get("selected", True)
                        and not ip.get("virtual") and not ip.get("ambiguous")}
        for field in ("monitoring_ip", "snmp_ip"):
            if field in patch and row[field] and row[field] not in selected_ips:
                raise ValueError("Choose a selected address for polling")
        if row["type_id"] is not None and (type(row["type_id"]) is not int or row["type_id"] not in type_ids):
            raise ValueError("Choose an existing device type")
    if "partitions" in data:
        # Explicit admin decision. Every observed address must occur once.
        partitions = data["partitions"]
        observations = result.get("observations", [])
        samples = {r["ip"]: r for r in observations}
        if not isinstance(partitions, list) or not partitions or len(partitions) > 1000:
            raise ValueError("Invalid identity partition")
        flat = [ip for group in partitions if isinstance(group, list) for ip in group]
        if len(flat) != len(samples) or set(flat) != set(samples) or len(set(flat)) != len(flat):
            raise ValueError("Each observation must occur exactly once")
        for group in partitions:
            if not group or len({samples[ip].get("context", "") for ip in group}) != 1:
                raise ValueError("Partitions must contain observations from one context")
        rebuilt = build_results(observations, job.settings, job.map_id, partitions=partitions)
        keep_confirmed_ports(result["links"], rebuilt)
        carry_selection(result, rebuilt)
        result = rebuilt
    links = {link["id"]: link for link in result["links"]}
    devices = {row["id"]: row for row in result["devices"]}
    link_patches = data.get("links", [])
    if not isinstance(link_patches, list) or len(link_patches) > 10000:
        raise ValueError("Invalid link selection")
    for patch in link_patches:
        if not isinstance(patch, dict) or set(patch) - {"id", "selected", "source_interface", "target_interface", "confirm"} or patch.get("id") not in links:
            raise ValueError("Invalid link edit")
        row = links[patch["id"]]
        if "selected" in patch and type(patch["selected"]) is not bool:
            raise ValueError("Invalid link selection")
        if "confirm" in patch and type(patch["confirm"]) is not bool:
            raise ValueError("Invalid confirmation")
        for field in ("source_interface", "target_interface"):
            if field in patch and (not isinstance(patch[field], str) or not 1 <= len(patch[field]) <= 32):
                raise ValueError("Interface labels must be 1 to 32 characters")
        row.update(patch)
        if patch.get("confirm") is True:
            validate_ports(row, devices)
            row["confidence"], row["selected"] = "manual", patch.get("selected", True)
            row["reason"] = None
            row["kind"] = "logical" if logical_interface(row["source_interface"]) or logical_interface(row["target_interface"]) else "physical"
        elif "source_interface" in patch or "target_interface" in patch:
            row["confidence"], row["selected"] = "incomplete", False
            row["reason"] = "manual-confirmation-required"
    result["revision"] = str(uuid4())
    reconcile_links(result["links"], result["devices"], job.map_id)
    result["inventory_revision"] = inventory_revision(job.map_id)
    job.results = result
    job.updated_at = datetime.now()
    return result


def import_results(job, data, owner_id):
    """Caller owns the job lock and commits this entire transaction once."""
    started = time.perf_counter()
    if not isinstance(data, dict):
        raise ValueError("Invalid import")
    for field in ("snmp_access", "layout"):
        if field in data and type(data[field]) is not bool:
            raise ValueError("Invalid import settings")
    if data.get("snmp_profile") is not None and (not isinstance(data["snmp_profile"], str)
                                               or len(data["snmp_profile"]) > 64):
        raise ValueError("Choose a saved SNMP profile")
    if job.imported:
        return job.imported
    if data.get("revision") != job.results.get("revision"):
        raise ValueError("Preview changed; reload before import")
    map_id = data.get("map_id", job.map_id)
    if map_id is not None:
        if type(map_id) is not int:
            raise ValueError("Invalid target map")
        map_obj = db.session.get(Map, map_id)
        if not map_obj or map_obj.is_locked:
            raise ValueError("Target map unavailable")
        if not Map.query.filter_by(id=map_id, is_locked=False).update({Map.id: Map.id}, synchronize_session=False):
            raise ValueError("Target map unavailable")
        db.session.expire_all()
        if map_id != job.map_id or job.results.get("inventory_revision") != inventory_revision(map_id):
            raise ValueError("Map changed; calculate a fresh preview before importing")
    else:
        if job.map_id is not None:
            raise ValueError("Reconcile the results for the new map before importing")
        name = data.get("map_name", "")
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 128:
            raise ValueError("Provide a new map name")
        map_obj = Map(name=name.strip(), owner_id=owner_id)
        db.session.add(map_obj)
        db.session.flush()
        map_id = map_obj.id
        viewport = data.get("viewport")
        if viewport is not None:
            if not isinstance(viewport, dict) or set(viewport) != {"pan_x", "pan_y", "zoom"} or any(
                type(value) not in (int, float) or not math.isfinite(value) or abs(value) > 1e8 for value in viewport.values()
            ) or not .1 <= viewport["zoom"] <= 5:
                raise ValueError("Invalid initial viewport")
            db.session.add(UserMapSettings(user_id=owner_id, map_id=map_id, **viewport))
    rows = copy.deepcopy(job.results.get("devices", []))
    discovered_devices = {row["id"]: row for row in rows}
    requested = {row["id"] for row in rows if row.get("selected")}
    reconcile(rows, map_id)
    if any(row["match"] == "conflict" and row["id"] in requested for row in rows):
        raise ValueError("Resolve inventory identity conflicts before import")
    selected = [r for r in rows if r["selected"]]
    if not selected:
        raise ValueError("Choose at least one device")
    positions = data.get("positions", {})
    if not isinstance(positions, dict):
        raise ValueError("Invalid preview coordinates")
    routes = data.get("routes", {})
    if not isinstance(routes, dict) or set(routes) - {link["id"] for link in job.results.get("links", [])}:
        raise ValueError("Invalid preview routes")
    mapping, created, updated = {}, [], []
    snmp_unavailable = []
    global_profile = snmp_configuration.profile()
    for row in selected:
        row["ips"] = [ip for ip in row["ips"] if ip.get("selected", True)]
        if row.get("existing_id"):
            device = db.session.get(Device, row["existing_id"])
            # Existing map properties remain authoritative. Adding discovered
            # addresses is an explicit import action controlled by this toggle.
            if data.get("add_addresses") is True:
                available = {ip.ip_address for ip in device.ips}
                for ip in row["ips"]:
                    if not ip.get("virtual") and not ip.get("ambiguous") and ip["address"] not in available:
                        device.ips.append(DeviceIP(ip_address=ip["address"]))
                        available.add(ip["address"])
            if data.get("add_interfaces") is True and row["snmp"]:
                current = SnmpInterface.query.filter_by(device_id=device.id).all()
                names, indices = {p.name for p in current}, {p.if_index for p in current}
                additions = [p for p in row["interfaces"] if p.get("name") not in names and p["if_index"] not in indices]
                preserved = [{**(p.details or {}), "if_index": p.if_index, "name": p.name,
                              "mac": p.mac, "description": p.description} for p in current if p.active]
                if additions:
                    snmp_interfaces.reconcile_inventory(device.id, preserved + additions, commit=False)
            refresh_access = data.get("update_snmp_access") is True and row["snmp"]
            if refresh_access and not save_snmp_access(device, row, data, global_profile,
                                                       existing=snmp_configuration.profile(device.id),
                                                       preserve_polling=data.get("update_monitoring") is not True):
                snmp_unavailable.append(device.id)
            if data.get("update_monitoring") is True:
                available = {ip.ip_address for ip in device.ips}
                if row.get("monitoring_ip") and row["monitoring_ip"] not in available:
                    raise ValueError("Add the selected polling address before enabling monitoring")
                if "icmp_monitoring" in data and available:
                    device.monitoring_enabled = data["icmp_monitoring"] is True
                device.monitoring_ip = row.get("monitoring_ip") or None
                profile = snmp_configuration.profile(device.id)
                if profile and "snmp_monitoring" in data:
                    profile.options = {**profile.options, "periodic_polling": data["snmp_monitoring"] is True}
                elif not profile and row["snmp"] and not refresh_access and not save_snmp_access(device, row, data, global_profile):
                    snmp_unavailable.append(device.id)
            if (row["snmp"] or row.get("lldp_only")) and (data.get("add_addresses") is True or data.get("add_interfaces") is True):
                evidence = db.session.get(NetworkDeviceIdentity, device.id)
                if evidence is None:
                    db.session.add(NetworkDeviceIdentity(device_id=device.id, context=row["context"],
                        evidence=row["identity"], addresses=row["ips"]))
            updated.append(device.id)
        else:
            if row["type_id"] is None or not db.session.get(DeviceType, row["type_id"]):
                raise ValueError("Choose a type for every new device")
            if not valid_primary_ip(row):
                raise ValueError("Choose a nonvirtual address of this device")
            point = dict(x=0, y=0) if data.get("layout") is False else positions.get(row["id"])
            if not isinstance(point, dict) or any(type(point.get(k)) not in (int, float)
                or not math.isfinite(point[k]) or abs(point[k]) > 1e7 for k in ("x", "y")):
                raise ValueError("Calculate a preview before importing new devices")
            device = Device(map_id=map_id, type_id=row["type_id"], name=row["name"],
                primary_ip=row["primary_ip"] or None,
                monitoring_ip=row.get("monitoring_ip") or None,
                pos_x=point["x"], pos_y=point["y"], unplaced=data.get("layout") is False,
                monitoring_enabled=data.get("icmp_monitoring", True) is True and bool(row["primary_ip"]))
            db.session.add(device)
            db.session.flush()
            own_ips = [ip for ip in row["ips"] if not ip.get("virtual") and not ip.get("ambiguous")]
            own_ips.sort(key=lambda ip: ip["address"] != row.get("monitoring_ip", row["primary_ip"]))
            for ip in own_ips:
                device.ips.append(DeviceIP(ip_address=ip["address"]))
            evidence = NetworkDeviceIdentity(device_id=device.id, context=row["context"],
                evidence={**row["identity"], "monitoring_uses_primary": True,
                          "snmp_observed": bool(row["snmp"]),
                          "discovery_snmp_ip": row.get("discovery_snmp_ip"),
                          "sys_name": row.get("system", {}).get("sysName")},
                addresses=row["ips"])
            db.session.add(evidence)
            if row["snmp"]:
                snmp_interfaces.reconcile_inventory(device.id, row["interfaces"], commit=False)
            if not save_snmp_access(device, row, data, global_profile) and row["snmp"]:
                snmp_unavailable.append(device.id)
                db.session.add(SnmpConfiguration(scope=f"device:{device.id}", device_id=device.id,
                    mode="disabled", options={}))
            created.append(device.id)
        mapping[row["id"]] = device.id
    db.session.flush()
    keys = {}
    def key(a, b, source_port, target_port):
        return tuple(sorted([(a, port_key(source_port)), (b, port_key(target_port))]))
    for link in Link.query.filter_by(map_id=map_id):
        keys[key(link.source_device_id, link.target_device_id, link.source_interface, link.target_interface)] = link.id
    new_links, monitoring_endpoints = [], 0
    link_outcomes = {}
    ports = {}
    if job.results.get("links"):
        for interface in SnmpInterface.query.options(selectinload(SnmpInterface.device)).filter(
            SnmpInterface.device_id.in_(set(mapping.values())), SnmpInterface.active.is_(True)
        ):
            ports.setdefault((interface.device_id, port_key(interface.name)), []).append(interface)
    for row in job.results.get("links", []):
        reason = link_exclusion_reason(row, mapping, data.get("include_logical") is True)
        if reason:
            link_outcomes[row["id"]] = dict(status="skipped", reason=reason,
                **({"link_id": row["existing_id"]} if reason == "already-exists" else {}))
            continue
        a, b = mapping[row["source"]], mapping[row["target"]]
        source_port, target_port = row["source_interface"], row["target_interface"]
        if a == b or not source_port or not target_port or max(len(source_port), len(target_port)) > 32:
            raise ValueError("Invalid physical endpoint")
        physical = key(a, b, source_port, target_port)
        if physical in keys:
            link_outcomes[row["id"]] = dict(status="skipped", reason="already-exists", link_id=keys[physical])
            continue
        from services.link_service import create_link
        route = routes.get(row["id"])
        if route is not None and (not isinstance(route, dict) or route.get("origin") != "layout" or route.get("mode") != "segments"):
            raise ValueError("Invalid automatic route")
        speed_bps, speed_source = discovered_link_capacity(row, discovered_devices)
        link = create_link(map_id, a, b, source_port, target_port, manual_route=route, commit=False,
            **link_preset_for_speed(speed_bps))
        db.session.add(NetworkLinkEvidence(link_id=link.id, job_id=job.id, confidence=row["confidence"],
            evidence=dict(protocols=row["protocols"], observations=row["evidence"],
                          speed_bps=speed_bps, speed_source=speed_source)))
        for side, device_id, port in (("source", a, source_port), ("target", b, target_port)):
            matches = ports.get((device_id, port_key(port)), [])
            if len(matches) != 1:
                continue
            interface = matches[0]
            enabled = data.get("monitor_links") is True
            if enabled:
                try:
                    snmp_configuration.resolve_monitoring(interface.device, global_row=global_profile)
                except ValueError:
                    enabled = False
            if enabled:
                if db.session.get(SnmpInterfaceMonitor, interface.id) is None:
                    db.session.add(SnmpInterfaceMonitor(interface_id=interface.id, standalone=False,
                        next_poll=time.time() + device_id % 10))
                monitoring_endpoints += 1
            db.session.add(SnmpLinkInterface(link_id=link.id, side=side, interface_id=interface.id, enabled=enabled))
        keys[physical] = link.id
        new_links.append(link.id)
        link_outcomes[row["id"]] = dict(status="imported", reason=None, link_id=link.id)
    result = dict(map_id=map_id, devices=created, existing_devices=updated, links=new_links,
                  identities=mapping, link_outcomes=link_outcomes, monitoring_endpoints=monitoring_endpoints, snmp_unavailable=snmp_unavailable,
                  icmp_enabled=Device.query.filter(Device.id.in_(created), Device.monitoring_enabled.is_(True)).count(),
                  icmp_without_address=[mapping[row["id"]] for row in selected
                                        if row["id"] in mapping and mapping[row["id"]] in created and not row["primary_ip"]],
                  elapsed_ms=round((time.perf_counter() - started) * 1000))
    job.imported, job.status, job.updated_at = result, "imported", datetime.now()
    return result
