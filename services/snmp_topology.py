"""Bounded, reviewed topology batches over the existing device/link services."""

import hashlib
import ipaddress
import json
from uuid import UUID
from flask_login import current_user
from models import (
    Device,
    DeviceIP,
    Map,
    MapLayer,
    SnmpDiscovery,
    Link,
    SnmpInterface,
    SnmpLinkInterface,
    db,
)
from services import device_service, snmp_discovery, link_service, snmp_reconciliation
from services.permissions import can_edit_map
from services.validators import validate_name, validate_ip_list

MAX_RESULTS = 100


class StaleReview(ValueError):
    pass


def digest(value):
    return hashlib.sha256(
        json.dumps(
            value, sort_keys=True, separators=(",", ":"), ensure_ascii=True
        ).encode()
    ).hexdigest()


def lock_source(device_id, expected_map):
    if not Map.query.filter_by(id=expected_map, is_locked=False).update(
        {Map.id: Map.id}, synchronize_session=False
    ):
        raise StaleReview("Map is locked or no longer exists")
    db.session.expire_all()
    source = db.session.get(Device, device_id)
    if not source or source.map_id != expected_map or not can_edit_map(expected_map):
        raise StaleReview("Source or map access has changed")
    return source


def identity(row):
    if row.get("chassis_type") == 4:
        mac = (
            row.get("chassis_id", "")
            .lower()
            .replace(":", "")
            .replace("-", "")
            .removeprefix("0x")
        )
        if (
            len(mac) == 12
            and mac != "0" * 12
            and all(c in "0123456789abcdef" for c in mac)
        ):
            return "mac:" + mac
    addresses = sorted(
        str(ipaddress.ip_address(ip)) for ip in row.get("management_ips", [])
    )
    return (
        "ip:" + addresses[0]
        if addresses
        else "observation:" + snmp_discovery.result_key(row)
    )


def device_options(data, map_id, cache):
    allowed = {
        "name",
        "ips",
        "type_id",
        "group_id",
        "quality_profile_id",
        "font_size",
        "monitoring_enabled",
    }
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError("Invalid discovered device settings")
    valid, error = validate_name(data.get("name"))
    if not valid:
        raise ValueError(error)
    for key in ("type_id", "group_id", "quality_profile_id", "font_size"):
        value = data.get(key)
        if (
            value is not None and (type(value) is not int or not 1 <= value < 2**63)
        ) or (key == "type_id" and not value):
            raise ValueError("Invalid device identifiers or font size")
    if data.get("font_size") is not None and not 8 <= data["font_size"] <= 48:
        raise ValueError("Font size must be between 8 and 48")
    ips = data.get("ips", [])
    if (
        not isinstance(ips, list)
        or len(ips) > 32
        or any(not isinstance(ip, str) for ip in ips)
    ):
        raise ValueError("Invalid device IP list")
    ips, error = validate_ip_list(ips)
    if error:
        raise ValueError(error)
    ips = sorted({str(ipaddress.ip_address(ip)) for ip in ips})
    monitoring = data.get("monitoring_enabled", False)
    if type(monitoring) is not bool:
        raise ValueError("Invalid monitoring flag")
    for key, validate in [
        ("type_id", device_service.validate_device_type),
        (
            "group_id",
            lambda value: device_service.validate_group_for_map(value, map_id),
        ),
        ("quality_profile_id", device_service.validate_quality_profile),
    ]:
        value = data.get(key)
        if (key, value) not in cache:
            validate(value)
            cache.add((key, value))
    return dict(
        name=data["name"].strip(),
        ips=ips,
        type_id=data["type_id"],
        group_id=data.get("group_id"),
        quality_profile_id=data.get("quality_profile_id"),
        font_size=data.get("font_size"),
        monitoring_enabled=monitoring,
    )


def prepare(source, data):
    if not isinstance(data, dict) or set(data) - {
        "token",
        "request_id",
        "selections",
        "review",
    }:
        raise ValueError("Invalid topology batch")
    try:
        request_id = str(UUID(data.get("request_id", "")))
    except (ValueError, TypeError, AttributeError):
        raise ValueError("A valid request ID is required") from None
    selections = data.get("selections")
    if not isinstance(selections, list) or not 1 <= len(selections) <= MAX_RESULTS:
        raise ValueError(f"Select 1 to {MAX_RESULTS} discovery results")
    job = (
        SnmpDiscovery.query.filter_by(device_id=source.id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not job or job.token != data.get("token") or job.status != "complete":
        raise StaleReview("Discovery has changed; refresh results")
    request_hash = digest(
        dict(
            user=current_user.id,
            source=source.id,
            token=data["token"],
            selections=selections,
        )
    )
    receipt = (job.results or {}).get("topology_batches", {}).get(request_id)
    if receipt:
        if (
            receipt["request_hash"] != request_hash
            or receipt["owner_id"] != current_user.id
        ):
            raise StaleReview("Request ID belongs to another operation")
        devices = Device.query.filter(
            Device.map_id == source.map_id, Device.id.in_(receipt["devices"])
        ).all()
        links = Link.query.filter(
            Link.map_id == source.map_id, Link.id.in_(receipt["links"])
        ).all()
        updated_links = Link.query.filter(
            Link.map_id == source.map_id, Link.id.in_(receipt.get("updated_links", []))
        ).all()
        if len(updated_links) != len(receipt.get("updated_links", [])):
            raise StaleReview("Updated connections have changed; start a new review")
        if len(devices) != len(receipt["devices"]) or len(links) != len(
            receipt["links"]
        ):
            raise StaleReview("Created objects have changed; start a new review")
        return dict(
            replayed=True,
            receipt=receipt,
            devices=devices,
            links=links,
            updated_links=updated_links,
            request_id=request_id,
        )
    observations = (job.results or {}).get("neighbors", [])
    indices = []
    for item in selections:
        if not isinstance(item, dict) or set(item) - {
            "index",
            "target_device_id",
            "device",
            "create_link",
            "layer_ids",
            "update_link_id",
            "rebind_snmp",
        }:
            raise ValueError("Invalid selection")
        index = item.get("index")
        if (
            type(index) is not int
            or index in indices
            or not 0 <= index < len(observations)
        ):
            raise ValueError("Invalid or repeated discovery index")
        indices.append(index)
    matched = snmp_discovery.match_topology(
        source,
        [observations[i] for i in indices],
        (job.results or {}).get("ignored_keys", []),
        (job.results or {}).get("created_devices", {}),
    )
    map_devices = {d.id: d for d in Device.query.filter_by(map_id=source.map_id).all()}
    existing_ips = {}
    for did, address in (
        db.session.query(DeviceIP.device_id, DeviceIP.ip_address)
        .join(Device)
        .filter(Device.map_id == source.map_id)
        .all()
    ):
        try:
            existing_ips.setdefault(str(ipaddress.ip_address(address)), set()).add(did)
        except ValueError:
            continue
    layer_ids = set()
    for item in selections:
        ids = item.get("layer_ids", [])
        if (
            not isinstance(ids, list)
            or len(ids) > 500
            or any(type(i) is not int for i in ids)
        ):
            raise ValueError("Invalid layers")
        layer_ids.update(ids)
    layers = {
        l.id: l
        for l in MapLayer.query.filter(
            MapLayer.map_id == source.map_id, MapLayer.id.in_(layer_ids)
        ).all()
    }
    if set(layers) != layer_ids:
        raise ValueError("A layer belongs to another map")
    update_ids = set()
    for item in selections:
        lid = item.get("update_link_id")
        if lid is not None:
            if type(lid) is not int or lid < 1 or lid in update_ids:
                raise ValueError(
                    "Choose a different existing connection for each result"
                )
            if "device" in item or "create_link" in item or item.get("layer_ids"):
                raise ValueError(
                    "Connection updates cannot create devices or change layers"
                )
            if type(item.get("rebind_snmp", False)) is not bool:
                raise ValueError("Invalid SNMP rebinding flag")
            update_ids.add(lid)
        elif "rebind_snmp" in item:
            raise ValueError("Rebinding requires a selected connection")
    links = Link.query.filter_by(map_id=source.map_id).all()
    if update_ids:
        Link.query.filter(
            Link.map_id == source.map_id, Link.id.in_(update_ids)
        ).order_by(Link.id).populate_existing().with_for_update().all()
    links_by_id = {link.id: link for link in links}
    if not update_ids <= links_by_id.keys():
        raise ValueError(
            "A selected connection belongs to another map or no longer exists"
        )
    relevant_devices = {source.id} | {
        did
        for lid in update_ids
        for did in (
            links_by_id[lid].source_device_id,
            links_by_id[lid].target_device_id,
        )
    }
    interfaces = (
        {
            i.id: i
            for i in SnmpInterface.query.filter(
                SnmpInterface.device_id.in_(relevant_devices)
            ).all()
        }
        if update_ids
        else {}
    )
    bindings = (
        {
            (b.link_id, b.side): b
            for b in SnmpLinkInterface.query.filter(
                SnmpLinkInterface.link_id.in_(update_ids)
            ).all()
        }
        if update_ids
        else {}
    )
    checked = set()

    def link_key(a, b, local, remote):
        from services.network_identity import port_key
        local, remote = port_key(local), port_key(remote)
        return min((str(a), str(b), local, remote), (str(b), str(a), remote, local))

    link_keys = {
        link_key(
            l.source_device_id,
            l.target_device_id,
            l.source_interface or "",
            l.target_interface or "",
        ): l.id
        for l in links
    }
    groups, rows, cache, claimed_ips, group_layers = {}, [], set(), {}, {}
    existing, new_links, seen_links, updated_destinations = set(), 0, set(), set()
    for item, row in zip(selections, matched):
        if row["ignored"]:
            raise StaleReview("Restore ignored results before creating topology")
        target_id = item.get("target_device_id")
        if target_id is not None and (
            type(target_id) is not int
            or target_id == source.id
            or target_id not in map_devices
        ):
            raise ValueError("Choose a target on the current map")
        if target_id is not None and "device" in item:
            raise ValueError("Choose either a new device or an existing target")
        if target_id is None and row["target_device_id"] is not None:
            target_id = row["target_device_id"]
        if target_id is not None:
            target = str(target_id)
            existing.add(target_id)
            options = None
        else:
            if len(row["candidates"]) > 1:
                raise ValueError("Ambiguous result requires explicit matching")
            options = device_options(item.get("device"), source.map_id, cache)
            target = identity(row)
            if target in groups and groups[target] != options:
                raise ValueError("The same discovered device has conflicting settings")
            for ip in options["ips"]:
                if ip in existing_ips:
                    raise StaleReview(
                        "An existing device already uses this IP; match it explicitly"
                    )
                if ip in claimed_ips and claimed_ips[ip] != target:
                    raise ValueError(
                        "Different discoveries share an IP; resolve matching first"
                    )
                claimed_ips[ip] = target
            selected_layers = sorted(set(item.get("layer_ids", [])))
            if target in group_layers and group_layers[target] != selected_layers:
                raise ValueError("The same new device has conflicting layers")
            group_layers[target] = selected_layers
            groups[target] = options
        create_link = item.get("create_link", True)
        if type(create_link) is not bool:
            raise ValueError("Invalid connection flag")
        key, existing_link, update = None, None, None
        if item.get("update_link_id") is not None:
            if target_id is None:
                raise ValueError(
                    "Match an existing device before updating its connection"
                )
            update = snmp_reconciliation.prepare(
                source,
                target_id,
                row,
                links_by_id[item["update_link_id"]],
                item.get("rebind_snmp", False),
                interfaces,
                bindings,
                checked,
            )
        if create_link:
            if row["confidence"] == "logical-aggregate" and not row["link_ids"]:
                raise ValueError("Confirm physical member interfaces before creating this connection")
            local = row.get("resolved_local_port") or row.get("local_port")
            remote = row.get("resolved_remote_port") or row.get("remote_port")
            if not local or not remote or max(len(local), len(remote)) > 32:
                raise ValueError(
                    "Ports are missing or exceed the current link port length"
                )
            key = link_key(source.id, target, local, remote)
            existing_link = link_keys.get(key)
            if update and existing_link is not None and existing_link != update["id"]:
                raise ValueError("Another connection already uses the detected ports")
            if key in updated_destinations or (update and key in seen_links):
                raise ValueError("Selected results conflict on the same connection")
            if update is None and existing_link is None and key not in seen_links:
                new_links += 1
            seen_links.add(key)
            if update:
                updated_destinations.add(key)
        rows.append(
            dict(
                index=item["index"],
                key=snmp_discovery.result_key(row),
                target=target,
                target_id=target_id,
                observation=row,
                device=options,
                create_link=create_link,
                layer_ids=sorted(set(item.get("layer_ids", []))),
                existing_link=existing_link,
                update=update,
            )
        )
    for row in rows:
        if row["update"] is None and row["existing_link"] in update_ids:
            raise ValueError(
                "A selected connection is also being changed in this batch"
            )
    updated = [r["update"] for r in rows if r["update"] and r["update"]["changed"]]
    summary = dict(
        updated_links=len(updated),
        detached_bindings=sum(
            b["action"] == "detach" for r in updated for b in r["bindings"]
        ),
        rebound_bindings=sum(
            b["action"] == "rebind" for r in updated for b in r["bindings"]
        ),
        devices=len(groups),
        links=new_links,
        existing_devices=len(existing),
        existing_links=len(
            {r["existing_link"] for r in rows if r["existing_link"] is not None}
        ),
        ambiguous=0,
        monitored_interfaces=len(
            {
                b["new_interface_id"]
                for r in updated
                for b in r["bindings"]
                if b["action"] == "rebind" and b["enabled"]
            }
        ),
    )
    fingerprint = digest(
        dict(
            owner=current_user.id,
            map_id=source.map_id,
            source=source.id,
            source_position=[source.pos_x, source.pos_y],
            token=job.token,
            request_id=request_id,
            summary=summary,
            rows=[{k: v for k, v in r.items() if k != "observation"} for r in rows],
        )
    )
    return dict(
        source=source,
        job=job,
        rows=rows,
        groups=groups,
        layers=layers,
        summary=summary,
        review=fingerprint,
        request_id=request_id,
        request_hash=request_hash,
        replayed=False,
    )


def apply(plan):
    if plan["replayed"]:
        return plan
    source, job = plan["source"], plan["job"]
    created, links, mapped, staged, updated_links = [], [], {}, {}, []
    results = dict(job.results or {})
    receipts = dict(results.get("created_devices", {}))
    for number, (key, options) in enumerate(plan["groups"].items()):
        device = device_service.create_device(
            map_id=source.map_id,
            x=(source.pos_x or 0) + 120 + (number % 5) * 100,
            y=(source.pos_y or 0) + 120 + (number // 5) * 100,
            commit=False,
            unplaced=True,
            **options,
        )
        created.append(device)
        mapped[key] = device.id
    for row in plan["rows"]:
        if row["update"] is not None:
            updated = snmp_reconciliation.apply(row["update"])
            if updated is not None:
                updated_links.append(updated)
            continue
        target_id = row["target_id"] or mapped[row["target"]]
        if row["target_id"] is None:
            device = next(d for d in created if d.id == target_id)
            selected_layers = [plan["layers"][lid] for lid in row["layer_ids"]]
            if device.map_layers and {l.id for l in device.map_layers} != {
                l.id for l in selected_layers
            }:
                raise ValueError("The same new device has conflicting layers")
            device.map_layers = selected_layers
            receipts[row["key"]] = target_id
            if target_id not in staged:
                # Reuse identity receipts from the existing single-device workflow.
                identity_state = dict(
                    source=source,
                    job=job,
                    row=row["observation"],
                    key=row["key"],
                    layers=selected_layers,
                    create_link=False,
                )
                snmp_discovery.complete_device_creation(identity_state, device)
                staged[target_id] = True
        if not row["create_link"]:
            continue
        target_key = (
            target_id,
            row["observation"].get("resolved_local_port") or row["observation"]["local_port"],
            row["observation"].get("resolved_remote_port") or row["observation"]["remote_port"],
        )
        if row["existing_link"] is not None or target_key in staged:
            continue
        link = link_service.create_link(
            source.map_id,
            source.id,
            target_id,
            src_iface=target_key[1],
            tgt_iface=target_key[2],
            commit=False,
        )
        link.map_layers = [plan["layers"][lid] for lid in row["layer_ids"]]
        links.append(link)
        staged[target_key] = True
    results = {**(job.results or {}), "created_devices": receipts}
    history = dict(results.get("topology_batches", {}))
    history[plan["request_id"]] = dict(
        request_hash=plan["request_hash"],
        owner_id=current_user.id,
        devices=[d.id for d in created],
        links=[l.id for l in links],
        updated_links=[l.id for l in updated_links],
        summary=plan["summary"],
    )
    results["topology_batches"] = dict(list(history.items())[-20:])
    job.results = results
    return dict(
        replayed=False,
        devices=created,
        links=links,
        updated_links=updated_links,
        receipt=history[plan["request_id"]],
    )
