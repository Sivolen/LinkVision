"""Bounded address probes through LinkVision's existing read-only SNMP client."""
import asyncio
import ipaddress
import time
from types import SimpleNamespace

from services import snmp_discovery, snmp_interfaces
from services.snmp_client import SYSTEM_OIDS, PollSession, request
from services.network_identity import address, clean_identifier

ENTITY = "1.3.6.1.2.1.47.1.1.1.1"
IP_ADDRESS = "1.3.6.1.2.1.4.34.1"
LEGACY_IP = "1.3.6.1.2.1.4.20.1"
CHASSIS_TYPE = "1.0.8802.1.1.2.1.3.1.0"
CHASSIS = "1.0.8802.1.1.2.1.3.2.0"
ENGINE = "1.3.6.1.6.3.10.2.1.1.0"
VENDORS = {"2011": "Huawei", "9": "Cisco", "11": "HPE", "14823": "Aruba",
           "14988": "MikroTik", "2636": "Juniper", "25506": "H3C",
           "1916": "Extreme Networks", "35265": "Eltex", "171": "D-Link",
           "11863": "TP-Link", "12356": "Fortinet"}


def parse_hardware(values):
    rows = snmp_discovery.table(values, ENTITY, 1)
    chassis = [row for row in rows.values() if snmp_discovery.number(row.get(5)) == 3]
    serials = sorted({clean_identifier(snmp_discovery.text(row.get(11))) for row in chassis}
                     - {""})
    return dict(serials=serials,
                model=next((snmp_discovery.text(row.get(13)) for row in chassis if row.get(13)), ""),
                vendor=next((snmp_discovery.text(row.get(12)) for row in chassis if row.get(12)), ""),
                chassis=[dict(serial=snmp_discovery.text(row.get(11)), name=snmp_discovery.text(row.get(7)),
                              contained_in=snmp_discovery.number(row.get(4)), model=snmp_discovery.text(row.get(13)))
                         for row in chassis])


def parse_addresses(values, interfaces):
    by_index = {i["if_index"]: i for i in interfaces}
    result = {}
    prefix = IP_ADDRESS + "."
    rows = {}
    for oid, value in values.items():
        if oid.startswith(prefix):
            parts = oid[len(prefix):].split(".")
            if len(parts) == 7 and all(p.isdigit() for p in parts) and parts[1:3] == ["1", "4"]:
                column = int(parts[0])
                ip = address(".".join(parts[3:]))
                if ip:
                    rows.setdefault(ip, {})[column] = value
    for ip, cols in rows.items():
        index = snmp_discovery.number(cols.get(3))
        interface = by_index.get(index, {})
        result[ip] = dict(address=ip, if_index=index, interface=interface.get("name", ""),
            if_type=interface.get("if_type"), source="IP-MIB", virtual=snmp_discovery.number(cols.get(4)) != 1
                or snmp_discovery.number(cols.get(7)) in {3, 7},
            status=snmp_discovery.number(cols.get(7)))
        pointer = snmp_discovery.text(cols.get(5))
        if pointer.startswith("1.3.6.1.2.1.4.32.1."):
            length = snmp_discovery.number(pointer.rsplit(".", 1)[-1])
            if length is not None and 0 <= length <= 32:
                result[ip]["prefix_length"] = length
    legacy = snmp_discovery.table(values, LEGACY_IP, 4)
    for indices, cols in legacy.items():
        ip = address(".".join(map(str, indices)))
        if not ip or ip in result:
            continue
        index = snmp_discovery.number(cols.get(2))
        interface = by_index.get(index, {})
        result[ip] = dict(address=ip, if_index=index, interface=interface.get("name", ""),
            mask=snmp_discovery.text(cols.get(3)), source="ipAddrTable",
            virtual=any(marker in interface.get("name", "").lower() for marker in ("vrrp", "anycast", "hsrp")))
        try:
            result[ip]["prefix_length"] = ipaddress.ip_network("0.0.0.0/" + result[ip]["mask"]).prefixlen
        except ValueError:
            pass
    return sorted(result.values(), key=lambda row: ipaddress.ip_address(row["address"]))


class RequestLimiter:
    def __init__(self, rate):
        self.interval, self.next = 1 / rate, 0
        self.lock = asyncio.Lock()

    async def wait(self):
        async with self.lock:
            delay = self.next - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            self.next = time.monotonic() + self.interval


async def collect(ip, profiles, options, gate, icmp_semaphore, snmp_semaphore):
    row = dict(ip=ip, icmp=False, snmp=False, interfaces=[], addresses=[], neighbors=[], errors=[],
               context="", identity={}, discovered_at=time.time(), attempts=0)
    if options["icmp"]:
        from services.monitor import ping_host
        async with icmp_semaphore:
            # The executor is supplied by the job and bounded to the ICMP limit.
            samples, attempts = [], 0
            for _ in range(options["icmp_attempts"]):
                await gate.wait()
                values, count = await asyncio.to_thread(ping_host, ip, 1, options["icmp_timeout"])
                samples.extend(values)
                attempts += count
        row.update(icmp=bool(samples), attempts=attempts, response_ms=min(samples) if samples else None)
    if not options["snmp"] or not row["icmp"] and not options["snmp_without_icmp"]:
        return row
    async with snmp_semaphore:
        for scope, config in profiles:
            if config.get("_addresses") and ip not in config["_addresses"]:
                continue
            config = {**config, "target": ip, "timeout": options["snmp_timeout"], "retries": options["snmp_retries"], "_request_gate": gate.wait}
            if not any(ipaddress.ip_address(ip) in ipaddress.ip_network(net) for net in config["allowed_networks"]):
                continue
            session = PollSession()
            async def read(oids, operation="get", raw=False):
                return await request(config, oids, operation=operation, raw=raw)
            try:
                with session.activate():
                    system = await read(list(SYSTEM_OIDS.values()))
                    if not any(system.get(oid) for oid in SYSTEM_OIDS.values()):
                        continue
                    row.update(snmp=True, profile=scope, context=config["context_name"],
                        system={key: snmp_discovery.text(system.get(oid)) for key, oid in SYSTEM_OIDS.items()})
                    identity = await read([ENGINE, CHASSIS_TYPE, CHASSIS], raw=True)
                    engine = identity.get(ENGINE)
                    engine = engine.hex() if isinstance(engine, bytes) else clean_identifier(engine)
                    local_id = snmp_discovery.identifier(identity.get(CHASSIS), snmp_discovery.number(identity.get(CHASSIS_TYPE)), 4)
                    try:
                        # Identification needs chassis class + serial, not a
                        # repeated complete ENTITY inventory through every alias.
                        hardware_values = await read([ENTITY + ".5"], "walk")
                        hardware_values.update(await read([ENTITY + ".11"], "walk"))
                    except ValueError:
                        row["errors"].append("ENTITY-MIB-unavailable")
                        hardware_values = {}
                    hardware = parse_hardware(hardware_values)
                    row["identity"] = dict(serials=hardware["serials"], engine=[engine] if engine else [],
                        chassis=clean_identifier(local_id), chassis_type=snmp_discovery.number(identity.get(CHASSIS_TYPE)),
                        context=row["context"], chassis_members=hardware["chassis"])
                    row["model"] = hardware["model"]
                    enterprise = row["system"].get("sysObjectID", "").split(".")
                    row["vendor"] = hardware["vendor"] or (VENDORS.get(enterprise[6], "") if len(enterprise) > 6 else "")
                    # Expensive IF-MIB/LLDP collection happens once per confirmed
                    # identity in the next phase, not on every responding address.
                    return row
            except (ValueError, OSError):
                row["errors"].append("identification-incomplete")
                if row["snmp"]:
                    return row
            finally:
                session.close()
    return row


async def enrich(row, config, options, gate):
    config = {**config, "target": row["ip"], "timeout": options["snmp_timeout"], "retries": options["snmp_retries"], "_request_gate": gate.wait}
    values = {}
    session = PollSession()
    async def read(prefix, raw=False):
        try:
            return await request(config, [prefix], operation="walk", raw=raw)
        except ValueError:
            row["errors"].append("table-unavailable:" + prefix)
            return {}
    with session.activate():
        try:
            # collect() already queried the chassis columns needed for identity
            # resolution.  Repeating a full ENTITY-MIB walk for every device
            # makes a 100-device scan needlessly slow and often exhausts the
            # global discovery deadline.  Only fall back to the full walk when
            # the identification phase did not provide chassis data.
            if row.get("identity", {}).get("chassis_members"):
                hardware = dict(model=row.get("model", ""), vendor=row.get("vendor", ""),
                                chassis=row["identity"].get("chassis_members", []))
            else:
                hardware = parse_hardware(await read(ENTITY))
            row["model"] = hardware["model"] or row.get("model", "")
            row["vendor"] = hardware["vendor"] or row.get("vendor", "")
            row["identity"]["chassis_members"] = hardware["chassis"]
            # Existing IF-MIB parser + LAG decoder are shared with inventory.
            values.update(await read("1.3.6.1.2.1.2.2.1"))
            values.update(await read("1.3.6.1.2.1.31.1.1.1"))
            from services import snmp_lag
            lag = {}
            for prefix in (snmp_lag.AGGREGATE, snmp_lag.ATTACHED, snmp_lag.STACK):
                lag.update(await read(prefix))
            row["interfaces"] = snmp_lag.attach_inventory(snmp_interfaces.parse_inventory(values), lag, False)
            if options["additional_ips"]:
                ips = await read(IP_ADDRESS)
                if not ips:
                    ips = await read(LEGACY_IP)
                row["addresses"] = parse_addresses(ips, row["interfaces"])
            adapters = [SimpleNamespace(id=i["if_index"], if_index=i["if_index"], name=i.get("name", ""),
                description=i.get("description", ""), mac=i.get("mac", "")) for i in row["interfaces"]]
            neighbors = []
            if options["lldp"]:
                values = {}
                for prefix in ("1.0.8802.1.1.2.1.3.7.1", "1.0.8802.1.1.2.1.4.1.1", "1.0.8802.1.1.2.1.4.2.1"):
                    values.update(await read(prefix, True))
                neighbors += snmp_discovery.parse_lldp(values, adapters)
            if options["cdp"]:
                neighbors += snmp_discovery.parse_cdp(await read(snmp_discovery.CDP, True), adapters)
            row["neighbors"] = snmp_discovery.deduplicate(neighbors)
        finally:
            session.close()
    return row
