"""Bounded address probes through LinkVision's existing read-only SNMP client."""
import asyncio
import ipaddress
import time
from collections import Counter
from types import SimpleNamespace

from services import snmp_discovery, snmp_interfaces
from services.snmp_client import SYSTEM_OIDS, PollSession, SnmpRequestError, SnmpWalkError, request
from services.network_identity import address, clean_identifier
from services.windows_icmp import WindowsIcmpError

ENTITY = "1.3.6.1.2.1.47.1.1.1.1"
IP_ADDRESS = "1.3.6.1.2.1.4.34.1"
LEGACY_IP = "1.3.6.1.2.1.4.20.1"
CHASSIS_TYPE = "1.0.8802.1.1.2.1.3.1.0"
CHASSIS = "1.0.8802.1.1.2.1.3.2.0"
ENGINE = "1.3.6.1.6.3.10.2.1.1.0"
IF_TABLE = "1.3.6.1.2.1.2.2.1"
IFX_TABLE = "1.3.6.1.2.1.31.1.1.1"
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
            if_type=interface.get("if_type"), source="IP-MIB", virtual=snmp_discovery.number(cols.get(4)) in {2, 3}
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


def parse_discovery_interfaces(values):
    rows = snmp_interfaces.parse_inventory(values, require_if_index=False)
    labels = Counter(row.get("name") or row.get("description") for row in rows)
    for row in rows:
        description = row.get("description")
        # Older agents may lack ifName. A unique ifDescr is readable inventory
        # and can be verified against LLDP/CDP without inventing a port name.
        if not row.get("name") and description and labels[description] == 1:
            row["name"] = description
            row["name_from_description"] = True
    return rows


def probe_config(config, target, options, gate):
    overrides = options.get("_snmp_overrides")
    return {**config, "target": target, "_request_gate": gate.wait, **{
        key: options["snmp_" + key] if overrides is None or "snmp_" + key in overrides
        else config.get(key, options["snmp_" + key]) for key in ("timeout", "retries")
    }}


async def collect(ip, profiles, options, gate, icmp_semaphore, snmp_semaphore):
    row = dict(ip=ip, icmp=False, snmp=False, interfaces=[], addresses=[], neighbors=[], errors=[],
               context="", identity={}, discovered_at=time.time(), attempts=0,
               snmp_state="not_checked" if options["snmp"] else "disabled")
    if options["icmp"]:
        from services.monitor import ping_host, _ping_host_subprocess
        async with icmp_semaphore:
            # The executor is supplied by the job and bounded to the ICMP limit.
            samples, attempts = [], 0
            for _ in range(options["icmp_attempts"]):
                await gate.wait()
                try:
                    values, count = await asyncio.to_thread(ping_host, ip, 1, options["icmp_timeout"])
                except (WindowsIcmpError, OSError):
                    values, count = await asyncio.to_thread(_ping_host_subprocess, ip, 1, options["icmp_timeout"])
                    if not values:
                        row["errors"].append("icmp-probe-unavailable")
                samples.extend(values)
                attempts += count
        row.update(icmp=bool(samples), attempts=attempts, response_ms=min(samples) if samples else None)
        if options.get("_on_icmp"):
            options["_on_icmp"](row)
    if not options["snmp"] or options["icmp"] and not row["icmp"] and not options["snmp_without_icmp"]:
        return row
    async with snmp_semaphore:
        for scope, config in profiles:
            if config.get("_addresses") and ip not in config["_addresses"]:
                continue
            if row["snmp_state"] != "auth_error":
                row["snmp_state"] = "unavailable"
            config = probe_config(config, ip, options, gate)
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
                        snmp_state="working",
                        profile_revision=config.get("_profile_revision"),
                        system={key: snmp_discovery.text(system.get(oid)) for key, oid in SYSTEM_OIDS.items()})
                    try:
                        identity = await read([ENGINE, CHASSIS_TYPE, CHASSIS], raw=True)
                    except (ValueError, OSError):
                        row["errors"].append("chassis-identity-unavailable")
                        identity = {}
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
            except (ValueError, OSError) as error:
                if isinstance(error, SnmpRequestError) and any(marker in error.reason.lower()
                    for marker in ("unauthor", "wrongdigest", "unknownuser", "authentication", "agent_status_16")):
                    row["snmp_state"] = "auth_error"
                row["errors"].append("identification-incomplete")
                if row["snmp"]:
                    return row
            finally:
                session.close()
    return row


def inventory_tables(options):
    return {"IF-MIB", "IF-X"} | {table for table, option in (
        ("LLDP", "lldp"), ("CDP", "cdp"), ("addresses", "additional_ips")) if options[option]}


def table_error(error):
    reason = error.reason.lower() if isinstance(error, SnmpRequestError) else ""
    if "timeout" in reason or "timedout" in reason:
        return "timeout"
    if reason in {"agent_status_6", "agent_status_16", "notintimewindow"} or any(
        word in reason for word in ("access", "author", "wrongdigest", "unknownuser", "authentication")
    ):
        return "access-denied"
    return "unavailable"


async def enrich(row, config, options, gate):
    wanted = options.get("_inventory_tables", inventory_tables(options))
    states = row["table_states"] = dict.fromkeys(sorted(wanted), "interrupted")
    config = {**probe_config(config, row["ip"], options, gate), "_walk_repetitions": 30}
    session = PollSession()
    async def read(prefix, raw=False, failures=None, repetitions=None):
        try:
            read_config = {**config, "_walk_repetitions": repetitions} if repetitions else config
            return await request(read_config, [prefix], operation="walk", raw=raw)
        except SnmpWalkError as error:
            if failures is not None:
                failures.append(table_error(error))
            return error.partial_values
        except (ValueError, OSError) as error:
            if failures is not None:
                failures.append(table_error(error))
            return {}
    def finish(table, data, failures):
        state = ("partial" if data else failures[0]) if failures else "read" if data else "empty-or-hidden"
        states[table] = state
        if failures:
            row["errors"].append(f"table-{state}:{table}")
    with session.activate():
        try:
            # Collect evidence before optional inventory. Keep each successful
            # stage available even if a later walk reaches the agent deadline.
            lldp, cdp = {}, {}
            if "LLDP" in wanted:
                failures = []
                try:
                    lldp = await snmp_discovery.read_lldp(config, request,
                        on_error=lambda error: failures.append(table_error(error)), include_optional=False,
                        on_values=lambda values: row.update(neighbors=snmp_discovery.parse_lldp(values, [])),
                        targeted_local=True)
                except SnmpWalkError as error:
                    lldp = error.partial_values
                    failures.append(table_error(error))
                except (ValueError, OSError) as error:
                    failures.append(table_error(error))
                row["neighbors"] = snmp_discovery.parse_lldp(lldp, [])
                finish("LLDP", row["neighbors"], failures)
                if states["LLDP"] == "read" and any(
                    not neighbor.get("local_port") or not neighbor.get("remote_port") or not neighbor.get("chassis_id")
                    for neighbor in row["neighbors"]
                ):
                    states["LLDP"] = "partial"
                    row["errors"].append("table-partial:LLDP")
            # A full IF-MIB walk includes counters for every port and may use
            # the entire device budget. Persist port identity first, before
            # CDP or optional inventory, so cancellation retains usable LLDP.
            values = {}
            for table, prefix in (("IF-X", IFX_TABLE + ".1"), ("IF-MIB", IF_TABLE + ".2")):
                if table in wanted:
                    failures = []
                    values.update(await read(prefix, failures=failures, repetitions=10))
                    row["interfaces"] = parse_discovery_interfaces(values)
                    for failure in failures:
                        row["errors"].append(f"table-{failure}:{table}-identity")
            if "CDP" in wanted:
                failures = []
                cdp = await read(snmp_discovery.CDP, True, failures)
                row["neighbors"] = snmp_discovery.deduplicate(row["neighbors"] + snmp_discovery.parse_cdp(cdp, []))
                finish("CDP", cdp, failures)
            if options.get("build_links"):
                # Read capacity columns before the much larger counter tables.
                for table, prefix in (("IF-X", IFX_TABLE + ".15"), ("IF-MIB", IF_TABLE + ".5")):
                    if table in wanted:
                        values.update(await read(prefix, repetitions=10))
                        row["interfaces"] = parse_discovery_interfaces(values)
            for table, oid in (("IF-MIB", IF_TABLE), ("IF-X", IFX_TABLE)):
                if table not in wanted:
                    continue
                failures = []
                part = await read(oid, failures=failures)
                values.update(part)
                row["interfaces"] = parse_discovery_interfaces(values)
                finish(table, part, failures)
            known_interfaces = {item["if_index"]: item for item in options.get("_known_interfaces", [])}
            for item in row["interfaces"]:
                if item.get("name"):
                    known_interfaces[item["if_index"]] = item
            adapters = [SimpleNamespace(id=i["if_index"], if_index=i["if_index"], name=i.get("name", ""),
                description=i.get("description", ""), mac=i.get("mac", "")) for i in known_interfaces.values()]
            row["neighbors"] = snmp_discovery.deduplicate(
                snmp_discovery.parse_lldp(lldp, adapters) + snmp_discovery.parse_cdp(cdp, adapters))
            if "addresses" in wanted:
                failures = []
                ips = await read(IP_ADDRESS, failures=failures)
                if not ips:
                    ips = await read(LEGACY_IP, failures=failures)
                row["addresses"] = parse_addresses(ips, row["interfaces"])
                finish("addresses", row["addresses"], failures)
            if "LLDP" in wanted:
                # Descriptive text is useful for LLDP-only inventory, but must
                # not prevent saving the port identities required for links.
                lldp.update(await read(snmp_discovery.LLDP + ".1.4.1.1.10", raw=True, repetitions=2))
                row["neighbors"] = snmp_discovery.deduplicate(
                    snmp_discovery.parse_lldp(lldp, adapters) + snmp_discovery.parse_cdp(cdp, adapters))
            if "_inventory_tables" in options:
                return row
            from services import snmp_lag
            lag = {}
            for prefix in (snmp_lag.AGGREGATE, snmp_lag.ATTACHED, snmp_lag.STACK):
                lag.update(await read(prefix))
            row["interfaces"] = snmp_lag.attach_inventory(row["interfaces"], lag, False)
            hardware = parse_hardware(await read(ENTITY))
            row["model"] = hardware["model"] or row.get("model", "")
            row["vendor"] = hardware["vendor"] or row.get("vendor", "")
            if hardware["chassis"]:
                row["identity"]["chassis_members"] = hardware["chassis"]
        finally:
            session.close()
    return row
