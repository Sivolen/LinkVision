"""Standard LLDP/CDP decoding and conservative map-scoped matching."""

import asyncio
import hashlib
import ipaddress
import json
from uuid import uuid4

from models import (
    Device,
    DeviceIP,
    Link,
    Map,
    MapLayer,
    NetworkDeviceIdentity,
    SnmpDiscovery,
    SnmpInterface,
    db,
)
from services import link_service
from services.network_identity import NeighborResolver, advertised_identity, interface_matches, neighbor_record, port_key
from services.permissions import can_edit_map
from services.snmp_client import SnmpRequestError, SnmpWalkError, request
from utils.logger import snmp_logger

LLDP = "1.0.8802.1.1.2"
CDP = "1.3.6.1.4.1.9.9.23.1.2.1.1"


def text(value):
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace").strip("\x00")[:4096]
    return str(value or "")[:4096]


def number(value):
    try:
        return int(value)
    except (ValueError, TypeError):
        return None


def identifier(value, subtype, mac_subtype):
    if subtype == mac_subtype and isinstance(value, bytes) and len(value) == 6:
        return ":".join(f"{octet:02x}" for octet in value)
    if subtype == (5 if mac_subtype == 4 else 4) and isinstance(value, bytes):
        if len(value) in (5, 17) and value[0] in (1, 2):
            try:
                return str(ipaddress.ip_address(value[1:]))
            except ValueError:
                pass
    return text(value)


def table(values, prefix, index_length):
    result = {}
    for oid, value in values.items():
        if not oid.startswith(prefix + ".") or value is None:
            continue
        suffix = oid[len(prefix) + 1 :].split(".")
        if len(suffix) != index_length + 1 or not all(p.isdigit() for p in suffix):
            continue
        column, *index = map(int, suffix)
        result.setdefault(tuple(index), {})[column] = value
    return result


def match_local(port_id, description, interfaces, subtype=None):
    rows = [dict(if_index=i.if_index, name=i.name, description=i.description, mac=i.mac,
                 record=i) for i in interfaces]
    matches = interface_matches(rows, port_id, description, subtype)
    return matches[0]["record"] if len(matches) == 1 else None


def parse_lldp(values, interfaces):
    local = table(values, LLDP + ".1.3.7.1", 1)
    remote = table(values, LLDP + ".1.4.1.1", 3)
    addresses = {}
    prefix = LLDP + ".1.4.2.1."
    for oid in values:
        if not oid.startswith(prefix):
            continue
        parts = oid[len(prefix) :].split(".")
        if not all(p.isdigit() for p in parts) or len(parts) < 7:
            continue
        _, time_mark, port, index, family, length, *octets = map(int, parts)
        if (family, length) not in {(1, 4), (2, 16)} or len(octets) != length:
            continue
        try:
            address = str(ipaddress.ip_address(bytes(octets)))
        except ValueError:
            continue
        addresses.setdefault((time_mark, port, index), set()).add(address)
    result = []
    for index in sorted(remote.keys() | addresses.keys()):
        columns = remote.get(index, {})
        port = local.get((index[1],), {})
        port_id = identifier(port.get(3), number(port.get(2)), 3)
        interface = match_local(port_id, text(port.get(4)), interfaces, number(port.get(2)))
        chassis_type, port_type = number(columns.get(4)), number(columns.get(6))
        row = dict(
            protocols=["LLDP"],
            local_port=interface.name if interface else port_id,
            local_port_id=port_id,
            local_port_number=index[1],
            record_index=list(index),
            local_interface_id=interface.id if interface else None,
            local_if_index=interface.if_index if interface else None,
            local_port_subtype=number(port.get(2)),
            local_port_description=text(port.get(4)),
            chassis_id=identifier(columns.get(5), chassis_type, 4),
            chassis_type=chassis_type,
            remote_port=identifier(columns.get(7), port_type, 3),
            port_type=port_type,
            port_description=text(columns.get(8)),
            system_name=text(columns.get(9)),
            system_description=text(columns.get(10)),
            capabilities_supported=text(columns.get(11)),
            capabilities_enabled=text(columns.get(12)),
            management_ips=sorted(addresses.get(index, [])),
        )
        result.append(row)
    return result


def parse_cdp(values, interfaces):
    by_index = {i.if_index: i for i in interfaces}
    result = []
    for (local_index, remote_index), columns in table(values, CDP, 2).items():
        interface = by_index.get(local_index)
        address = columns.get(4)
        ips = []
        if (
            number(columns.get(3)) == 1
            and isinstance(address, bytes)
            and len(address) == 4
        ):
            ips = [str(ipaddress.ip_address(address))]
        row = dict(
            protocols=["CDP"],
            local_port=interface.name if interface else "",
            local_interface_id=interface.id if interface else None,
            local_if_index=local_index,
            local_port_id=str(local_index),
            record_index=[local_index, remote_index],
            chassis_id="",
            chassis_type=None,
            remote_port=text(columns.get(7)),
            port_type=None,
            port_description="",
            system_name=text(columns.get(6)),
            system_description=text(columns.get(8)),
            capabilities=text(columns.get(9)),
            management_ips=ips,
        )
        result.append(row)
    return result


def deduplicate(rows):
    result = []
    for row in rows:
        # Cross-protocol merging requires the same ports and a strong remote identity.
        matches = [
            other
            for other in result
            if row["local_port"]
            and row["remote_port"]
            and other["local_port"] == row["local_port"]
            and other["remote_port"] == row["remote_port"]
            and not (advertised_identity(other) and advertised_identity(row)
                     and advertised_identity(other) != advertised_identity(row))
            and (
                (set(other["management_ips"]) & set(row["management_ips"]))
                or (row["chassis_id"] and other["chassis_id"] == row["chassis_id"])
            )
        ]
        if len(matches) == 1:
            other = matches[0]
            other["records"] = other.get("records", [neighbor_record(other)]) + row.get("records", [neighbor_record(row)])
            if advertised_identity(row) and not advertised_identity(other):
                other.update(chassis_id=row["chassis_id"], chassis_type=row.get("chassis_type"))
            other["protocols"] = sorted(set(other["protocols"] + row["protocols"]))
            other["management_ips"] = sorted(
                set(other["management_ips"] + row["management_ips"])
            )
        else:
            result.append(row)
    return result


def result_key(row):
    """Stable observation identity, independent of protocol ordering and map matching."""
    chassis = row.get("chassis_id", "")
    identity = (
        ["chassis", row.get("chassis_type"), chassis]
        if chassis
        else (
            ["addresses", sorted(row.get("management_ips", []))]
            if row.get("management_ips")
            else ["name", row.get("system_name", "")]
        )
    )
    payload = [row.get("local_port", ""), row.get("remote_port", ""), identity]
    return hashlib.sha256(json.dumps(payload, ensure_ascii=True).encode()).hexdigest()


def match_topology(source, rows, ignored_keys=(), created_devices=None):
    if not rows:
        return []
    devices = {d.id: dict(id=d.id, name=d.name, context="", ips=[], identity={}, interfaces=[], neighbors=[])
               for d in Device.query.with_entities(Device.id, Device.name).filter_by(map_id=source.map_id)}
    for entry in NetworkDeviceIdentity.query.filter(NetworkDeviceIdentity.device_id.in_(devices)):
        devices[entry.device_id].update(context=entry.context, identity=entry.evidence,
                                        system={"sysName": entry.evidence.get("sys_name")})
    for entry in DeviceIP.query.filter(DeviceIP.device_id.in_(devices)):
        try:
            ip = str(ipaddress.ip_address(entry.ip_address))
        except ValueError:
            continue
        devices[entry.device_id]["ips"].append(dict(address=ip))
    for interface in SnmpInterface.query.filter(
        SnmpInterface.device_id.in_(devices), SnmpInterface.active.is_(True)
    ):
        devices[interface.device_id]["interfaces"].append(dict(interface.details or {},
            name=interface.name, if_index=interface.if_index, mac=interface.mac, description=interface.description))
    for did, neighbors, receipts in db.session.query(
        SnmpDiscovery.device_id, SnmpDiscovery.results["neighbors"], SnmpDiscovery.results["created_identities"]
    ).filter(SnmpDiscovery.device_id.in_(devices)):
        devices[did]["neighbors"] = [{**row, "local_if_index": row.get("local_if_index")} for row in (neighbors or [])]
        for device_id, identity in (receipts or {}).items():
            device = devices.get(int(device_id))
            if device and not device["identity"] and identity.get("chassis_type") == 4:
                device["identity"] = dict(chassis=identity["chassis_id"], chassis_type=4)
    node = devices[source.id]
    node["neighbors"] = [{**row, "local_if_index": row.get("local_if_index")} for row in rows]
    resolver = NeighborResolver(list(devices.values()))
    by_target, existing = {}, []
    for link in Link.query.filter(
        Link.map_id == source.map_id,
        db.or_(Link.source_device_id == source.id, Link.target_device_id == source.id),
    ):
        if link.source_device_id == source.id:
            did, local, remote = link.target_device_id, link.source_interface, link.target_interface
        else:
            did, local, remote = link.source_device_id, link.target_interface, link.source_interface
        by_target.setdefault(did, []).append(dict(id=link.id, local_port=local, remote_port=remote))
        existing.append((did, port_key(local), port_key(remote)))
    result = []
    ignored = set(ignored_keys)
    for row in node["neighbors"]:
        key = result_key(row)
        target, local, remote, confidence, reason, suggestions = resolver.resolve(
            node, row, explicit=(created_devices or {}).get(key), existing=existing)
        did = target["id"] if target else None
        related = by_target.get(did, [])
        ports = (port_key(local), port_key(remote))
        exact, reversed_ports = [], []
        for link in related:
            pair = (port_key(link["local_port"]), port_key(link["remote_port"]))
            if all(ports) and ports == pair:
                exact.append(link["id"])
            elif all(ports) and ports == pair[::-1]:
                reversed_ports.append(link["id"])
        status = "confirmed" if exact else "new_link" if target else "needs_matching" if suggestions else "new_device"
        result.append(dict(row, key=key, ignored=key in ignored, target_device_id=did,
            candidates=[dict(id=i, name=devices[i]["name"], ips=[ip["address"] for ip in devices[i]["ips"]])
                        for i in sorted(suggestions)],
            status=status, confidence=confidence, reason=reason,
            resolved_local_port=local, resolved_remote_port=remote,
            link_ids=exact, related_link_ids=[link["id"] for link in related],
            related_links=related, reversed_port_link_ids=reversed_ports))
    return result


def prepare_device_creation(map_id, context, ips):
    """Validate an explicit create action under the existing map transaction lock."""

    if not isinstance(context, dict) or set(context) - {
        "device_id",
        "token",
        "index",
        "create_link",
        "layer_ids",
    }:
        raise ValueError("Invalid discovery creation context")
    if (
        type(context.get("device_id")) is not int
        or type(context.get("index")) is not int
        or type(context.get("create_link")) is not bool
    ):
        raise ValueError("Invalid discovery creation context")
    Map.query.filter_by(id=map_id).update({Map.id: Map.id}, synchronize_session=False)
    db.session.expire_all()
    map_obj = db.session.get(Map, map_id)
    if not map_obj or map_obj.is_locked or not can_edit_map(map_id):
        raise ValueError("Map is locked or editing is not allowed")
    source = db.session.get(Device, context["device_id"])
    if not source or source.map_id != map_id:
        raise ValueError("Discovery source belongs to another map")
    job = SnmpDiscovery.query.filter_by(device_id=source.id).with_for_update().first()
    if not job or job.token != context.get("token") or job.status != "complete":
        raise ValueError("Discovery has changed; refresh results")
    results = job.results or {}
    neighbors = results.get("neighbors", [])
    if not 0 <= context["index"] < len(neighbors):
        raise ValueError("Invalid discovery index")
    row = neighbors[context["index"]]
    key = result_key(row)
    if key in results.get("ignored_keys", []):
        raise ValueError("Restore the ignored result first")
    matched = match_topology(
        source, [row], created_devices=results.get("created_devices", {})
    )[0]
    if matched["target_device_id"] is not None or len(matched["candidates"]) > 1:
        raise ValueError("Match the existing device instead of creating a duplicate")
    existing_ips = DeviceIP.query.join(Device).filter(Device.map_id == map_id).all()
    normalized_existing = set()
    for entry in existing_ips:
        try:
            normalized_existing.add(str(ipaddress.ip_address(entry.ip_address)))
        except ValueError:
            continue
    if {str(ipaddress.ip_address(ip)) for ip in ips} & normalized_existing:
        raise ValueError("An existing device on this map already uses this IP")
    if context["create_link"] and (
        not row.get("local_port")
        or not row.get("remote_port")
        or max(len(row["local_port"]), len(row["remote_port"])) > 32
    ):
        raise ValueError("Ports are missing or exceed the current link port length")
    layer_ids = context.get("layer_ids", [])
    if (
        not isinstance(layer_ids, list)
        or len(layer_ids) > 500
        or any(type(i) is not int for i in layer_ids)
    ):
        raise ValueError("Invalid layer selection")
    layers = MapLayer.query.filter(
        MapLayer.map_id == map_id, MapLayer.id.in_(layer_ids)
    ).all()
    if {layer.id for layer in layers} != set(layer_ids):
        raise ValueError("A layer belongs to another map")
    return dict(
        source=source,
        job=job,
        row=row,
        key=key,
        layers=layers,
        create_link=context["create_link"],
    )


def complete_device_creation(state, device):
    """Stage topology and receipt together; the owning API commits once."""

    device.map_layers = state["layers"]
    link = None
    if state["create_link"]:
        link = link_service.create_link(
            device.map_id,
            state["source"].id,
            device.id,
            src_iface=state["row"]["local_port"],
            tgt_iface=state["row"]["remote_port"],
            commit=False,
        )
        link.map_layers = state["layers"]
    job = state["job"]
    results = dict(job.results or {})
    results["created_devices"] = {
        **results.get("created_devices", {}),
        state["key"]: device.id,
    }
    # Keep identity on the new device so deleting the source does not erase it.
    # This idle record starts no discovery or polling task.

    db.session.add(
        SnmpDiscovery(
            device_id=device.id,
            token=str(uuid4()),
            status="idle",
            results={
                "neighbors": [],
                "created_identities": {
                    str(device.id): {
                        "chassis_id": state["row"].get("chassis_id", ""),
                        "chassis_type": state["row"].get("chassis_type"),
                    }
                },
            },
        )
    )
    job.results = results
    return link


def unconfirmed_links(source, neighbors):
    """Missing discovery is an advisory, never proof that a physical link is absent."""
    confirmed = {lid for row in neighbors for lid in row["link_ids"]}
    links = Link.query.filter(
        Link.map_id == source.map_id,
        db.or_(Link.source_device_id == source.id, Link.target_device_id == source.id),
    ).all()
    return [
        dict(
            id=link.id,
            source_device_id=link.source_device_id,
            target_device_id=link.target_device_id,
            local_port=(
                link.source_interface
                if link.source_device_id == source.id
                else link.target_interface
            ),
            remote_port=(
                link.target_interface
                if link.source_device_id == source.id
                else link.source_interface
            ),
        )
        for link in links
        if link.id not in confirmed
    ]


async def read_lldp(config, reader=None, repetitions=2, on_error=None, include_optional=True,
                    on_values=None, targeted_local=False):
    # Long sysDescr/port descriptions can exceed an agent's response budget.
    # Read individual columns with small packets; management addresses are
    # encoded in the index of column 3, so columns 4/5 are unnecessary.
    config = {**config, "_walk_repetitions": repetitions}
    reader = reader or request
    values = {}
    critical_errors = []
    for column in (4, 5, 6, 7, 9):
        prefix = LLDP + f".1.4.1.1.{column}"
        try:
            current = await reader(config, [prefix], operation="walk", raw=True)
        except ValueError as error:
            if on_error is None:
                raise
            critical_errors.append(error)
            on_error(error)
            current = error.partial_values if isinstance(error, SnmpWalkError) else {}
        values.update(current)
        if on_values is not None:
            on_values(values)
    if not values and len(critical_errors) == 5 and all(
        isinstance(error, SnmpRequestError) and error.reason == "RequestTimedOut" for error in critical_errors
    ):
        raise critical_errors[0]
    local_prefix = LLDP + ".1.3.7.1"
    if targeted_local:
        # LLDP port numbers are table indices, not ifIndex. Read only the
        # advertised local ports instead of walking every unused switch port.
        local_ports = sorted({index[1] for index in table(values, LLDP + ".1.4.1.1", 3)})
        for offset in range(0, len(local_ports), 6):
            oids = [f"{local_prefix}.{column}.{port}" for port in local_ports[offset:offset+6]
                    for column in (2, 3, 4)]
            try:
                values.update(await reader(config, oids, operation="get", raw=True))
            except (ValueError, OSError) as error:
                if on_error is not None:
                    on_error(error)
        if on_values is not None:
            on_values(values)
        if all(values.get(f"{local_prefix}.3.{port}") and values.get(f"{local_prefix}.2.{port}")
               for port in local_ports):
            local_prefix = None
    prefixes = [
        local_prefix,
        LLDP + ".1.4.2.1.3",
        LLDP + ".1.4.1.1.8",
    ]
    if include_optional:
        prefixes.append(LLDP + ".1.4.1.1.10")
    for prefix in prefixes:
        if prefix is None:
            continue
        try:
            values.update(await reader(config, [prefix], operation="walk", raw=True))
        except ValueError as error:
            if on_error is not None:
                on_error(error)
            partial = error.partial_values if isinstance(error, SnmpWalkError) else {}
            values.update(partial)
            snmp_logger.warning(
                "Optional LLDP table incomplete target=%s prefix=%s retained_objects=%s exception=%s",
                config.get("target"), prefix, len(partial), type(error).__name__,
            )
        if on_values is not None:
            on_values(values)
    return values


async def discover(config, interfaces, cancelled=lambda: False):
    rows, protocols, errors = [], [], []
    failures = []
    for name, prefix, parser in [("LLDP", LLDP, parse_lldp), ("CDP", CDP, parse_cdp)]:
        if cancelled():
            raise asyncio.CancelledError()
        try:
            partial_errors = []
            task = asyncio.create_task(
                read_lldp(config, on_error=partial_errors.append, targeted_local=True)
                if name == "LLDP"
                else request(config, [prefix], operation="walk", raw=True)
            )
            try:
                while not task.done():
                    await asyncio.wait({task}, timeout=0.5)
                    if cancelled():
                        task.cancel()
                        raise asyncio.CancelledError()
                try:
                    values = await task
                except SnmpWalkError as error:
                    partial_errors.append(error)
                    values = error.partial_values
            finally:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            parsed = parser(values, interfaces)
            if partial_errors:
                if not parsed:
                    raise partial_errors[0]
                errors.append(name)
            snmp_logger.info(
                "Neighbor table read protocol=%s target=%s objects=%s decoded_neighbors=%s",
                name, config.get("target"), len(values), len(parsed),
            )
            rows.extend(parsed)
            protocols.append(name)
        except ValueError as error:
            errors.append(name)
            reason = error.reason if isinstance(error, SnmpRequestError) else type(error).__name__
            failures.append(reason)
            snmp_logger.warning(
                "Neighbor discovery request failed protocol=%s target=%s port=%s version=%s source=%s reason=%s",
                name, config.get("target"), config.get("port"),
                config.get("version"), config.get("source"), reason,
            )
    if cancelled():
        raise asyncio.CancelledError()
    if not rows and protocols and failures:
        raise ValueError("Neighbor discovery incomplete; no neighbors obtained")
    if not protocols:
        if failures and all(reason == "RequestTimedOut" for reason in failures):
            raise ValueError("LLDP and CDP requests timed out")
        raise ValueError("LLDP and CDP could not be read; previous results preserved")
    return dict(
        neighbors=deduplicate(rows), protocols=protocols, unavailable_protocols=errors
    )
