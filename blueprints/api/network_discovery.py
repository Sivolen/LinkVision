"""Administrative discovery API. Results and secrets have separate lifetimes."""
import copy
from datetime import datetime
from uuid import uuid4

from flask import Blueprint, jsonify, request
from flask_login import login_required, current_user
from sqlalchemy.orm import defer

from models import DeviceType, Map, NetworkDiscoveryJob, NetworkLinkEvidence, SnmpConfiguration, db
from services import network_discovery as engine, network_import
from services.permissions import can_edit_map
from services.map_service import invalidate_map_elements_cache
from services.notifications import notify_map_updated
from services import log_map_action
from services import snmp_configuration
from services.network_identity import discovered_link_capacity, logical_interface, neighbor_record, port_key
from services.link_types import link_preset_for_speed
from services.snmp_messages import localize_errors

network_discovery_bp = Blueprint("network_discovery", __name__)


@network_discovery_bp.after_request
def translate_discovery_errors(response):
    # Stored results remain in their original language; translate when read so
    # switching the interface language also changes historical job errors.
    if response.is_json:
        payload = response.get_json()
        translated = localize_errors(payload)
        if translated != payload:
            response.set_data(jsonify(translated).get_data())
    return response


def authorized(job=None):
    if not current_user.is_admin:
        return False
    return job is None or job.owner_id == current_user.id


def review_view(result):
    """Keep walks, raw observations and evidence out of the results screen."""
    device_index = {device["id"]: device for device in result.get("devices", [])}
    speeds = {}
    for device in result.get("devices", []):
        for port in device.get("interfaces", []) if device.get("snmp") else []:
            value = port.get("speed_bps")
            speeds.setdefault((device["id"], port_key(port.get("name"))), []).append(
                value if isinstance(value, (int, float)) else 0)

    def speed(device, port):
        values = speeds.get((device, port_key(port)), [])
        return values[0] if len(values) == 1 and values[0] > 0 and values[0] != 4294967295 else 0

    def review_link(link):
        capacity, source = discovered_link_capacity(link, device_index)
        logical = (link.get("kind") == "logical" or logical_interface(link.get("source_interface"))
                   or logical_interface(link.get("target_interface")))
        kind = "logical" if logical else "physical"
        endpoint_speeds = (speed(link.get("source"), link.get("source_interface")),
                           speed(link.get("target"), link.get("target_interface")))
        layout_speed = (min((value for value in endpoint_speeds if value), default=0)
                        if kind == "logical" else capacity or 0)
        return {key: value for key, value in link.items() if key != "evidence"} | {
            "speed_bps": capacity,
            "speed_source": source,
            "layout_speed_bps": layout_speed,
            "kind": kind,
            **link_preset_for_speed(capacity),
        }

    devices = [dict(
        (key, device.get(key)) for key in ("id", "name", "primary_ip", "type_id", "selected",
                                           "vendor", "model", "snmp", "snmp_state", "lldp_only", "match", "existing_id",
                                           "monitoring_ip", "snmp_ip", "discovery_snmp_ip")
    ) | dict(hostname=device.get("system", {}).get("sysName") or device.get("name"), ips=[{key: ip[key] for key in ("address", "virtual", "ambiguous", "selected") if key in ip}
                   for ip in device["ips"]], interface_count=len(device["interfaces"]),
             icmp=device.get("icmp", any(ip.get("icmp") for ip in device["ips"])),
             neighbor_count=len(device["neighbors"])) for device in result.get("devices", [])]
    return dict(revision=result.get("revision"), devices=devices,
                links=[review_link(link) for link in result.get("links", [])],
                unresolved_count=len(result.get("unresolved", [])),
                conflict_count=len(result.get("conflicts", [])))


@network_discovery_bp.get("/network-discovery/jobs/<job_id>/diagnostics")
@login_required
def diagnostics(job_id):
    row = db.session.get(NetworkDiscoveryJob, job_id)
    if not row or not authorized(row):
        return jsonify(error="Discovery not found"), 404
    result = row.results
    devices = {d["id"]: d for d in result.get("devices", [])}
    scope = set(row.settings.get("addresses", []))
    selected = {did for did, d in devices.items() if d.get("selected")}
    imported = row.imported or {}
    outcomes = imported.get("link_outcomes", {})
    include_logical = request.args.get("include_logical") == "1"
    records = []
    unresolved = []
    for entry in result.get("unresolved", []):
        neighbor = entry["observation"]
        ips = neighbor.get("management_ips", [])
        reason = entry["reason"]
        if reason == "neighbor-not-found" and ips and not scope.intersection(ips):
            reason = "outside-scan-scope"
        unresolved.append(dict(source=entry["source"], reason=reason,
            protocols=neighbor.get("protocols", []), addresses=ips,
            local_port=neighbor.get("local_port"), remote_port=neighbor.get("remote_port")))
        records.extend({**record, "source": entry["source"], "target": None,
            "source_ip": record.get("source_ip") or devices.get(entry["source"], {}).get("primary_ip"),
            "confidence": "incomplete", "reason": entry["reason"], "selected": False,
            "link_id": None, "import_reason": reason, "import_status": "skipped"}
            for record in entry.get("evidence", [neighbor_record(neighbor)]))
    links = []
    for link in result.get("links", []):
        reason = network_import.link_exclusion_reason(link, selected, include_logical)
        outcome = outcomes.get(link["id"], {})
        if outcome:
            reason = outcome["reason"]
        import_status = outcome.get("status", "unknown" if imported else "skipped" if reason else "ready")
        kind = "logical" if link.get("kind") == "logical" or logical_interface(link.get("source_interface")) or logical_interface(link.get("target_interface")) else "physical"
        links.append({key: link.get(key) for key in (
            "id", "source", "target", "source_interface", "target_interface", "confidence", "protocols", "kind", "selected"
        )} | {"kind": kind, "reason": reason, "resolution_reason": link.get("reason"), "import_status": import_status,
              "imported_link_id": outcome.get("link_id")})
        for evidence in link.get("evidence", []):
            source = evidence.get("source", link["source"])
            target = link["target"] if source == link["source"] else link["source"]
            records.append({**evidence, "source": source, "target": target,
                "source_ip": evidence.get("source_ip") or devices.get(source, {}).get("primary_ip"),
                "confidence": evidence.get("confidence", link["confidence"]),
                "reason": evidence.get("reason", link.get("reason")), "selected": bool(link.get("selected")),
                "link_id": link["id"], "import_reason": reason, "import_status": import_status,
                "imported_link_id": outcome.get("link_id")})
    if not row.settings.get("options", {}).get("build_links", True):
        for device in devices.values():
            for neighbor in device.get("neighbors", []):
                records.extend({**record, "source": device["id"], "target": None,
                    "source_ip": record.get("source_ip") or device["primary_ip"],
                    "confidence": None, "reason": "links-disabled", "selected": False,
                    "link_id": None, "import_reason": "links-disabled", "import_status": "skipped"}
                    for record in neighbor.get("records", [neighbor_record(neighbor)]))
    observations = result.get("observations", [])
    # Older runs did not store the full per-record trace. Preserve their
    # actual normalized inputs separately instead of recomputing old decisions.
    legacy_inputs = []
    if any("records" not in neighbor for device in devices.values() for neighbor in device.get("neighbors", [])):
        legacy_inputs = [dict(neighbor_record(neighbor), source_ip=sample["ip"])
            for sample in observations for neighbor in sample.get("neighbors", [])]
    return jsonify(
        devices={did: {"name": d["name"], "primary_ip": d["primary_ip"]} for did, d in devices.items()},
        statistics=dict(addresses_observed=len({item["ip"] for item in observations}),
            unique_devices=len(devices),
            additional_addresses=sum(max(0, sum(not ip.get("virtual") and not ip.get("ambiguous")
                                                for ip in d["ips"] if ip.get("source") != "inventory") - 1)
                                     for d in devices.values()),
            snmp_devices=sum(bool(d["snmp"]) for d in devices.values()),
            neighbor_records=len(records), matched_records=sum(record.get("target") is not None for record in records),
            matched_targets=len({record["target"] for record in records if record.get("target") is not None}),
            confirmed_links=sum(link["confidence"] in {"unidirectional", "bidirectional", "manual"} for link in links),
            physical_links=sum(link["kind"] != "logical" and link["confidence"] in {"unidirectional", "bidirectional", "manual"} for link in links),
            excluded_logical_links=sum(link["reason"] in {"logical-interface-opt-in", "aggregate-members-unconfirmed"} for link in links),
            selected_links=sum(link["import_status"] in {"ready", "imported"} for link in links),
            skipped_links=sum(link["import_status"] == "skipped" for link in links),
            review_links=sum(link["confidence"] in {"incomplete", "logical-aggregate"} for link in links),
            unresolved=len(unresolved), imported_devices=len(imported.get("devices", [])),
            imported_links=len(imported.get("links", []))),
        conflicts=result.get("conflicts", []), unresolved=unresolved, links=links, records=records,
        legacy_inputs=legacy_inputs,
        probes=[{key: sample.get(key) for key in ("ip", "icmp", "snmp", "snmp_state", "response_ms")}
                for sample in row.progress.get("address_results", [])],
        tables=[{key: sample.get(key) for key in ("ip", "snmp_state", "table_states", "errors")}
                for sample in observations if sample.get("table_states") or sample.get("errors")],
    )


@network_discovery_bp.post("/network-discovery/profiles")
@login_required
def credential_profile():
    if not authorized():
        return jsonify(error="Administrator permission required"), 403
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or set(data) - {"name", "options", "secrets"}:
        return jsonify(error="Invalid profile"), 400
    try:
        row = snmp_configuration.save_profile(dict(mode="individual", options=data.get("options", {}),
            secrets=data.get("secrets", {})), discovery_name=data.get("name", ""))
        return jsonify(id=row.scope, name=row.scope.split(":", 1)[1]), 201
    except ValueError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 400


@network_discovery_bp.route("/network-discovery/scope", methods=["POST"])
@login_required
def scope():
    if not authorized():
        return jsonify(error="Administrator permission required"), 403
    try:
        settings = engine.validate_settings(request.get_json(silent=True))
        return jsonify(count=len(settings["addresses"]))
    except (ValueError, TypeError):
        return jsonify(error="Invalid ranges or discovery limits"), 400


@network_discovery_bp.route("/network-discovery/jobs", methods=["GET", "POST", "DELETE"])
@login_required
def jobs():
    if not authorized():
        return jsonify(error="Administrator permission required"), 403
    if request.method == "GET":
        rows = NetworkDiscoveryJob.query.options(defer(NetworkDiscoveryJob.results)).filter_by(owner_id=current_user.id).order_by(
            NetworkDiscoveryJob.created_at.desc()).limit(30).all()
        return jsonify(jobs=[engine.public_job(row, False) for row in rows],
            profiles=[dict(id=row.scope, name="Global" if row.scope == "global" else row.scope.removeprefix("discovery:"))
                      for row in SnmpConfiguration.query.filter(
                          ~SnmpConfiguration.scope.startswith("temporary:")).order_by(SnmpConfiguration.scope)],
            types=[dict(id=row.id, name=row.name, icon=row.icon_filename, width=row.width, height=row.height)
                   for row in DeviceType.query.order_by(DeviceType.name)],
            maps=[dict(id=row.id, name=row.name) for row in Map.query.with_entities(Map.id, Map.name)
                  .filter(Map.is_locked.is_(False)).order_by(Map.name, Map.id)])
    if request.method == "DELETE":
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or set(data) - {"job_id"} or (
            "job_id" in data and not isinstance(data["job_id"], str)
        ):
            return jsonify(error="Invalid job"), 400
        owned = NetworkDiscoveryJob.query.filter_by(owner_id=current_user.id)
        if "job_id" in data:
            owned = owned.filter_by(id=data["job_id"])
            if not owned.count():
                return jsonify(error="Discovery not found"), 404
        finished = owned.filter(NetworkDiscoveryJob.status.notin_(engine.ACTIVE))
        # Serialize with import/review; SQLite needs a write to acquire the lock.
        finished.update({NetworkDiscoveryJob.id: NetworkDiscoveryJob.id}, synchronize_session=False)
        ids = [row.id for row in finished.with_entities(NetworkDiscoveryJob.id).with_for_update()]
        if "job_id" in data and not ids:
            db.session.rollback()
            return jsonify(error="Stop the discovery before deleting it"), 409
        if ids:
            NetworkLinkEvidence.query.filter(NetworkLinkEvidence.job_id.in_(ids)).update(
                {NetworkLinkEvidence.job_id: None}, synchronize_session=False)
            for jid in ids:
                engine.discard_temporary_profile(jid)
            finished.filter(NetworkDiscoveryJob.id.in_(ids)).delete(synchronize_session=False)
        db.session.commit()
        return jsonify(deleted=len(ids))
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="Invalid job"), 400
    try:
        mid = data.get("map_id")
        if mid is not None:
            target = db.session.get(Map, mid) if type(mid) is int else None
            if not target or not can_edit_map(mid):
                return jsonify(error="Target map unavailable"), 403
            if target.is_locked:
                # Scanning is read-only. Choose an import destination after review.
                mid = None
        if NetworkDiscoveryJob.query.filter(NetworkDiscoveryJob.status.in_(engine.ACTIVE)).count() >= 4:
            return jsonify(error="Discovery queue is full"), 429
        if "repeat_job_id" in data:
            if set(data) - {"repeat_job_id", "map_id"} or not isinstance(data["repeat_job_id"], str):
                return jsonify(error="Invalid job"), 400
            source = db.session.get(NetworkDiscoveryJob, data["repeat_job_id"])
            if not source or not authorized(source):
                return jsonify(error="Discovery not found"), 404
            if source.status in engine.ACTIVE:
                return jsonify(error="Discovery has not finished"), 409
            old = source.settings
            if any(profile.startswith("temporary:") for profile in old.get("profiles", [])):
                return jsonify(error="Temporary discovery credentials have expired"), 409
            options = dict(old.get("options", {}))
            for key in ("snmp_timeout", "snmp_retries"):
                if key not in old.get("snmp_overrides", []):
                    options.pop(key, None)
            settings = engine.validate_settings(dict(scope=old.get("scope", []),
                exclusions=old.get("exclusions", []), profiles=old.get("profiles", ["global"]),
                options=options))
            # These lists were already validated and expanded on creation.
            # Feeding them back as raw ranges would reject a single /24 (>100 addresses).
            settings["preferred"] = old.get("preferred", [])
            settings["profile_ranges"] = old.get("profile_ranges", {})
        else:
            settings = engine.validate_settings({key: value for key, value in data.items()
                                                 if key not in {"map_id", "temporary_profile"}})
        job_id = str(uuid4())
        temporary = data.get("temporary_profile")
        if temporary is not None:
            if not settings["options"]["snmp"] or not isinstance(temporary, dict) or set(temporary) - {"options", "secrets"}:
                raise ValueError("Invalid temporary SNMP profile")
            options, secrets = temporary.get("options"), temporary.get("secrets")
            if not isinstance(options, dict) or not isinstance(secrets, dict):
                raise ValueError("Invalid temporary SNMP profile")
            required = {"community"} if options.get("version", "2c") == "2c" else {
                "authPriv": {"auth_password", "priv_password"}, "authNoPriv": {"auth_password"}
            }.get(options.get("security_level", "authPriv"), set())
            if any(not secrets.get(key) for key in required):
                raise ValueError("Enter all required temporary SNMP credentials")
            profile_scope = "temporary:" + job_id
            snmp_configuration.save_profile({**temporary, "mode": "individual"},
                                            temporary_scope=profile_scope, commit=False)
            settings["profiles"] = [profile_scope]
            settings["profile_ranges"] = {}
        if settings["options"]["snmp"]:
            engine.profiles_for(settings, mid)
        row = NetworkDiscoveryJob(id=job_id, owner_id=current_user.id, map_id=mid, settings=settings,
                                  status="queued", results={}, progress={"total": len(settings["addresses"]), "checked": 0})
        db.session.add(row)
        db.session.commit()
        log_map_action(action="network_discovery_start", map_id=mid, map_name="Network Discovery",
                       new_values={"job_id": row.id, "addresses": len(settings["addresses"])})
        return jsonify(engine.public_job(row)), 202
    except ValueError as error:
        db.session.rollback()
        # Errors from configuration are intentionally safe and never include credentials.
        return jsonify(error=str(error)), 400


@network_discovery_bp.route("/network-discovery/jobs/<job_id>", methods=["GET", "DELETE", "PATCH"])
@login_required
def job(job_id):
    if request.method == "GET" and request.args.get("summary") == "1":
        row = NetworkDiscoveryJob.query.with_entities(
            NetworkDiscoveryJob.id, NetworkDiscoveryJob.owner_id, NetworkDiscoveryJob.status,
            NetworkDiscoveryJob.progress, NetworkDiscoveryJob.error,
        ).filter_by(id=job_id).first()
        if not row or not authorized(row):
            return jsonify(error="Discovery not found"), 404
        return jsonify(id=row.id, status=row.status, error=row.error,
                       progress={key: value for key, value in row.progress.items() if key != "address_results"})
    row = db.session.get(NetworkDiscoveryJob, job_id)
    if not row or not authorized(row):
        return jsonify(error="Discovery not found"), 404
    if request.method == "GET":
        if request.args.get("view") == "review":
            devices = engine.reconcile([dict(device, ips=list(device["ips"])) for device in row.results.get("devices", [])],
                                       row.map_id)
            links = engine.reconcile_links([dict(link) for link in row.results.get("links", [])], devices, row.map_id)
            return jsonify(**engine.public_job(row, False),
                           results=review_view({**row.results, "devices": devices, "links": links}))
        value = engine.public_job(row)
        if row.map_id:
            value["results"] = {**row.results, "devices": engine.reconcile(
                copy.deepcopy(row.results.get("devices", [])), row.map_id)}
        return jsonify(value)
    if request.method == "DELETE":
        if row.status in engine.ACTIVE:
            row.status = "cancelled" if row.status == "queued" else "cancelling"
            if row.status == "cancelled":
                engine.discard_temporary_profile(row.id)
            row.updated_at = datetime.now()
            db.session.commit()
        return jsonify(engine.public_job(row))
    NetworkDiscoveryJob.query.filter_by(id=job_id).update({NetworkDiscoveryJob.id: NetworkDiscoveryJob.id},
                                                         synchronize_session=False)
    db.session.expire_all()
    if row.status not in {"completed", "completed_with_warnings", "cancelled", "failed"}:
        return jsonify(error="Results are not editable yet"), 409
    try:
        result = network_import.review(row, request.get_json(silent=True) or {})
        db.session.commit()
        return jsonify(results=review_view(result) if request.args.get("view") == "review" else result)
    except (ValueError, TypeError, KeyError) as error:
        db.session.rollback()
        return jsonify(error=str(error)), 400


@network_discovery_bp.get("/network-discovery/jobs/<job_id>/devices/<device_id>")
@login_required
def review_device(job_id, device_id):
    row = db.session.get(NetworkDiscoveryJob, job_id)
    if not row or not authorized(row):
        return jsonify(error="Discovery not found"), 404
    device = next((device for device in row.results.get("devices", []) if device["id"] == device_id), None)
    if not device:
        return jsonify(error="Device not found"), 404
    return jsonify(interfaces=device["interfaces"], ips=device["ips"], identity=device["identity"])


@network_discovery_bp.post("/network-discovery/jobs/<job_id>/reuse")
@login_required
def reuse_job(job_id):
    source = db.session.get(NetworkDiscoveryJob, job_id)
    if not source or not authorized(source):
        return jsonify(error="Discovery not found"), 404
    if source.status in engine.ACTIVE or not source.results.get("devices"):
        return jsonify(error="Results are not available"), 409
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or "map_id" not in data or set(data) - {"map_id", "carry_review"}:
        return jsonify(error="Invalid target map"), 400
    map_id = data["map_id"]
    if map_id is not None:
        target = db.session.get(Map, map_id) if type(map_id) is int else None
        if not target or target.is_locked or not can_edit_map(map_id):
            return jsonify(error="Target map unavailable"), 403
    observations = source.results.get("observations")
    if not observations:
        return jsonify(error="Discovery observations are unavailable"), 409
    results = engine.build_results(observations, source.settings, map_id, partitions=source.results.get("partitions"))
    network_import.keep_confirmed_ports(source.results.get("links", []), results)
    if data.get("carry_review") is True:
        network_import.carry_selection(source.results, results)
    engine.reconcile_links(results["links"], results["devices"], map_id)
    row = NetworkDiscoveryJob(id=str(uuid4()), owner_id=current_user.id, map_id=map_id, settings=source.settings,
                              status="completed_with_warnings" if source.progress.get("errors") else "completed",
                              results=results, progress=source.progress)
    db.session.add(row)
    db.session.commit()
    return jsonify(**engine.public_job(row, False), results=review_view(results)), 201


@network_discovery_bp.post("/network-discovery/jobs/<job_id>/import")
@login_required
def import_job(job_id):
    row = NetworkDiscoveryJob.query.filter_by(id=job_id).with_for_update().first()
    if not row or not authorized(row):
        return jsonify(error="Discovery not found"), 404
    # Serialize imports in SQLite too: SELECT FOR UPDATE alone is ignored there.
    NetworkDiscoveryJob.query.filter_by(id=job_id).update({NetworkDiscoveryJob.id: NetworkDiscoveryJob.id}, synchronize_session=False)
    db.session.expire_all()
    if row.imported:
        db.session.rollback()
        return jsonify(row.imported)
    if row.status not in {"completed", "completed_with_warnings", "cancelled"}:
        return jsonify(error="Discovery has not finished"), 409
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        db.session.rollback()
        return jsonify(error="Invalid import"), 400
    mid = data.get("map_id", row.map_id)
    if mid is not None and (type(mid) is not int or not can_edit_map(mid)):
        return jsonify(error="Access denied"), 403
    try:
        result = network_import.import_results(row, data, current_user.id)
        db.session.commit()
    except (ValueError, TypeError, KeyError) as error:
        db.session.rollback()
        return jsonify(error=str(error)), 409
    except Exception:
        db.session.rollback()
        return jsonify(error="Import failed; no changes were saved"), 500
    invalidate_map_elements_cache(result["map_id"])
    notify_map_updated(result["map_id"])
    log_map_action(action="network_discovery_import", map_id=result["map_id"], map_name="Network Discovery",
                   new_values={"job_id": row.id, "devices": len(result["devices"]), "links": len(result["links"])})
    return jsonify(result)
