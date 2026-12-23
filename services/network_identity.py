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
    left, right = hardware_chassis(a), hardware_chassis(b)
    return bool(left and right and left != right) or any(set(a.get(field, [])) and set(b.get(field, []))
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
    if conflicting_identity(a, b):
        return False
    engine = set(a.get("engine", [])) & set(b.get("engine", []))
    serial = set(a.get("serials", [])) & set(b.get("serials", []))
    chassis = hardware_chassis(a) and hardware_chassis(a) == hardware_chassis(b)
    # An engine ID alone is insufficient on cloned appliances.
    return bool(serial and engine or serial and chassis or engine and chassis)


def consolidate(observations, merge=True, partitions=None):
    groups, suggestions = [], []
    identity_index = {}
    virtual_addresses = {(row.get("context", ""), ip["address"]) for row in observations
                         for ip in row.get("addresses", []) if ip.get("virtual")}
    ownership = {row["ip"]: {ip["address"] for ip in row.get("addresses", [])
                             if ip.get("if_index") and (row.get("context", ""), ip["address"]) not in virtual_addresses}
                 for row in observations if row.get("snmp")}

    def same_agent(a, b):
        left, right = a["identity"], b["identity"]
        if strong_match(left, right):
            return True
        # A shared hardware identifier and both agents reporting both addresses
        # as local unicast are independent observations. A hostname is never evidence.
        pair = {a["ip"], b["ip"]}
        return (pair <= ownership[a["ip"]] & ownership[b["ip"]] and not conflicting_identity(left, right)
                and (hardware_chassis(left) and hardware_chassis(left) == hardware_chassis(right)
                     or any(set(left.get(key, ())) & set(right.get(key, ())) for key in ("serials", "engine"))))

    for row in sorted(observations if partitions is None else [], key=lambda x: (x.get("context", ""), ipaddress.ip_address(x["ip"]))):
        identity = row.get("identity", {})
        context = row.get("context", "")
        keys = {(context, kind, value) for kind in ("serials", "engine") for value in identity.get(kind, [])}
        if chassis := hardware_chassis(identity):
            keys.add((context, "chassis", chassis))
        candidates = set().union(*(identity_index.get(key, ()) for key in keys)) if merge and row.get("snmp") else set()
        matches = [index for index in sorted(candidates) if
                   all(same_agent(row, other) for other in groups[index])]
        index = matches[0] if len(matches) == 1 else len(groups)
        if index == len(groups):
            groups.append([row])
        else:
            groups[index].append(row)
        if merge and row.get("snmp"):
            for key in keys:
                identity_index.setdefault(key, set()).add(index)
    # ICMP-only targets can be consolidated only if exactly one agent reports
    # ownership and they are absent from every other agent's local address table.
    if partitions is not None:
        samples = {row["ip"]: row for row in observations}
        groups = [[samples[ip] for ip in group] for group in partitions]
    elif merge:
        owners = {}
        for index, group in enumerate(groups):
            for row in group:
                for ip in row.get("addresses", ()) if row.get("snmp") else ():
                    if (row.get("context", ""), ip["address"]) not in virtual_addresses:
                        owners.setdefault((row.get("context", ""), ip["address"]), set()).add(index)
        for group in groups:
            if len(group) == 1 and not group[0].get("snmp"):
                row = group[0]
                matches = owners.get((row.get("context", ""), row["ip"]), ())
                if len(matches) == 1:
                    groups[next(iter(matches))].append(group.pop())
    devices = []
    for rows in groups:
        if not rows:
            continue
        rows.sort(key=lambda r: (not r.get("snmp"), not r.get("icmp"), ipaddress.ip_address(r["ip"])))
        representative = rows[0]
        context = representative.get("context", "")
        ips = {}
        for row in rows:
            for item in row.get("addresses", []):
                if address(item.get("address")):
                    entry = ips.setdefault(item["address"], {})
                    virtual = entry.get("virtual") or item.get("virtual")
                    entry.update(item)
                    if virtual:
                        entry["virtual"] = True
        for row in rows:
            ips.setdefault(row["ip"], {"address": row["ip"], "source": "probe"}).update(
                icmp=row.get("icmp", False), snmp=row.get("snmp", False))
        for value, item in ips.items():
            if (context, value) in virtual_addresses:
                item.update(virtual=True, selected=False)
        interfaces, neighbors = {}, {}
        for row in sorted(rows, key=lambda item: -sum(state == "read" for state in item.get("table_states", {}).values())):
            for interface in row.get("interfaces", []):
                previous = interfaces.setdefault(interface["if_index"], dict(interface))
                if previous.get("name") and interface.get("name") and port_key(previous["name"]) != port_key(interface["name"]):
                    if previous.get("name_from_description") and not interface.get("name_from_description"):
                        previous.update(name=interface["name"], name_from_description=False)
                    elif not previous.get("name_from_description") and not interface.get("name_from_description"):
                        previous["conflicting_index"] = True
                        continue
                previous.update({key: value for key, value in interface.items() if not previous.get(key) and value})
            for neighbor in row.get("neighbors", []):
                neighbor_identity = advertised_identity(neighbor)
                remote_identity = neighbor_identity if neighbor_identity and neighbor_identity[0] == 4 else (
                    neighbor_identity, tuple(sorted(neighbor.get("management_ips", []))))
                key = (port_key(neighbor.get("local_port")) or neighbor.get("local_if_index"),
                       port_key(neighbor.get("remote_port")),
                       remote_identity if neighbor_identity or neighbor.get("management_ips") else
                           neighbor.get("system_name") or stable_key(neighbor),
                       tuple(neighbor.get("record_index", [])) if not neighbor.get("local_port") or not neighbor.get("remote_port") else ())
                previous = neighbors.setdefault(key, {**neighbor, "records": []})
                records = [{**record, "source_ip": row["ip"]} for record in neighbor.get("records", [neighbor_record(neighbor)])]
                previous["records"].extend(records)
                for field in ("local_port_description", "port_description", "local_if_index"):
                    if previous.get(field) is None or previous.get(field) == "":
                        previous[field] = neighbor.get(field)
                previous["protocols"] = sorted(set(previous.get("protocols", []) + neighbor.get("protocols", [])))
                previous["management_ips"] = sorted(set(previous.get("management_ips", []) + neighbor.get("management_ips", [])))
        did = stable_key(["manual" if partitions is not None else context, sorted(r["ip"] for r in rows)])
        devices.append(dict(id=did, name=(representative.get("system", {}).get("sysName") or representative["ip"])[:255],
            primary_ip=representative["ip"], context=context, ips=sorted(ips.values(), key=lambda x: ipaddress.ip_address(x["address"])),
            identity=representative.get("identity", {}), members=[r["ip"] for r in rows],
            snmp=any(r.get("snmp") for r in rows), icmp=any(r.get("icmp") for r in rows), interfaces=list(interfaces.values()),
            snmp_state="working" if any(r.get("snmp") for r in rows) else "auth_error" if any(r.get("snmp_state") == "auth_error" for r in rows) else representative.get("snmp_state", "not_checked"),
            neighbors=list(neighbors.values()), vendor=representative.get("vendor", ""),
            model=representative.get("model", ""), system=representative.get("system", {}),
            confidence="manual" if partitions is not None else "confirmed" if len(rows) > 1 else "observed", type_id=None,
            profile=representative.get("profile"), selected=True))
    conflicts = {}
    for device in devices:
        if device["snmp"]:
            for kind, values in (("serial", device["identity"].get("serials", [])),
                                 ("hostname", [device["name"].casefold()])):
                for value in values:
                    conflicts.setdefault((device["context"], kind, value), set()).add(device["id"])
    for (_, kind, _), ids in conflicts.items():
        if len(ids) > 1:
            suggestions.append(dict(devices=sorted(ids), confidence="ambiguous", reason=f"shared-{kind}"))
    for (context, ip), ids in mark_address_ambiguity(devices).items():
        if len(ids) > 1:
            suggestions.append(dict(devices=sorted(ids), confidence="ambiguous",
                                    reason="shared-address", address=ip, context=context))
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
    return owners


def mac_key(value):
    mac = re.sub(r"[:-]|\.", "", clean_identifier(value)).removeprefix("0x")
    return mac if re.fullmatch(r"[0-9a-f]{12}", mac) else ""


def port_key(value):
    value = str(value or "").strip().lower().replace(" ", "")
    for full, short in (("twentyfivegige", "twe"), ("fortygigabitethernet", "fo"), ("hundredgige", "hu"),
                        ("hundredgigabitethernet", "hu"), ("100gigabitethernet", "hu"),
                        ("100ge", "hu"), ("40ge", "fo"), ("25ge", "twe"),
                        ("xgigabitethernet", "te"), ("tengigabitethernet", "te"),
                        ("gigabitethernet", "gi"), ("10gige", "te"), ("10ge", "te"), ("xge", "te"), ("xgi", "te"), ("ge", "gi"),
                        ("fastethernet", "fa"), ("ethernet", "eth"), ("port-channel", "po")):
        if value.startswith(full) and value[len(full):len(full) + 1].isdigit():
            return short + value[len(full):]
    return value


def interface_matches(interfaces, port, description=None, subtype=None, index=None):
    """Resolve the observed port against actual IF-MIB rows; keep ambiguity."""
    named = [row for row in interfaces if row.get("name") and not row.get("conflicting_index")]
    if index is not None:
        by_index = [row for row in named if row["if_index"] == index]
        if by_index:
            by_name = [row for row in named if port and port_key(row["name"]) == port_key(port)]
            if len(by_name) > 1:
                return by_name
            if by_name and by_name != by_index:
                return []
            if port and not by_name:
                hints = {port_key(port), port_key(description)} - {""}
                if not any(any(port_key(row.get(field)) in hints for field in ("name", "description", "alias"))
                           or subtype == 3 and mac_key(port) and mac_key(port) == mac_key(row.get("mac"))
                           for row in by_index):
                    return []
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
    return [row for row in named if any(port_key(row.get(field)) in hints for field in ("name", "description", "alias"))]


_PORT_SPEED_MBPS = {
    "fa": 100, "fe": 100,
    "gi": 1000, "ge": 1000, "gige": 1000,
    "2.5ge": 2500, "2.5gige": 2500, "5ge": 5000, "5gige": 5000,
    "te": 10000, "xe": 10000, "tengige": 10000,
    "twe": 25000, "twentyfivegigabitethernet": 25000,
    "fo": 40000, "fortygige": 40000,
    "50ge": 50000, "fiftygige": 50000, "fiftygigabitethernet": 50000,
    "hu": 100000,
    "200ge": 200000, "twohundredgige": 200000, "twohundredgigabitethernet": 200000,
    "400ge": 400000, "fourhundredgige": 400000, "fourhundredgigabitethernet": 400000,
    "800ge": 800000, "eighthundredgige": 800000, "eighthundredgigabitethernet": 800000,
}


def _port_name_speed(port):
    # Generic Ethernet/eth names and logical ports have no fixed capacity.
    if logical_interface(port) or aggregate_name(port):
        return None
    name = port_key(str(port or "").replace("-", ""))
    match = re.fullmatch(r"([a-z0-9.]+?)(\d+(?:[/:-]\d+)*)", name)
    speed = _PORT_SPEED_MBPS.get(match[1]) if match else None
    return speed * 1_000_000 if speed else None


def _valid_port_speed(value):
    # ifSpeed saturates at the maximum Gauge32 value on fast interfaces.
    if type(value) in (int, float) and 0 < value < float("inf") and value != 4294967295:
        return value
    return None


def discovered_link_capacity(link, devices):
    """Return capacity and its source for the resolved physical endpoints."""
    if link.get("kind") == "logical" or link.get("confidence") == "logical-aggregate":
        return None, None
    measured, inferred = [], []
    for side in ("source", "target"):
        name = link.get(side + "_interface")
        if not name or logical_interface(name) or aggregate_name(name):
            return None, None
        matches = interface_matches(devices.get(link.get(side), {}).get("interfaces", []), name)
        if any(is_aggregate(port) for port in matches):
            return None, None
        port = matches[0] if len(matches) == 1 else {}
        speed = _valid_port_speed(port.get("speed_bps"))
        if speed is None and (high_speed := _valid_port_speed(port.get("high_speed"))):
            speed = high_speed * 1_000_000
        speed = speed or _valid_port_speed(port.get("speed"))
        if speed:
            measured.append(speed)
        elif inferred_speed := _port_name_speed(name) or _port_name_speed(port.get("description")):
            inferred.append(inferred_speed)
    if measured:
        return min(measured), "snmp"
    if inferred:
        return min(inferred), "interface-name"
    return None, None


def local_interfaces(source, neighbor):
    return interface_matches(source["interfaces"], neighbor.get("local_port"), neighbor.get("local_port_description"),
                             neighbor.get("local_port_subtype"), neighbor.get("local_if_index"))


def neighbor_record(row):
    """Whitelist neighbor evidence for diagnostics; never serialize config."""
    return {key: row.get(key) for key in (
        "protocols", "record_index", "chassis_id", "chassis_type", "management_ips", "system_name",
        "local_port_id", "local_port_number", "local_port", "local_port_subtype", "local_if_index",
        "local_port_description", "remote_port", "port_type", "port_description")}


def advertised_identity(neighbor):
    """A typed LLDP identifier, distinct from an address or a system name."""
    if chassis := NeighborResolver.chassis(neighbor):
        return (4, chassis)
    subtype = neighbor.get("chassis_type")
    value = clean_identifier(neighbor.get("chassis_id"))
    if subtype in {1, 2, 3, 6, 7} and value:
        return (subtype, value)
    return None


def is_aggregate(interface):
    return interface.get("if_type") == 161 or (interface.get("lag") or {}).get("is_aggregate") or aggregate_name(interface.get("name"))


def aggregate_name(value):
    return bool(re.fullmatch(r"(?:po|eth-trunk|bridge-aggregation|bagg)\d+", port_key(value)))


def logical_interface(value):
    name = port_key(value)
    return bool(re.search(r"\.\d+$", name) or re.match(r"^(?:vlan-interface|vlanif|vlan|loopback|lo|tunnel|nve|vbdif)\d", name))


class NeighborResolver:
    def __init__(self, devices):
        self.devices = {d["id"]: d for d in devices}
        self.ips, self.macs, self.names, self.reverse = {}, {}, {}, {}
        self.advertised = {}
        self.lldp_local_ports = {}
        self.lldp_local_names = {}
        for device in devices:
            context, did = device["context"], device["id"]
            for ip in device["ips"]:
                if not ip.get("virtual") and not ip.get("ambiguous"):
                    self.ips.setdefault((context, ip["address"]), set()).add(did)
            macs = {hardware_chassis(device["identity"])}
            macs.update(hardware_chassis({"chassis": row.get("mac")}) for row in device["interfaces"])
            for mac in macs - {None}:
                self.macs.setdefault((context, mac), set()).add(did)
            for name in {device["name"], device.get("system", {}).get("sysName")} - {None, ""}:
                self.names.setdefault((context, name.strip().casefold()), set()).add(did)
            for row in device["neighbors"]:
                for record in row.get("records", [row]):
                    if record.get("local_port_subtype") == 5 and record.get("local_port_id") and record.get("local_port_number") is not None:
                        label, number = port_key(record["local_port_id"]), record["local_port_number"]
                        self.lldp_local_ports.setdefault((did, label), set()).add(number)
                        self.lldp_local_names.setdefault((did, number), set()).add(label)
                if identity := advertised_identity(row):
                    for ip in row.get("management_ips", []):
                        self.advertised.setdefault((context, ip), set()).add(identity)
                local, remote = port_key(row.get("local_port")), port_key(row.get("remote_port"))
                if local and remote:
                    self.reverse.setdefault((did, local, remote), []).append(row)

    @staticmethod
    def chassis(neighbor):
        return hardware_chassis(dict(chassis=neighbor.get("chassis_id"),
                                     chassis_type=neighbor.get("chassis_type", 4)))

    def candidates(self, source, neighbor):
        context = source["context"]
        addresses = set(neighbor.get("management_ips", []))
        if neighbor.get("chassis_type") == 5 and neighbor.get("chassis_id"):
            addresses.add(neighbor["chassis_id"])
        chassis = self.chassis(neighbor)
        if neighbor.get("chassis_type") == 4 and neighbor.get("chassis_id") and not chassis:
            return set(), "conflicting-identifiers"
        matches = set().union(*(self.ips.get((context, ip), ()) for ip in addresses))
        matches.update(self.macs.get((context, chassis), ()))
        # A self-observation with conflicting identifiers cannot be a physical link.
        if source["id"] in matches:
            return set(), "conflicting-identifiers"
        if len(matches) > 1:
            return matches, "ambiguous-neighbor"
        for ip in addresses:
            claims = self.advertised.get((context, ip), ())
            if len(claims) > 1:
                # Different LLDP identifier subtypes can describe one device.
                # Repeated contradictory values of the same subtype cannot.
                conflicting = len({subtype for subtype, _ in claims}) < len(claims)
                verified = bool(chassis and matches and matches == self.macs.get((context, chassis)))
                if conflicting or not verified:
                    return set(), "conflicting-identifiers"
        if len(matches) == 1 and chassis:
            target = self.devices[next(iter(matches))]
            known = hardware_chassis(target["identity"])
            if known and known != chassis and target["id"] not in self.macs.get((context, chassis), ()):
                return set(), "conflicting-identifiers"
        return matches, None

    def suggestions(self, source, neighbor):
        name = (neighbor.get("system_name") or "").strip().casefold()
        return self.names.get((source["context"], name), set()) - {source["id"]}

    def reciprocal(self, source, neighbor, target):
        if not neighbor.get("local_port") or not neighbor.get("remote_port"):
            return False
        key = (target["id"], port_key(neighbor["remote_port"]), port_key(neighbor["local_port"]))
        for row in self.reverse.get(key, ()):
            candidates, reason = self.candidates(target, row)
            if reason:
                continue
            if candidates == {source["id"]} or (not candidates and self.suggestions(target, row) == {source["id"]}):
                return True
        return False

    def advertised_local_port(self, source, neighbor):
        # The local LLDP table explicitly advertises an interfaceName (5).
        # This evidence can survive an unavailable IF-MIB; it is not an ifIndex.
        name = neighbor.get("local_port_id")
        return bool(not source["interfaces"] and name and neighbor.get("local_port_subtype") == 5
            and neighbor.get("local_if_index") is None and neighbor.get("local_port_number") is not None
            and port_key(name) == port_key(neighbor.get("local_port"))
            and self.lldp_local_ports.get((source["id"], port_key(name))) == {neighbor["local_port_number"]}
            and self.lldp_local_names.get((source["id"], neighbor["local_port_number"])) == {port_key(name)})

    def resolve(self, source, neighbor, *, explicit=None, existing=()):
        candidates, reason = self.candidates(source, neighbor)
        if explicit in self.devices and explicit != source["id"] and not reason:
            candidates.add(explicit)
        suggestions = candidates or self.suggestions(source, neighbor)
        if not candidates and not reason and len(suggestions) == 1:
            target = self.devices[next(iter(suggestions))]
            local = port_key(neighbor.get("local_port"))
            remote = port_key(neighbor.get("remote_port"))
            chassis, known = self.chassis(neighbor), hardware_chassis(target["identity"])
            compatible = not chassis or not known or chassis == known
            if compatible and (self.reciprocal(source, neighbor, target) or (
                not neighbor.get("management_ips") and local and remote and
                any(did == target["id"] and (a, b) in {(local, remote), (remote, local)}
                    for did, a, b in existing)
            )):
                candidates = suggestions
        target = self.devices[next(iter(candidates))] if len(candidates) == 1 else None
        local = neighbor.get("local_port", "")
        remote = neighbor.get("remote_port", "")
        if target is None:
            return None, local, remote, "incomplete", reason or (
                "ambiguous-neighbor" if len(suggestions) > 1 else
                "insufficient-identity" if suggestions else "neighbor-not-found"), suggestions
        local_ports = local_interfaces(source, neighbor)
        remote_ports = interface_matches(target["interfaces"], remote, neighbor.get("port_description"),
                                         neighbor.get("port_type"))
        if len(local_ports) == 1:
            local = local_ports[0]["name"]
        if len(remote_ports) == 1:
            remote = remote_ports[0]["name"]
        reciprocal = self.reciprocal(source, neighbor, target)
        # ICMP-only endpoints may already exist before add_lldp_neighbors runs.
        # A unique typed LLDP identity and a matching, nonvirtual management
        # address are sufficient evidence when no remote inventory was obtained.
        remote_advertised = (not target["interfaces"] and
            (target.get("lldp_only") or target["identity"].get("lldp_only") or
             (target.get("snmp") is False or target["identity"].get("snmp_observed") is False)
             and advertised_identity(neighbor) and any(
                 self.ips.get((source["context"], ip)) == {target["id"]}
                 for ip in neighbor.get("management_ips", []))))
        if remote_advertised and neighbor.get("port_type") in {3, 4}:
            # MAC/network port IDs identify a port, but are not interface names.
            remote_advertised = False
        if any(is_aggregate(p) for p in local_ports + remote_ports) or aggregate_name(local) or aggregate_name(remote):
            confidence, reason = "logical-aggregate", "aggregate-members-unconfirmed"
        elif not local or len(local) > 32 or not (len(local_ports) == 1 or self.advertised_local_port(source, neighbor)
                                                 or reciprocal and not source["interfaces"]):
            confidence, reason = "incomplete", "local-interface-ambiguous" if len(local_ports) > 1 else "local-interface-not-found"
        elif not remote or len(remote) > 32 or not (len(remote_ports) == 1 or remote_advertised
                                                      or reciprocal and not target["interfaces"]):
            confidence, reason = "incomplete", "remote-interface-ambiguous" if len(remote_ports) > 1 else "remote-interface-not-found"
        elif target["identity"].get("neighbor_address_only") and not reciprocal:
            confidence, reason = "incomplete", "insufficient-identity"
        else:
            confidence, reason = "unidirectional", None
        return target, local, remote, confidence, reason, suggestions


def add_lldp_neighbors(devices, limit):
    """Include directly observed neighbors without probing them over the network."""
    known_chassis = {(row["context"], hardware_chassis(row["identity"])) for row in devices}
    known_chassis.update((row["context"], mac) for row in devices for interface in row["interfaces"]
                         if (mac := hardware_chassis({"chassis": interface.get("mac")})))
    known_ips = {(row["context"], ip["address"]) for row in devices for ip in row["ips"]}
    observations, claimed_ips = {}, {}
    for row in devices:
        context = row["context"]
        for neighbor in row["neighbors"]:
            if not {"LLDP", "CDP"}.intersection(neighbor.get("protocols", [])):
                continue
            chassis = hardware_chassis(dict(chassis=neighbor.get("chassis_id"), chassis_type=neighbor.get("chassis_type", 4)))
            ips = {ip for value in neighbor.get("management_ips", []) if (ip := address(value))}
            subtype = neighbor.get("chassis_type")
            if subtype == 5 and (chassis_ip := address(neighbor.get("chassis_id"))):
                ips.add(chassis_ip)
            address_only = False
            if not chassis:
                opaque = clean_identifier(neighbor.get("chassis_id"))
                # Keep advertised endpoints even when port matching fails. A
                # missing chassis is only a candidate, never hardware evidence.
                if subtype == 4 or len(ips) != 1:
                    continue
                address_only = not opaque or subtype not in {1, 2, 3, 6, 7}
                chassis = "opaque:" + stable_key([subtype, opaque, sorted(ips),
                    clean_identifier(neighbor.get("system_name")) if address_only else ""])
            if (context, chassis) in known_chassis:
                continue
            if any((context, ip) in known_ips for ip in ips):
                continue
            item = observations.setdefault((context, chassis), dict(ips=set(), names=set(), descriptions=set(),
                chassis_id=neighbor.get("chassis_id"), chassis_type=neighbor.get("chassis_type", 4),
                address_only=address_only, protocols=set()))
            item["ips"].update(ips)
            item["protocols"].update(neighbor.get("protocols", []))
            if neighbor.get("system_name"):
                item["names"].add(neighbor["system_name"])
            if neighbor.get("system_description"):
                item["descriptions"].add(neighbor["system_description"])
            for ip in ips:
                claimed_ips.setdefault((context, ip), set()).add(chassis)
    # A CDP-only address hint must not take an address away from an endpoint
    # independently identified by LLDP. Keep conflicting hardware claims intact.
    for (context, chassis), item in list(observations.items()):
        if item["address_only"] and any(
            other != chassis and not observations[context, other]["address_only"]
            for ip in item["ips"] for other in claimed_ips[context, ip]
        ):
            del observations[context, chassis]
            for ip in item["ips"]:
                claimed_ips[context, ip].discard(chassis)
    remaining = max(0, limit - len(devices))
    for (context, chassis), item in sorted(observations.items())[:remaining]:
        mac_label = item["chassis_id"] if chassis.startswith("opaque:") else ":".join(chassis[i:i + 2] for i in range(0, 12, 2))
        safe_ips = sorted(ip for ip in item["ips"] if len(claimed_ips[context, ip]) == 1)
        if chassis.startswith("opaque:") and not safe_ips:
            continue
        primary = safe_ips[0] if safe_ips else ""
        name = next(iter(item["names"])) if len(item["names"]) == 1 else primary or f"LLDP {mac_label}"
        description = next(iter(item["descriptions"])) if len(item["descriptions"]) == 1 else ""
        devices.append(dict(id=stable_key([context, "lldp", chassis]), context=context,
            identity=dict(context=context, chassis=mac_label, chassis_type=item["chassis_type"], lldp_only=True,
                          neighbor_address_only=item["address_only"]),
            name=name[:255], primary_ip=primary, ips=[dict(address=ip, source="/".join(sorted(item["protocols"]))) for ip in safe_ips],
            members=[], snmp=False, snmp_state="not_checked", icmp=False, lldp_only=True, interfaces=[], neighbors=[],
            vendor="", model="", system=dict(sysDescr=description), confidence="observed", type_id=None, selected=True))
    return devices


def resolve_links(devices):
    resolver = NeighborResolver(devices)
    links, unresolved = {}, []
    confirmed_directions = {}
    for source in devices:
        for neighbor in source["neighbors"]:
            target, local, remote, confidence, reason, suggestions = resolver.resolve(source, neighbor)
            records = neighbor.get("records", [neighbor_record(neighbor)])
            local_matches = local_interfaces(source, neighbor)
            remote_matches = interface_matches(target["interfaces"], neighbor.get("remote_port"),
                neighbor.get("port_description"), neighbor.get("port_type")) if target else []
            evidence = [dict(record, source=source["id"], source_ip=record.get("source_ip") or source.get("primary_ip"),
                target=target["id"] if target else None, resolved_local_port=local, resolved_remote_port=remote,
                local_matches=[dict(if_index=p["if_index"], name=p["name"]) for p in local_matches],
                remote_matches=[dict(if_index=p["if_index"], name=p["name"]) for p in remote_matches],
                local_port_evidence="IF-MIB" if len(local_matches) == 1 else "LLDP-local-name" if resolver.advertised_local_port(source, neighbor) else None,
                remote_port_evidence="IF-MIB" if len(remote_matches) == 1 else
                    "LLDP/CDP" if target and confidence == "unidirectional" else None,
                confidence=confidence, reason=reason) for record in records]
            if target is None:
                unresolved.append(dict(source=source["id"], observation=neighbor, reason=reason,
                                       candidates=sorted(suggestions), evidence=evidence))
                continue
            endpoints = sorted([(source["id"], port_key(local)), (target["id"], port_key(remote))])
            key = stable_key(endpoints)
            link = links.setdefault(key, dict(id=key, source=source["id"], target=target["id"],
                source_interface=local, target_interface=remote, confidence="incomplete",
                reason=reason, protocols=[], evidence=[], selected=False))
            link["kind"] = "logical" if logical_interface(local) or logical_interface(remote) or confidence == "logical-aggregate" else "physical"
            link["evidence"].extend(evidence)
            link["protocols"] = sorted(set(link["protocols"] + neighbor.get("protocols", [])))
            if confidence == "unidirectional":
                confirmed_directions.setdefault(key, set()).add(source["id"])
            elif confidence == "logical-aggregate":
                link.update(confidence=confidence, reason=reason)
    for key, directions in confirmed_directions.items():
        link = links[key]
        if link["confidence"] != "logical-aggregate":
            link.update(confidence="bidirectional" if len(directions) == 2 else "unidirectional",
                        selected=link["kind"] == "physical",
                        reason="logical-interface-opt-in" if link["kind"] == "logical" else None)
    return sorted(links.values(), key=lambda link: link["id"]), unresolved
