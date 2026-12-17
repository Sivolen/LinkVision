"""Administrative discovery API. Results and secrets have separate lifetimes."""
import copy
from datetime import datetime
from uuid import uuid4

from flask import Blueprint, jsonify, request
from flask_login import login_required, current_user
from sqlalchemy.orm import defer

from models import DeviceType, Map, NetworkDiscoveryJob, SnmpConfiguration, db
from services import network_discovery as engine, network_import
from services.permissions import can_edit_map
from services.map_service import invalidate_map_elements_cache
from services.notifications import notify_map_updated
from services import log_map_action
from services import snmp_configuration

network_discovery_bp = Blueprint("network_discovery", __name__)


def authorized(job=None):
    if not current_user.is_admin:
        return False
    return job is None or job.owner_id == current_user.id


def review_view(result):
    """Keep walks, raw observations and evidence out of the results screen."""
    devices = [dict(
        (key, device.get(key)) for key in ("id", "name", "primary_ip", "type_id", "selected",
                                           "vendor", "model", "snmp", "snmp_state", "lldp_only", "match", "existing_id")
    ) | dict(ips=[{key: ip[key] for key in ("address", "virtual", "ambiguous", "selected") if key in ip}
                   for ip in device["ips"]], interface_count=len(device["interfaces"]),
             icmp=device.get("icmp", any(ip.get("icmp") for ip in device["ips"])),
             neighbor_count=len(device["neighbors"])) for device in result.get("devices", [])]
    return dict(revision=result.get("revision"), devices=devices,
                links=[{key: value for key, value in link.items() if key != "evidence"}
                       for link in result.get("links", [])],
                unresolved_count=len(result.get("unresolved", [])))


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


@network_discovery_bp.route("/network-discovery/jobs", methods=["GET", "POST"])
@login_required
def jobs():
    if not authorized():
        return jsonify(error="Administrator permission required"), 403
    if request.method == "GET":
        rows = NetworkDiscoveryJob.query.options(defer(NetworkDiscoveryJob.results)).filter_by(owner_id=current_user.id).order_by(
            NetworkDiscoveryJob.created_at.desc()).limit(30).all()
        return jsonify(jobs=[engine.public_job(row, False) for row in rows],
            profiles=[dict(id=row.scope, name="Global" if row.scope == "global" else row.scope.removeprefix("discovery:"))
                      for row in SnmpConfiguration.query.order_by(SnmpConfiguration.scope)],
            types=[dict(id=row.id, name=row.name, icon=row.icon_filename, width=row.width, height=row.height)
                   for row in DeviceType.query.order_by(DeviceType.name)])
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="Invalid job"), 400
    try:
        mid = data.get("map_id")
        if mid is not None and (type(mid) is not int or not can_edit_map(mid) or db.session.get(Map, mid).is_locked):
            return jsonify(error="Target map unavailable"), 403
        if NetworkDiscoveryJob.query.filter(NetworkDiscoveryJob.status.in_(engine.ACTIVE)).count() >= 4:
            return jsonify(error="Discovery queue is full"), 429
        settings = engine.validate_settings({key: value for key, value in data.items() if key != "map_id"})
        if settings["options"]["snmp"]:
            engine.profiles_for(settings, mid)
        row = NetworkDiscoveryJob(id=str(uuid4()), owner_id=current_user.id, map_id=mid, settings=settings,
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
            row.updated_at = datetime.now()
            db.session.commit()
        return jsonify(engine.public_job(row))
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
    if not isinstance(data, dict) or set(data) != {"map_id"}:
        return jsonify(error="Invalid target map"), 400
    map_id = data["map_id"]
    if map_id is not None:
        target = db.session.get(Map, map_id) if type(map_id) is int else None
        if not target or target.is_locked or not can_edit_map(map_id):
            return jsonify(error="Target map unavailable"), 403
    observations = source.results.get("observations")
    if not observations:
        return jsonify(error="Discovery observations are unavailable"), 409
    results = engine.build_results(observations, source.settings, map_id)
    network_import.keep_confirmed_ports(source.results.get("links", []), results)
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
    if mid and (type(mid) is not int or not can_edit_map(mid)):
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
