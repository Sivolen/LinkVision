"""Deterministic, conservative identity and physical endpoint resolution."""
import hashlib
import ipaddress
import json
import re


def address(value):
    try:
        ip = ipaddress.ip_address(value)
        return str(ip) if ip.version == 4 and not ip.is_unspecified and not ip.is_multicast else None
    except (ValueError, TypeError):
        return None


def normalize_scope(entries, exclusions=(), limit=4096):
    """Expand only after bounding size. Inclusive ranges, CIDR host addresses."""
    def expand(values):
        if isinstance(values, str):
            values = values.replace(",", "\n").splitlines()
        if not isinstance(values, list) or len(values) > 100:
            raise ValueError("Provide up to 100 ranges")
        result = set()
        for value in values:
            if not isinstance(value, str):
                raise ValueError("Invalid address range")
            value = value.strip().replace("–", "-").replace("—", "-")
            if not value:
                continue
            if "-" in value:
                ends = value.split("-")
                if len(ends) != 2:
                    raise ValueError("Invalid address range")
                a, b = [ipaddress.ip_address(x.strip()) for x in ends]
                if a.version != 4 or b.version != 4 or int(a) > int(b):
                    raise ValueError("Only ascending IPv4 ranges are supported")
                count = int(b) - int(a) + 1
                if count > limit:
                    raise ValueError("Scan scope exceeds the address limit")
                result.update(str(ipaddress.ip_address(n)) for n in range(int(a), int(b) + 1))
            else:
                net = ipaddress.ip_network(value, strict=False)
                if net.version != 4 or net.num_addresses > limit + 2:
                    raise ValueError("Only bounded IPv4 ranges are supported")
                result.update(str(ip) for ip in net.hosts())
            if len(result) > limit:
                raise ValueError("Scan scope exceeds the address limit")
        return result
    include = expand(entries)
    # Large exclusions are tested as intervals and need no materialized host list.
    if isinstance(exclusions, str):
        exclusions = exclusions.replace(",", "\n").splitlines()
    if not isinstance(exclusions, (list, tuple)) or len(exclusions) > 100:
        raise ValueError("Invalid exclusions")
    for value in exclusions:
        if not isinstance(value, str):
            raise ValueError("Invalid exclusion")
        value = value.strip()
        if not value:
            continue
        if any(c in value for c in "-–—"):
            include -= expand([value])
        else:
            net = ipaddress.ip_network(value, strict=False)
            include = {ip for ip in include if ipaddress.ip_address(ip) not in net}
    return sorted((ip for ip in include if address(ip)), key=lambda ip: int(ipaddress.ip_address(ip)))


def stable_key(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=True).encode()).hexdigest()[:24]


def clean_identifier(value):
    value = str(value or "").strip().lower()
    return "" if value in {"", "0", "unknown", "none", "n/a", "not specified", "000000000000"} else value


def conflicting_identity(a, b):
    if a.get("context", "") != b.get("context", ""):
        return True
    return any(set(a.get(field, [])) and set(b.get(field, []))
               and not set(a[field]).intersection(b[field]) for field in ("engine", "serials"))


def hardware_chassis(identity):
    value = clean_identifier(identity.get("chassis"))
    mac = mac_key(value)
    if identity.get("chassis_type", 4) != 4 or not re.fullmatch(r"[0-9a-f]{12}", mac):
        return None
    if int(mac[:2], 16) & 1 or mac in {"0" * 12, "f" * 12} or mac.startswith(("00005e0001", "00005e0002", "00000c07ac", "00000c9ff")):
        return None
    return mac


def strong_match(a, b):
    """Conflicting independent agents/chassis veto even a matching serial."""
    if a.get("context", "") != b.get("context", ""):
        return False
    for field in ("engine", "serials"):
        left, right = set(a.get(field, [])), set(b.get(field, []))
        if left and right and not left.intersection(right):
            return False
    engine = set(a.get("engine", [])) & set(b.get("engine", []))
    serial = set(a.get("serials", [])) & set(b.get("serials", []))
    chassis = hardware_chassis(a) and hardware_chassis(a) == hardware_chassis(b)
    # An engine ID alone is insufficient on cloned appliances.
    return bool(serial and engine or serial and chassis or engine and chassis)


def consolidate(observations, merge=True):
    groups, suggestions = [], []
    for row in sorted(observations, key=lambda x: (x.get("context", ""), ipaddress.ip_address(x["ip"]))):
        identity = row.get("identity", {})
        matches = [group for group in groups if merge and all(
            strong_match(identity, other.get("identity", {})) for other in group if other.get("snmp")) and any(
                other.get("snmp") and strong_match(identity, other.get("identity", {})) for other in group)]
        if len(matches) == 1 and row.get("snmp"):
            matches[0].append(row)
        else:
            groups.append([row])
    # ICMP-only targets can be consolidated only if exactly one agent reports
    # ownership and they are absent from every other agent's local address table.
    for group in list(groups):
        if len(group) != 1 or group[0].get("snmp") or not merge:
            continue
        row = group[0]
        owners = [g for g in groups if g is not group and any(
            x.get("snmp") and x.get("context", "") == row.get("context", "")
            and row["ip"] in {ip["address"] for ip in x.get("addresses", []) if not ip.get("virtual")}
            for x in g)]
        if len(owners) == 1:
            owners[0].append(row)
            groups.remove(group)
    devices = []
    for rows in groups:
        rows.sort(key=lambda r: (not r.get("snmp"), not r.get("icmp"), ipaddress.ip_address(r["ip"])))
        representative = rows[0]
        context = representative.get("context", "")
        ips = {}
        for row in rows:
            for item in row.get("addresses", []):
                if address(item.get("address")):
                    ips.setdefault(item["address"], {}).update(item)
        for row in rows:
            ips.setdefault(row["ip"], {"address": row["ip"], "source": "probe"}).update(
                icmp=row.get("icmp", False), snmp=row.get("snmp", False))
        interfaces, neighbors = {}, {}
        for row in rows:
            for interface in row.get("interfaces", []):
                interfaces.setdefault(interface["if_index"], interface)
            for neighbor in row.get("neighbors", []):
                neighbors.setdefault(stable_key(neighbor), neighbor)
        did = stable_key([context, sorted(r["ip"] for r in rows)])
        devices.append(dict(id=did, name=(representative.get("system", {}).get("sysName") or representative["ip"])[:255],
            primary_ip=representative["ip"], context=context, ips=sorted(ips.values(), key=lambda x: ipaddress.ip_address(x["address"])),
            identity=representative.get("identity", {}), members=[r["ip"] for r in rows],
            snmp=any(r.get("snmp") for r in rows), icmp=any(r.get("icmp") for r in rows), interfaces=list(interfaces.values()),
            snmp_state="working" if any(r.get("snmp") for r in rows) else "auth_error" if any(r.get("snmp_state") == "auth_error" for r in rows) else representative.get("snmp_state", "not_checked"),
            neighbors=list(neighbors.values()), vendor=representative.get("vendor", ""),
            model=representative.get("model", ""), system=representative.get("system", {}),
            confidence="confirmed" if len(rows) > 1 else "observed", type_id=None,
            profile=representative.get("profile"), selected=True))
    for i, a in enumerate(devices):
        for b in devices[i + 1:]:
            shared = set(a["identity"].get("serials", [])) & set(b["identity"].get("serials", []))
            same_name = a["name"] == b["name"] and a["snmp"] and b["snmp"]
            if shared or same_name:
                suggestions.append(dict(devices=[a["id"], b["id"]], confidence="ambiguous",
                                        reason="Conflicting or insufficient independent identity evidence"))
    mark_address_ambiguity(devices)
    return devices, suggestions


def mark_address_ambiguity(devices):
    owners = {}
    for device in devices:
        for ip in device["ips"]:
            if not ip.get("virtual"):
                owners.setdefault((device["context"], ip["address"]), set()).add(device["id"])
    for device in devices:
        for ip in device["ips"]:
            if len(owners.get((device["context"], ip["address"]), [])) > 1:
                ip["ambiguous"], ip["selected"] = True, False
        if any(ip.get("ambiguous") and ip["address"] == device["primary_ip"] for ip in device["ips"]):
            device["selected"] = False


def mac_key(value):
    mac = re.sub(r"[:-]|\.", "", clean_identifier(value)).removeprefix("0x")
    return mac if re.fullmatch(r"[0-9a-f]{12}", mac) else ""


def port_key(value):
    value = str(value or "").strip().lower().replace(" ", "")
    for full, short in (("twentyfivegige", "twe"), ("fortygigabitethernet", "fo"), ("hundredgige", "hu"),
                        ("100ge", "hu"), ("40ge", "fo"), ("25ge", "twe"),
                        ("xgigabitethernet", "xgi"), ("tengigabitethernet", "te"), ("gigabitethernet", "gi"),
                        ("fastethernet", "fa"), ("ethernet", "eth"), ("port-channel", "po")):
        if value.startswith(full):
            return short + value[len(full):]
    return value


def interface_matches(interfaces, port, description=None, subtype=None, index=None):
    """Resolve the observed port against actual IF-MIB rows; keep ambiguity."""
    named = [row for row in interfaces if row.get("name")]
    if index is not None:
        by_index = [row for row in named if row["if_index"] == index]
        if by_index:
            return by_index
    key = port_key(port)
    if subtype == 3 and (mac := mac_key(port)):
        by_mac = [row for row in named if mac_key(row.get("mac")) == mac]
        if by_mac:
            return by_mac
    if key:
        by_name = [row for row in named if port_key(row["name"]) == key]
        if by_name:
            return by_name
    hints = {key, port_key(description)} - {""}
    return [row for row in named if any(port_key(row.get(field)) in hints for field in ("description", "alias"))]


def add_lldp_neighbors(devices, limit):
    """Include directly observed neighbors without probing them over the network."""
    known_chassis = {(row["context"], hardware_chassis(row["identity"])) for row in devices}
    known_ips = {(row["context"], ip["address"]) for row in devices for ip in row["ips"]}
    observations, claimed_ips = {}, {}
    for row in devices:
        context = row["context"]
        for neighbor in row["neighbors"]:
            if "LLDP" not in neighbor.get("protocols", []) or not neighbor.get("remote_port"):
                continue
            chassis = hardware_chassis(dict(chassis=neighbor.get("chassis_id"), chassis_type=neighbor.get("chassis_type", 4)))
            if not chassis or (context, chassis) in known_chassis:
                continue
            candidates = interface_matches(row["interfaces"], neighbor.get("local_port"), neighbor.get("local_port_description"),
                                           neighbor.get("local_port_subtype"), neighbor.get("local_interface_id"))
            if len(candidates) != 1 or candidates[0].get("if_type") == 161 or (candidates[0].get("lag") or {}).get("is_aggregate"):
                continue
            ips = {ip for value in neighbor.get("management_ips", []) if (ip := address(value))}
            if any((context, ip) in known_ips for ip in ips):
                continue
            item = observations.setdefault((context, chassis), dict(ips=set(), names=set(), descriptions=set()))
            item["ips"].update(ips)
            if neighbor.get("system_name"):
                item["names"].add(neighbor["system_name"])
            if neighbor.get("system_description"):
                item["descriptions"].add(neighbor["system_description"])
            for ip in ips:
                claimed_ips.setdefault((context, ip), set()).add(chassis)
    remaining = max(0, limit - len(devices))
    for (context, chassis), item in sorted(observations.items())[:remaining]:
        mac_label = ":".join(chassis[i:i + 2] for i in range(0, 12, 2))
        safe_ips = sorted(ip for ip in item["ips"] if len(claimed_ips[context, ip]) == 1)
        primary = safe_ips[0] if len(safe_ips) == 1 else ""
        name = next(iter(item["names"])) if len(item["names"]) == 1 else primary or f"LLDP {mac_label}"
        description = next(iter(item["descriptions"])) if len(item["descriptions"]) == 1 else ""
        devices.append(dict(id=stable_key([context, "lldp", chassis]), context=context,
            identity=dict(context=context, chassis=mac_label, chassis_type=4, lldp_only=True),
            name=name[:255], primary_ip=primary, ips=[dict(address=primary, source="LLDP")] if primary else [],
            members=[], snmp=False, snmp_state="not_checked", icmp=False, lldp_only=True, interfaces=[], neighbors=[],
            vendor="", model="", system=dict(sysDescr=description), confidence="observed", type_id=None, selected=True))
    return devices


def resolve_links(devices):
    ip_index, chassis_index = {}, {}
    for device in devices:
        for ip in device["ips"]:
            if not ip.get("virtual") and not ip.get("ambiguous"):
                ip_index.setdefault((device["context"], ip["address"]), set()).add(device["id"])
        chassis = hardware_chassis(device["identity"])
        if chassis:
            chassis_index.setdefault((device["context"], chassis), set()).add(device["id"])
    by_id = {d["id"]: d for d in devices}
    # Hostnames alone are weak identity. A reciprocal LLDP/CDP observation with
    # the same physical port pair is independent corroboration when agents omit
    # management addresses and usable chassis IDs.
    names = {}
    for device in devices:
        if device["name"]:
            names.setdefault((device["context"], device["name"].casefold()), set()).add(device["id"])
    reciprocal_ports = {}
    reciprocal_named = {}
    for device in devices:
        reciprocal_ports[device["id"]] = {(port_key(n.get("local_port")), port_key(n.get("remote_port")))
            for n in device["neighbors"] if n.get("local_port") and n.get("remote_port")}
        reciprocal_named[device["id"]] = {(port_key(n.get("local_port")), port_key(n.get("remote_port")),
            n.get("system_name", "").casefold()) for n in device["neighbors"]
            if n.get("local_port") and n.get("remote_port")}
    links, unresolved = {}, []
    for source in devices:
        for neighbor in source["neighbors"]:
            candidates = set()
            remote_ips = list(neighbor.get("management_ips", []))
            if neighbor.get("chassis_type") == 5 and (remote_address := address(neighbor.get("chassis_id"))):
                remote_ips.append(remote_address)
            for ip in remote_ips:
                candidates |= ip_index.get((source["context"], ip), set())
            chassis = hardware_chassis(dict(chassis=neighbor.get("chassis_id"), chassis_type=neighbor.get("chassis_type", 4)))
            candidates |= chassis_index.get((source["context"], chassis), set())
            candidates.discard(source["id"])
            if not candidates and neighbor.get("system_name"):
                named = names.get((source["context"], neighbor["system_name"].casefold()), set()) - {source["id"]}
                if len(named) == 1:
                    possible = by_id[next(iter(named))]
                    known_chassis = hardware_chassis(possible["identity"])
                    reciprocal = (not chassis or not known_chassis or chassis == known_chassis) and (
                        port_key(neighbor.get("remote_port")), port_key(neighbor.get("local_port")),
                        source["name"].casefold()) in reciprocal_named[possible["id"]]
                    if reciprocal:
                        candidates = named
            if len(candidates) != 1:
                unresolved.append(dict(source=source["id"], observation=neighbor, reason="ambiguous-or-unprobed-neighbor"))
                continue
            target = by_id[next(iter(candidates))]
            local, remote = neighbor.get("local_port", ""), neighbor.get("remote_port", "")
            local_ports = interface_matches(source["interfaces"], local, neighbor.get("local_port_description"),
                                            neighbor.get("local_port_subtype"), neighbor.get("local_interface_id"))
            remote_ports = interface_matches(target["interfaces"], remote, neighbor.get("port_description"),
                                             neighbor.get("port_type"))
            reciprocal = (port_key(remote), port_key(local)) in reciprocal_ports[target["id"]]
            if len(local_ports) == 1:
                local = local_ports[0]["name"]
            if len(remote_ports) == 1:
                remote = remote_ports[0]["name"]
            confirmed = bool(local and remote and max(len(local), len(remote)) <= 32 and
                             (len(local_ports) == 1 or reciprocal and not source["interfaces"]) and
                             (len(remote_ports) == 1 or not target["snmp"] or reciprocal and not target["interfaces"]))
            endpoints = sorted([(source["id"], port_key(local)), (target["id"], port_key(remote))])
            key = stable_key(endpoints)
            link = links.setdefault(key, dict(id=key, source=source["id"], target=target["id"],
                source_interface=local, target_interface=remote, confidence="incomplete",
                protocols=[], evidence=[], selected=False))
            link["evidence"].append(dict(source=source["id"], protocols=neighbor.get("protocols", []),
                local_port=local, remote_port=remote, chassis_id=neighbor.get("chassis_id", ""),
                management_ips=neighbor.get("management_ips", [])))
            link["protocols"] = sorted(set(link["protocols"] + neighbor.get("protocols", [])))
            directions = {e["source"] for e in link["evidence"]}
            if confirmed:
                link["confidence"] = "bidirectional" if len(directions) == 2 else "unidirectional"
                link["selected"] = True
            if any(p.get("if_type") == 161 or (p.get("lag") or {}).get("is_aggregate") for p in local_ports + remote_ports):
                # Preserve the observation but never invent physical members of a LAG.
                link["confidence"], link["selected"] = "logical-aggregate", False
    return sorted(links.values(), key=lambda x: x["id"]), unresolved
