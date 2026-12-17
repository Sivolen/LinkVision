"""Durable network jobs dispatched by the existing SNMP host leader."""
import asyncio
import copy
import ipaddress
import math
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4
from sqlalchemy.orm import selectinload

from models import Device, DeviceIP, Link, Group, MapShape, Map, NetworkDiscoveryJob, NetworkDeviceIdentity, SnmpConfiguration, DeviceType, User, db
from services import snmp_configuration, snmp_jobs
from services.network_identity import add_lldp_neighbors, consolidate, conflicting_identity, hardware_chassis, normalize_scope, resolve_links, strong_match, stable_key, port_key
from services.network_scan import RequestLimiter, collect, enrich
from services.notifications import emit_background

ACTIVE = {"queued", "running", "cancelling"}
DEFAULTS = dict(icmp=True, snmp=True, snmp_without_icmp=True, additional_ips=True, merge=True,
    lldp=True, cdp=True, recursive=False, include_icmp=True, auto_type=True, build_links=True,
    layout=True, monitoring=False, icmp_timeout=1, icmp_attempts=1, snmp_timeout=2, snmp_retries=0,
    workers=8, depth=2, max_devices=1000, duration=600, rate=20)
BOUNDS = dict(icmp_timeout=(0.1, 5), icmp_attempts=(1, 3), snmp_timeout=(0.1, 10), snmp_retries=(0, 2),
    workers=(1, 16), depth=(0, 5), max_devices=(1, 1000), duration=(5, 1800), rate=(1, 100))


def validate_settings(data):
    if not isinstance(data, dict) or set(data) - {"scope", "exclusions", "profiles", "profile_ranges", "options", "preferred_scope"}:
        raise ValueError("Invalid discovery settings")
    targets = normalize_scope(data.get("scope", []), data.get("exclusions", []))
    if not targets:
        raise ValueError("Scope is empty")
    options = dict(DEFAULTS)
    incoming = data.get("options", {})
    if not isinstance(incoming, dict) or set(incoming) - options.keys():
        raise ValueError("Invalid discovery options")
    for key, value in incoming.items():
        if key in BOUNDS:
            lo, hi = BOUNDS[key]
            if type(value) not in (int, float) or not math.isfinite(value) or not lo <= value <= hi:
                raise ValueError("Invalid limit: " + key)
            if key not in {"icmp_timeout", "snmp_timeout"} and type(value) is not int:
                raise ValueError("Expected an integer limit: " + key)
        elif type(value) is not bool:
            raise ValueError("Invalid boolean: " + key)
        options[key] = value
    if not options["icmp"] and not options["snmp"]:
        raise ValueError("Enable ICMP or SNMP")
    profiles = data.get("profiles", ["global"])
    if not isinstance(profiles, list) or len(profiles) > 8 or options["snmp"] and not profiles or any(
        not isinstance(p, str) or len(p) > 64 or p != "global" and not (
            p.startswith("device:") and p[7:].isdigit() or p.startswith("discovery:") and len(p) > 10) for p in profiles
    ):
        raise ValueError("Choose up to eight configured profiles")
    preferred = normalize_scope(data.get("preferred_scope", [])) if data.get("preferred_scope") else []
    bindings = data.get("profile_ranges", {})
    if not isinstance(bindings, dict) or set(bindings) - set(profiles):
        raise ValueError("Invalid profile ranges")
    bindings = {key: sorted(set(normalize_scope(value)) & set(targets)) for key, value in bindings.items() if value}
    if any(not value for value in bindings.values()):
        raise ValueError("Profile range does not intersect the scan scope")
    scope = data.get("scope", [])
    ranges = scope.replace(",", "\n").splitlines() if isinstance(scope, str) else scope
    origins = {ip: [] for ip in targets}
    for entry in ranges:
        for ip in set(normalize_scope([entry])) & origins.keys():
            origins[ip].append(entry.strip())
    return dict(addresses=targets, origins=origins, scope=data.get("scope"), exclusions=data.get("exclusions", []),
                profiles=list(dict.fromkeys(profiles)), profile_ranges=bindings, options=options, preferred=preferred)


def profiles_for(settings, map_id=None):
    # resolve() applies global policy and existing encrypted credentials.
    configs = []
    for scope in settings["profiles"]:
        row = db.session.get(SnmpConfiguration, scope)
        if scope != "global" and not row:
            raise ValueError("SNMP profile no longer exists")
        did = row.device_id if row else None
        global_row = db.session.get(SnmpConfiguration, "global")
        allowed = (global_row.options if global_row else {}).get("allowed_networks", [])
        targets = settings.get("profile_ranges", {}).get(scope, settings["addresses"])
        permitted = [ip for ip in targets if any(ipaddress.ip_address(ip) in ipaddress.ip_network(net, strict=False) for net in allowed)]
        if not permitted:
            continue
        device = SimpleNamespace(id=did, ips=[SimpleNamespace(ip_address=permitted[0])])
        override = SimpleNamespace(mode=row.mode, options={**row.options, "management_ip": ""},
                                   encrypted_secrets=row.encrypted_secrets) if row and scope != "global" else None
        config = snmp_configuration.resolve(device, individual_row=override)
        config.pop("target", None)
        config["_addresses"] = set(permitted)
        configs.append((scope, config))
    # Existing devices may have working per-device credentials that differ from
    # the global profile. Try those only for their own known addresses.
    if "global" in settings["profiles"]:
        ownership = {}
        ownership_query = db.session.query(DeviceIP.ip_address, DeviceIP.device_id).join(Device)
        if map_id:
            ownership_query = ownership_query.filter(Device.map_id == map_id)
        for address, device_id in ownership_query.filter(DeviceIP.ip_address.in_(settings["addresses"])):
            ownership.setdefault(address, set()).add(device_id)
        candidate_ids = {next(iter(ids)) for ids in ownership.values() if len(ids) == 1}
        overrides = {row.device_id: row for row in SnmpConfiguration.query.filter(
            SnmpConfiguration.device_id.in_(candidate_ids), SnmpConfiguration.mode == "individual")}
        for device in Device.query.options(selectinload(Device.ips)).filter(Device.id.in_(candidate_ids)):
            row = overrides.get(device.id)
            if not row:
                continue
            addresses = {ip.ip_address for ip in device.ips if ownership.get(ip.ip_address) == {device.id}}
            if not addresses:
                continue
            try:
                config = snmp_configuration.resolve(device)
            except (ValueError, snmp_configuration.SnmpDisabled):
                continue
            config.pop("target", None)
            config["_addresses"] = addresses
            configs.insert(0, (row.scope, config))
    if not configs and not settings["options"]["icmp"]:
        raise ValueError("Profile has no targets in allowed SNMP networks")
    for i, (_, a) in enumerate(configs):
        for _, b in configs[i + 1:]:
            if a["context_name"] != b["context_name"] and a["_addresses"] & b["_addresses"]:
                raise ValueError("Use disjoint profile ranges for different SNMP contexts")
    return configs


def inventory_revision(map_id):
    """Exclude monitoring samples; include geometry used by the layout preview."""
    if not map_id:
        return None
    nodes = [(d.id, d.name, d.primary_ip, d.type_id, float(d.pos_x or 0), float(d.pos_y or 0), d.group_id,
              sorted(ip.ip_address for ip in d.ips)) for d in Device.query.options(selectinload(Device.ips)).filter_by(map_id=map_id).order_by(Device.id)]
    edges = [(e.id, e.source_device_id, e.target_device_id, e.source_interface, e.target_interface, e.manual_route)
             for e in Link.query.filter_by(map_id=map_id).order_by(Link.id)]
    groups = [dict((column.name, getattr(g, column.name)) for column in Group.__table__.columns)
              for g in Group.query.filter_by(map_id=map_id).order_by(Group.id)]
    shapes = [dict((column.name, getattr(shape, column.name)) for column in MapShape.__table__.columns)
              for shape in MapShape.query.filter_by(map_id=map_id).order_by(MapShape.id)]
    return stable_key([nodes, edges, groups, shapes])


def reconcile_links(links, devices, map_id):
    by_id = {d["id"]: d.get("existing_id") for d in devices}
    existing = {}
    for link in Link.query.filter_by(map_id=map_id) if map_id else []:
        key = tuple(sorted([(link.source_device_id, port_key(link.source_interface)),
                            (link.target_device_id, port_key(link.target_interface))]))
        existing.setdefault(key, []).append(link.id)
    for link in links:
        a, b = by_id.get(link["source"]), by_id.get(link["target"])
        key = tuple(sorted([(a, port_key(link["source_interface"])), (b, port_key(link["target_interface"]))])) if a and b else None
        matches = existing.get(key, [])
        link["existing_id"] = matches[0] if len(matches) == 1 else None
    return links


def public_job(job, results=True):
    progress = job.progress if results else {k: v for k, v in job.progress.items() if k != "address_results"}
    settings = job.settings if results else {k: v for k, v in job.settings.items() if k not in {"addresses", "origins", "profile_ranges", "preferred"}}
    value = dict(id=job.id, map_id=job.map_id, status=job.status, progress=progress,
        created_at=job.created_at.isoformat(), updated_at=job.updated_at.isoformat(), error=job.error,
        settings=settings, imported=job.imported)
    if results:
        value["results"] = job.results
    return value


def reconcile(devices, map_id):
    existing = Device.query.options(selectinload(Device.ips)).filter_by(map_id=map_id).all() if map_id else []
    identities = {r.device_id: r for r in NetworkDeviceIdentity.query.filter(
        NetworkDeviceIdentity.device_id.in_([d.id for d in existing])).all()} if existing else {}
    def identity_keys(evidence):
        return {("serial", value) for value in evidence.get("serials", [])} | {
            ("engine", value) for value in evidence.get("engine", [])
        } | ({("chassis", chassis)} if (chassis := hardware_chassis(evidence)) else set())
    identity_index = {}
    for device_id, identity in identities.items():
        for key in identity_keys(identity.evidence):
            identity_index.setdefault(key, set()).add(device_id)
    by_id = {dev.id: dev for dev in existing}
    ip_owners = {}
    for dev in existing:
        for ip in dev.ips:
            ip_owners.setdefault(ip.ip_address, set()).add(dev.id)
    for row in devices:
        candidates = set().union(*(identity_index.get(key, set()) for key in identity_keys(row["identity"]))) if identities else set()
        strong = [by_id[device_id] for device_id in sorted(candidates)
                  if strong_match(row["identity"], identities[device_id].evidence)]
        # A known address is an inventory hint. Conflict in hardware forbids it.
        address_ids = set().union(*(ip_owners.get(ip["address"], set()) for ip in row["ips"] if not ip.get("virtual") and not ip.get("ambiguous")))
        if not strong and (chassis := hardware_chassis(row["identity"])):
            by_chassis = identity_index.get(("chassis", chassis), set())
            lldp_matches = {device_id for device_id in by_chassis
                if identities[device_id].context == row["context"]
                and (row.get("lldp_only") or identities[device_id].evidence.get("lldp_only"))
                and not conflicting_identity(row["identity"], identities[device_id].evidence)}
            if lldp_matches and (not address_ids or address_ids & lldp_matches):
                strong = [by_id[device_id] for device_id in sorted(lldp_matches | address_ids)]
        matches = strong or [by_id[device_id] for device_id in sorted(address_ids)
            if (device_id not in identities and not row["context"] or device_id in identities
                and identities[device_id].context == row["context"]
                and not conflicting_identity(row["identity"], identities[device_id].evidence))]
        row["existing_id"] = matches[0].id if len(matches) == 1 else None
        row["candidates"] = [dict(id=d.id, name=d.name) for d in matches]
        row["match"] = "existing" if len(matches) == 1 else "conflict" if matches or address_ids else "new"
        if row["existing_id"]:
            dev = matches[0]
            row["discovered_name"] = row["name"]
            row["name"] = dev.name or row["name"]
            current = dev.primary_ip or next((ip.ip_address for ip in dev.ips), "")
            row["primary_ip"] = current or row["primary_ip"]
            for entry in dev.ips:
                if entry.ip_address not in {ip["address"] for ip in row["ips"]}:
                    row["ips"].append(dict(address=entry.ip_address, source="inventory"))
            row["x"], row["y"] = dev.pos_x or 0, dev.pos_y or 0
            row["type_id"] = dev.type_id
        row["selected"] = row.get("selected", True) and row["match"] != "conflict"
    return devices


def build_results(observations, settings, map_id):
    devices, conflicts = consolidate(observations, settings["options"]["merge"])
    if settings["options"]["lldp"] and settings["options"]["build_links"]:
        add_lldp_neighbors(devices, settings["options"]["max_devices"])
    preferred = set(settings.get("preferred", []))
    for device in devices:
        choices = [r for r in observations if r["ip"] in device["members"] and r.get("snmp")]
        usable = {ip["address"] for ip in device["ips"] if not ip.get("virtual") and not ip.get("ambiguous")}
        choices = [r for r in choices if r["ip"] in usable]
        choices.sort(key=lambda r: (r["ip"] not in preferred, ipaddress.ip_address(r["ip"])))
        if choices:
            device["primary_ip"] = choices[0]["ip"]
        device["monitoring_ip"] = device["primary_ip"]
    reconcile(devices, map_id)
    # Unmanaged endpoints retain exactly what a uniquely matched neighbor says;
    # this is a hint, never a hardware identifier or an invented interface.
    for source in devices:
        for neighbor in source["neighbors"]:
            candidates = [target for target in devices if not target["snmp"] and target["context"] == source["context"]
                and set(neighbor.get("management_ips", [])) & {ip["address"] for ip in target["ips"] if not ip.get("virtual")}]
            if len(candidates) == 1:
                target = candidates[0]
                target.setdefault("neighbor_hints", []).append(dict(source=source["id"],
                    name=neighbor.get("system_name", ""), description=neighbor.get("system_description", "")))
    for target in devices:
        names = {hint["name"] for hint in target.get("neighbor_hints", []) if hint["name"]}
        if len(names) == 1 and not target["existing_id"]:
            target["name"] = names.pop()[:255]
    if settings["options"]["auto_type"]:
        types = DeviceType.query.all()
        for device in devices:
            if device["existing_id"]:
                continue
            description = device.get("system", {}).get("sysDescr", "").lower()
            haystack = " ".join(str(value or "") for value in (
                description, device.get("vendor"), device.get("model"), device.get("name"))).lower()
            family = ("firewall" if re.search(r"firewall|fortigate|asa|ngfw|межсет", haystack)
                      else "router" if re.search(r"router|маршрут", haystack)
                      else "switch" if re.search(r"switch|коммут|cloudengine|catalyst|nexus|asw|dsw", haystack)
                      else "")
            candidates = [kind for kind in types if family and family in kind.name.lower()]
            if not candidates and device.get("snmp"):
                candidates = [kind for kind in types if re.search(r"switch|коммут|комут|cloudengine", kind.name, re.I)]
            if len(candidates) == 1:
                device["type_id"] = candidates[0].id
    links, unresolved = resolve_links(devices) if settings["options"]["build_links"] else ([], [])
    reconcile_links(links, devices, map_id)
    matched = {d["existing_id"] for d in devices if d.get("existing_id")}
    scope = set(settings["addresses"])
    not_observed = [dict(id=d.id, name=d.name, reason="not-observed-in-this-run")
                    for d in Device.query.filter_by(map_id=map_id) if d.id not in matched
                    and any(ip.ip_address in scope for ip in d.ips)] if map_id else []
    return dict(devices=devices, links=links, conflicts=conflicts, unresolved=unresolved,
                not_observed=not_observed, observations=observations, inventory_revision=inventory_revision(map_id), revision=str(uuid4()))


async def scan(settings, profiles, progress, cancelled):
    options = settings["options"]
    gate = RequestLimiter(options["rate"])
    icmp_limit, snmp_limit = asyncio.Semaphore(min(4, options["workers"])), asyncio.Semaphore(options["workers"])
    observations, checked, queued = [], set(), set(settings["addresses"])
    deadline = time.monotonic() + options["duration"]
    counters = dict(checked=0, reachable=0, snmp=0, icmp_only=0, snmp_only=0, both=0,
                    errors=0, total=len(queued), devices=0, interfaces=0, address_results=[])
    if options["snmp"] and not profiles:
        counters["snmp_unavailable"] = True
        counters["errors"] += 1
    partial_icmp = {}
    def remember_icmp(row):
        partial_icmp[row["ip"]] = copy.deepcopy(row)
    def record_probe(ip, row):
        counters["checked"] += 1
        counters["reachable"] += bool(row["icmp"])
        counters["snmp"] += bool(row["snmp"])
        counters["both"] += bool(row["icmp"] and row["snmp"])
        counters["icmp_only"] += bool(row["icmp"] and not row["snmp"])
        counters["snmp_only"] += bool(row["snmp"] and not row["icmp"])
        counters["address_results"].append({key: row.get(key) for key in (
            "ip", "context", "icmp", "snmp", "attempts", "response_ms", "discovered_at")})
        counters["address_results"][-1]["ranges"] = settings.get("origins", {}).get(ip, [])
        if row["snmp"] or row["icmp"] and options["include_icmp"]:
            observations.append(row)
        else:
            counters["errors"] += len(row.get("errors", []))

    async def probe(ip):
        row = await collect(ip, profiles, {**options, "_on_icmp": remember_icmp}, gate, icmp_limit, snmp_limit)
        partial_icmp.pop(ip, None)
        record_probe(ip, row)
        return row
    async def bounded(items, operation):
        iterator = iter(items)
        async def worker():
            while not cancelled() and time.monotonic() < deadline:
                try:
                    item = next(iterator)
                except StopIteration:
                    return
                remaining = deadline - time.monotonic()
                try:
                    result = await asyncio.wait_for(operation(item), timeout=max(.01, remaining))
                    if result is not None:
                        yield_results.append(result)
                except (ValueError, OSError, asyncio.TimeoutError):
                    counters["errors"] += 1
        yield_results = []
        tasks = [asyncio.create_task(worker()) for _ in range(options["workers"])]
        while tasks:
            done, tasks = await asyncio.wait(tasks, timeout=.5, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                await task
            progress(counters, observations=observations)
            if cancelled() or time.monotonic() >= deadline:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                break
        return yield_results
    configs = dict(profiles)
    enriched = []
    for depth in range(options["depth"] + 1):
        targets = sorted(queued - checked, key=ipaddress.ip_address)
        if not targets:
            break
        checked.update(targets)
        counters["stage"] = "identification"
        await bounded(targets, probe)
        for ip, row in partial_icmp.items():
            row["errors"].append("snmp-probe-interrupted")
            record_probe(ip, row)
        partial_icmp.clear()
        groups, _ = consolidate(observations, options["merge"])
        counters["devices"] = len(groups)
        counters["merged_addresses"] = len(observations) - len(groups)
        if len(groups) > options["max_devices"]:
            counters["errors"] += 1
            allowed_members = {ip for group in groups[:options["max_devices"]] for ip in group["members"]}
            observations[:] = [r for r in observations if r["ip"] in allowed_members]
            groups = groups[:options["max_devices"]]
        leaders = []
        for group in groups:
            samples = [r for r in observations if r["ip"] in group["members"] and r["snmp"]]
            samples.sort(key=lambda r: (r["ip"] not in settings["preferred"], ipaddress.ip_address(r["ip"])))
            if samples and not any(r["ip"] in enriched for r in samples):
                leaders.append(samples[0])
        counters["stage"] = "interfaces-neighbors"
        counters["inventory_total"] = len(leaders)
        counters["inventory_checked"] = 0
        progress(counters, force=True, observations=observations)
        async def extend(row):
            try:
                # Include time spent waiting for the shared request gate.
                per_device = min(90, max(30, 20 * options["workers"] / options["rate"],
                                         options["snmp_timeout"] * (options["snmp_retries"] + 1) * 6))
                result = await asyncio.wait_for(enrich(row, configs[row["profile"]], options, gate), timeout=per_device)
                enriched.append(row["ip"])
                return result
            except asyncio.TimeoutError:
                row["errors"].append("inventory-timeout")
            except (ValueError, OSError):
                row["errors"].append("inventory-incomplete")
            finally:
                counters["inventory_checked"] += 1
                counters["interfaces"] += len(row["interfaces"])
                counters["neighbors"] = counters.get("neighbors", 0) + len(row["neighbors"])
        await bounded(leaders, extend)
        # Reuse the enriched agent data for positively matched aliases.
        for group in groups:
            samples = [r for r in observations if r["ip"] in group["members"]]
            source = next((r for r in samples if r["ip"] in enriched), None)
            if source:
                for row in samples:
                    if row is not source and row["snmp"]:
                        for key in ("interfaces", "neighbors", "addresses"):
                            row[key] = copy.deepcopy(source[key])
                        for key in ("vendor", "model"):
                            row[key] = source.get(key, row.get(key, ""))
        progress(counters, force=True, observations=observations)
        if not options["recursive"] or depth >= options["depth"]:
            break
        allowed = set(settings["addresses"])
        neighbors = {ip for r in observations for n in r["neighbors"] for ip in n.get("management_ips", [])}
        queued |= neighbors & allowed
        if cancelled() or time.monotonic() >= deadline:
            break
    counters["stage"] = "identity-links"
    counters["address_results"].sort(key=lambda row: ipaddress.ip_address(row["ip"]))
    if time.monotonic() >= deadline:
        counters["errors"] += 1
        counters["limit_reason"] = "duration-limit"
    counters["errors"] += sum(len(r.get("errors", [])) for r in observations)
    progress(counters, force=True)
    return observations, counters


def dispatch(app):
    """Called under the existing scheduler's host lock, sharing discovery slots."""
    with app.app_context():
        cutoff = datetime.now() - timedelta(seconds=90)
        NetworkDiscoveryJob.query.filter(NetworkDiscoveryJob.status.in_(["running", "cancelling"]),
            NetworkDiscoveryJob.updated_at < cutoff).update(
                dict(status="failed", error="Worker interrupted; partial results retained"), synchronize_session=False)
        NetworkDiscoveryJob.query.filter(NetworkDiscoveryJob.updated_at < datetime.now() - timedelta(days=30),
            NetworkDiscoveryJob.status.notin_(ACTIVE)).delete(synchronize_session=False)
        db.session.commit()
        if NetworkDiscoveryJob.query.filter(NetworkDiscoveryJob.status.in_(["running", "cancelling"])).count():
            return
        job = NetworkDiscoveryJob.query.filter_by(status="queued").order_by(NetworkDiscoveryJob.created_at).first()
        if not job or not snmp_jobs._slots.acquire(blocking=False):
            return
        job.status, job.updated_at = "running", datetime.now()
        jid = job.id
        db.session.commit()
        try:
            snmp_jobs._start_worker(run, app, jid)
        except Exception:
            snmp_jobs._slots.release()
            raise


def run(app, job_id):
    try:
        with app.app_context():
            job = db.session.get(NetworkDiscoveryJob, job_id)
            settings = job.settings
            profiles = profiles_for(settings, job.map_id) if settings["options"]["snmp"] else []
            last = [0]
            last_snapshot = [0]
            interrupted = [False]
            cancel_check = [0, False]
            started = time.monotonic()
            def cancelled():
                now = time.monotonic()
                if now - cancel_check[0] < .25:
                    return cancel_check[1]
                db.session.expire_all()
                row = db.session.get(NetworkDiscoveryJob, job_id)
                user = db.session.get(User, row.owner_id) if row else None
                map_obj = db.session.get(Map, row.map_id) if row and row.map_id else None
                stop = not row or row.status != "running" or not user or not user.is_admin or bool(map_obj and map_obj.is_locked)
                interrupted[0] |= stop
                cancel_check[:] = [now, stop]
                return stop
            def progress(counters, force=False, observations=None):
                now = time.monotonic()
                if not force and now - last[0] < 2:
                    return
                row = db.session.get(NetworkDiscoveryJob, job_id)
                row.progress = {**counters, "elapsed": round(time.monotonic() - started, 1)}
                row.updated_at = datetime.now()
                if observations is not None and (force or now - last_snapshot[0] >= 20):
                    row.results = build_results(observations, settings, row.map_id)
                    last_snapshot[0] = now
                db.session.commit()
                emit_background("network_discovery_progress", dict(id=row.id, status=row.status,
                    progress={k: v for k, v in row.progress.items() if k != "address_results"}),
                    room="network-discovery:" + row.id)
                last[0] = time.monotonic()
            async def execute():
                loop = asyncio.get_running_loop()
                loop.set_default_executor(ThreadPoolExecutor(max_workers=min(4, settings["options"]["workers"])))
                return await scan(settings, profiles, progress, cancelled)
            observations, counters = asyncio.run(execute())
            job = db.session.get(NetworkDiscoveryJob, job_id)
            stopped = interrupted[0] or job.status == "cancelling"
            job.results = build_results(observations, settings, job.map_id)
            job.progress = {**counters, "stage": "complete", "devices": len(job.results["devices"]),
                            "lldp_only": sum(bool(device.get("lldp_only")) for device in job.results["devices"]),
                            "links": len(job.results["links"]), "elapsed": round(time.monotonic() - started, 1)}
            job.status = "cancelled" if stopped else "completed_with_warnings" if counters["errors"] else "completed"
            job.updated_at = datetime.now()
            db.session.commit()
            emit_background("network_discovery_progress", dict(id=job.id, status=job.status),
                room="network-discovery:" + job.id)
    except Exception:
        with app.app_context():
            db.session.rollback()
            job = db.session.get(NetworkDiscoveryJob, job_id)
            if job:
                job.status, job.error, job.updated_at = "failed", "Discovery failed; verify configured access and profiles", datetime.now()
                db.session.commit()
    finally:
        snmp_jobs._slots.release()
