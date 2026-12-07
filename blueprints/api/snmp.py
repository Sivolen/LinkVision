"""SNMP configuration endpoints use existing map and administrator permissions."""

import asyncio
from threading import BoundedSemaphore
from datetime import datetime
from flask import Blueprint, jsonify, request
from flask_login import login_required, current_user
from models import Device, SnmpConfiguration, db
from services.permissions import can_edit_map
from services import snmp_configuration as settings
from services.snmp_client import test_connection

snmp_bp = Blueprint("snmp", __name__)
_connection_slots = BoundedSemaphore(4)


@snmp_bp.after_request
def translate_snmp_errors(response):
    from services.snmp_messages import localize_errors

    if response.is_json:
        payload = response.get_json()
        translated = localize_errors(payload)
        if translated != payload:
            response.set_data(jsonify(translated).get_data())
    return response


def can_edit_snmp_map(map_id):
    from models import Map

    map_obj = db.session.get(Map, map_id)
    return bool(map_obj and not map_obj.is_locked and can_edit_map(map_id))


def editable_device(device_id):
    device = db.session.get(Device, device_id)
    return device if device and can_edit_snmp_map(device.map_id) else None


def batch_payload(batch):
    from services import snmp_batches

    return {
        **snmp_batches.snapshot(batch),
        "can_cancel": batch.owner_id == current_user.id or can_edit_map(batch.map_id),
    }


@snmp_bp.route("/map/<int:map_id>/snmp/discovery-batches", methods=["GET", "POST"])
@login_required
def discovery_batches(map_id):
    from flask import current_app
    from services.permissions import can_view_map
    from services import snmp_batches
    from models import SnmpDiscoveryBatch

    if not can_view_map(map_id):
        return jsonify(error="Access denied"), 403
    if request.method == "GET":
        batch = (
            SnmpDiscoveryBatch.query.filter_by(map_id=map_id)
            .order_by(SnmpDiscoveryBatch.created_at.desc())
            .first()
        )
        return jsonify(batch=batch_payload(batch) if batch else None)
    if not can_edit_snmp_map(map_id):
        return jsonify(error="Access denied"), 403
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or set(data) not in ({"device_ids"}, {"all"}):
        return jsonify(error="Choose selected devices or the whole map"), 400
    ids = data.get("device_ids")
    if "all" in data and data["all"] is not True:
        return jsonify(error="Invalid map scope"), 400
    if ids is not None and (
        not isinstance(ids, list)
        or not 1 <= len(ids) <= 2000
        or any(type(i) is not int for i in ids)
    ):
        return jsonify(error="Select 1 to 2000 devices"), 400
    if "device_ids" in data and ids is None:
        return jsonify(error="Invalid selection"), 400
    try:
        batch = snmp_batches.start(map_id, current_user.id, ids)
        from services.notifications import notify_snmp_discovery_batch_updated

        try:
            notify_snmp_discovery_batch_updated(map_id, batch.id, force=True)
        except Exception:
            current_app.logger.warning(
                "Discovery batch queued; notification delivery failed"
            )
        return jsonify(**batch_payload(batch)), 202
    except ValueError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 409
    except Exception:
        db.session.rollback()
        current_app.logger.warning("Could not queue map discovery")
        return jsonify(error="Could not queue discovery"), 503


@snmp_bp.route(
    "/map/<int:map_id>/snmp/discovery-batches/<batch_id>", methods=["GET", "DELETE"]
)
@login_required
def discovery_batch(map_id, batch_id):
    from models import SnmpDiscoveryBatch
    from services import snmp_batches
    from services.permissions import can_view_map

    if not can_view_map(map_id):
        return jsonify(error="Access denied"), 403
    batch = db.session.get(SnmpDiscoveryBatch, batch_id)
    if not batch or batch.map_id != map_id:
        return jsonify(error="Batch not found"), 404
    if request.method == "DELETE":
        if batch.owner_id != current_user.id and not can_edit_map(map_id):
            return jsonify(error="Access denied"), 403
        try:
            batch = snmp_batches.cancel(batch)
        except Exception:
            db.session.rollback()
            return jsonify(error="Could not cancel discovery"), 503
        from services.notifications import notify_snmp_discovery_batch_updated

        try:
            notify_snmp_discovery_batch_updated(map_id, batch.id, force=True)
        except Exception:
            pass
    return jsonify(**batch_payload(batch))


@snmp_bp.route("/snmp/settings", methods=["GET", "PUT"])
@login_required
def global_settings():
    if not current_user.is_admin:
        return jsonify(error="Access denied"), 403
    return configuration()


@snmp_bp.route("/devices/<int:device_id>/snmp", methods=["GET", "PUT"])
@login_required
def device_settings(device_id):
    if not editable_device(device_id):
        return jsonify(error="Access denied"), 403
    return configuration(device_id)


def configuration(device_id=None):
    try:
        row = (
            settings.save_profile(request.get_json(silent=True), device_id)
            if request.method == "PUT"
            else settings.profile(device_id)
        )
        inherited = {}
        if device_id:
            global_profile = settings.profile()
            # Only ordinary device-level defaults, never global secrets/scope.
            keys = (
                "enabled",
                "version",
                "username",
                "security_level",
                "auth_protocol",
                "priv_protocol",
                "context_name",
                "port",
                "timeout",
                "retries",
                "poll_interval",
                "interface_refresh",
                "warning_percent",
                "critical_percent",
                "stale_seconds",
            )
            inherited = {
                key: (global_profile.options if global_profile else {}).get(
                    key, settings.DEFAULTS[key]
                )
                for key in keys
            }
        return jsonify(
            **settings.public_profile(row),
            defaults=settings.DEFAULTS,
            inherited_options=inherited,
            device_addresses=(
                [ip.ip_address for ip in db.session.get(Device, device_id).ips]
                if device_id
                else []
            ),
        )
    except settings.SnmpKeyError as error:
        db.session.rollback()
        return jsonify(error=str(error), error_code=error.code), 400
    except (ValueError, TypeError):
        db.session.rollback()
        return (
            jsonify(
                error="Invalid SNMP configuration",
                error_code="snmp_invalid_configuration",
            ),
            400,
        )


@snmp_bp.post("/devices/<int:device_id>/snmp/test")
@login_required
def check_connection(device_id):
    device = editable_device(device_id)
    if not device:
        return jsonify(error="Access denied"), 403
    if not _connection_slots.acquire(blocking=False):
        return jsonify(error="SNMP connection check capacity reached"), 429
    try:
        config = settings.resolve(device)
        result = asyncio.run(test_connection(config))
        row = settings.profile(device_id)
        if row is None:
            row = SnmpConfiguration(
                scope=f"device:{device_id}",
                device_id=device_id,
                mode="inherit",
                options={},
            )
            db.session.add(row)
        row.last_success = datetime.now()
        db.session.commit()
        return jsonify(**result, last_success=row.last_success.isoformat())
    except ValueError as error:
        return jsonify(success=False, error=str(error)), 400
    except Exception:
        # Never serialize SNMP exceptions or credentials.
        db.session.rollback()
        return jsonify(success=False, error="SNMP transport failed"), 502

    finally:
        _connection_slots.release()


@snmp_bp.get("/snmp/schedule-targets")
@login_required
def schedule_targets():
    if not current_user.is_admin:
        return jsonify(error="Access denied"), 403
    from models import Map

    maps = Map.query.order_by(Map.name, Map.id).all()
    devices = (
        Device.query.order_by(Device.map_id, Device.name, Device.id).limit(20001).all()
    )
    return jsonify(
        maps=[dict(id=row.id, name=row.name, locked=row.is_locked) for row in maps],
        devices=[
            dict(id=row.id, name=row.name, map_id=row.map_id) for row in devices[:20000]
        ],
        truncated=len(devices) > 20000,
    )


@snmp_bp.route("/devices/<int:device_id>/snmp/interfaces", methods=["GET", "POST"])
@login_required
def interfaces(device_id):
    from services.permissions import can_view_map
    from services import snmp_interfaces, snmp_inventory
    from sqlalchemy.orm import selectinload
    from models import SnmpInterface, SnmpDeviceSchedule
    from flask import current_app

    device = db.session.get(Device, device_id)
    if not device or not can_view_map(device.map_id):
        return jsonify(error="Access denied"), 403

    def payload():
        from services import snmp_lag_comparison

        profile = settings.profile()
        stale = (profile.options if profile else {}).get("stale_seconds", 180)
        rows = (
            SnmpInterface.query.filter_by(device_id=device_id)
            .options(
                selectinload(SnmpInterface.monitor),
                selectinload(SnmpInterface.link_bindings),
            )
            .all()
        )
        return jsonify(
            interfaces=[snmp_interfaces.serialize(row, stale) for row in rows],
            can_edit=can_edit_snmp_map(device.map_id),
            lag_comparison=snmp_lag_comparison.describe(
                db.session.get(SnmpDeviceSchedule, device_id)
            ),
            refresh=snmp_inventory.public_state(
                db.session.get(SnmpDeviceSchedule, device_id)
            ),
        )

    if request.method == "GET":
        return payload()
    if not can_edit_snmp_map(device.map_id):
        return jsonify(error="Access denied"), 403
    if not _connection_slots.acquire(blocking=False):
        return jsonify(error="SNMP capacity reached"), 429
    try:
        settings.resolve(device)
        mid = device.map_id
        try:
            token = snmp_inventory.acquire_manual(device)
        except ValueError as error:
            return jsonify(error=str(error)), 409
        success = snmp_inventory.execute(
            current_app._get_current_object(), device_id, token, mid
        )
        db.session.expire_all()
        if not success:
            state = db.session.get(SnmpDeviceSchedule, device_id)
            status = state.inventory_status if state else "cancelled"
            code = (
                422
                if status == "unsupported"
                else 409 if status == "cancelled" else 502
            )
            return (
                jsonify(
                    error=(
                        state.inventory_error
                        if state and state.inventory_error
                        else "Interface refresh cancelled"
                    ),
                    refresh=snmp_inventory.public_state(state),
                ),
                code,
            )
        return payload()
    except ValueError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 400
    except Exception:
        db.session.rollback()
        return jsonify(error="SNMP interface discovery failed"), 502
    finally:
        _connection_slots.release()


@snmp_bp.route(
    "/devices/<int:device_id>/snmp/discovery", methods=["GET", "POST", "DELETE"]
)
@login_required
def discovery(device_id):
    from flask import current_app
    from models import SnmpDiscovery
    from services.permissions import can_view_map
    from services import snmp_jobs, snmp_discovery

    device = db.session.get(Device, device_id)
    if not device or not can_view_map(device.map_id):
        return jsonify(error="Access denied"), 403
    if request.method != "GET" and not can_edit_snmp_map(device.map_id):
        return jsonify(error="Access denied"), 403
    row = db.session.get(SnmpDiscovery, device_id)
    if request.method == "POST":
        try:
            token = snmp_jobs.start(current_app._get_current_object(), device)
            return jsonify(token=token, status="queued"), 202
        except ValueError as error:
            return jsonify(error=str(error)), 409
        except Exception:
            db.session.rollback()
            return jsonify(error="Cannot start discovery"), 503
    if request.method == "DELETE" and row:
        from models import Map

        Map.query.filter_by(id=device.map_id).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        row = db.session.get(SnmpDiscovery, device_id)
        data = request.get_json(silent=True)
        if not row:
            db.session.rollback()
            return jsonify(error="Discovery no longer exists"), 404
        if not isinstance(data, dict):
            return jsonify(error="Expected a JSON object"), 400
        if data.get("token") != row.token:
            return jsonify(error="Discovery has changed"), 409
        SnmpDiscovery.query.filter_by(device_id=device_id, token=row.token).filter(
            SnmpDiscovery.status.in_(["queued", "running"])
        ).update(
            dict(status="cancelled", updated_at=datetime.now()),
            synchronize_session=False,
        )
        from services.snmp_batches import record_outcome

        record_outcome(device_id, data["token"], device.map_id)
        db.session.commit()
        db.session.expire_all()
        row = db.session.get(SnmpDiscovery, device_id)
    if not row:
        return jsonify(status="idle", neighbors=[])
    # Recompute matching against the current map. Stored suggestions may have become stale.
    results = dict(row.results or {})
    results.pop("_requested_map_id", None)
    results.pop("_periodic", None)
    results.pop("created_identities", None)
    results.pop("topology_batches", None)
    results["neighbors"] = snmp_discovery.match_topology(
        device,
        results.get("neighbors", []),
        results.pop("ignored_keys", []),
        results.pop("created_devices", {}),
    )
    results["unconfirmed_links"] = snmp_discovery.unconfirmed_links(
        device, results["neighbors"]
    )
    return jsonify(
        **results,
        token=row.token,
        status=row.status,
        error=row.error,
        updated_at=row.updated_at.isoformat(),
    )


@snmp_bp.put("/devices/<int:device_id>/snmp/discovery/ignored")
@login_required
def ignore_discovered_neighbor(device_id):
    from models import SnmpDiscovery, Map
    from services import snmp_discovery

    device = editable_device(device_id)
    if not device:
        return jsonify(error="Access denied"), 403
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or set(data) != {"token", "index", "ignored"}:
        return jsonify(error="Invalid ignore request"), 400
    if type(data["index"]) is not int or type(data["ignored"]) is not bool:
        return jsonify(error="Invalid ignore request"), 400
    # Serialize edits on the same map, including a simultaneous discovery restart.
    Map.query.filter_by(id=device.map_id).update(
        {Map.id: Map.id}, synchronize_session=False
    )
    db.session.expire_all()
    if not can_edit_snmp_map(device.map_id):
        db.session.rollback()
        return jsonify(error="Access denied"), 403
    row = db.session.get(SnmpDiscovery, device_id)
    if not row or row.token != data["token"] or row.status != "complete":
        db.session.rollback()
        return jsonify(error="Discovery has changed; refresh results"), 409
    results = dict(row.results or {})
    neighbors = results.get("neighbors", [])
    if not 0 <= data["index"] < len(neighbors):
        db.session.rollback()
        return jsonify(error="Invalid discovery index"), 400
    key = snmp_discovery.result_key(neighbors[data["index"]])
    keys = set(results.get("ignored_keys", []))
    if data["ignored"]:
        keys.add(key)
    else:
        keys.discard(key)
    if len(keys) > 5000:
        db.session.rollback()
        return (
            jsonify(error="Too many ignored results; restore older entries first"),
            400,
        )
    changed = SnmpDiscovery.query.filter_by(
        device_id=device_id, token=data["token"], status="complete"
    ).update(
        {SnmpDiscovery.results: {**results, "ignored_keys": sorted(keys)}},
        synchronize_session=False,
    )
    if not changed:
        db.session.rollback()
        return jsonify(error="Discovery has changed; refresh results"), 409
    db.session.commit()
    from services.notifications import notify_snmp_discovery_updated

    notify_snmp_discovery_updated(device.map_id, device_id)
    return jsonify(ignored=data["ignored"], key=key)


@snmp_bp.post("/devices/<int:device_id>/snmp/discovery/links")
@login_required
def confirm_discovered_links(device_id):
    from models import SnmpDiscovery, Map, Link
    from services import snmp_discovery, link_service
    from services.map_service import invalidate_map_elements_cache
    from services.notifications import notify_link_created

    device = editable_device(device_id)
    if not device:
        return jsonify(error="Access denied"), 403
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or set(data) - {"token", "selections"}:
        return jsonify(error="Invalid confirmation"), 400
    selections = data.get("selections")
    if not isinstance(selections, list) or not 1 <= len(selections) <= 500:
        return jsonify(error="Select 1 to 500 results"), 400
    try:
        # Serialize confirmations per map, including reversed discovery on the other endpoint.
        Map.query.filter_by(id=device.map_id).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        if not can_edit_snmp_map(device.map_id):
            db.session.rollback()
            return jsonify(error="Access denied"), 403
        job = db.session.get(SnmpDiscovery, device_id)
        if not job or job.token != data.get("token") or job.status != "complete":
            raise ValueError("Discovery has changed; refresh results")
        rows = snmp_discovery.match_topology(device, job.results.get("neighbors", []))
        created, existing, selected = [], [], set()
        for item in selections:
            if not isinstance(item, dict) or set(item) - {"index", "target_device_id"}:
                raise ValueError("Invalid selection")
            index = item.get("index")
            if (
                type(index) is not int
                or index in selected
                or not 0 <= index < len(rows)
            ):
                raise ValueError("Invalid discovery index")
            selected.add(index)
            row = rows[index]
            if snmp_discovery.result_key(row) in (job.results or {}).get(
                "ignored_keys", []
            ):
                raise ValueError("Restore the ignored result before creating a link")
            target_id = item.get("target_device_id", row["target_device_id"])
            if type(target_id) is not int or target_id == device_id:
                raise ValueError("Choose an existing target device")
            target = db.session.get(Device, target_id)
            if not target or target.map_id != device.map_id:
                raise ValueError("Target belongs to another map")
            local, remote = row["local_port"], row["remote_port"]
            if not local or not remote or max(len(local), len(remote)) > 32:
                raise ValueError(
                    "Ports are missing or exceed the current link port length"
                )
            links = (
                Link.query.filter_by(map_id=device.map_id)
                .filter(
                    db.or_(
                        db.and_(
                            Link.source_device_id == device_id,
                            Link.target_device_id == target_id,
                            Link.source_interface == local,
                            Link.target_interface == remote,
                        ),
                        db.and_(
                            Link.source_device_id == target_id,
                            Link.target_device_id == device_id,
                            Link.source_interface == remote,
                            Link.target_interface == local,
                        ),
                    )
                )
                .all()
            )
            if links:
                existing.extend(link.id for link in links)
                continue
            link = link_service.create_link(
                device.map_id,
                device_id,
                target_id,
                src_iface=local,
                tgt_iface=remote,
                commit=False,
            )
            created.append(link)
        db.session.commit()
    except ValueError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 400
    except Exception:
        db.session.rollback()
        return jsonify(error="Could not create discovered links"), 500
    invalidate_map_elements_cache(device.map_id)
    link_payloads = []
    for link in created:
        payload = {
            key: getattr(link, key)
            for key in (
                "id",
                "source_device_id",
                "target_device_id",
                "source_interface",
                "target_interface",
                "link_type",
                "line_color",
                "line_width",
                "line_style",
                "font_size",
                "enabled",
                "manual_route",
            )
        }
        link_payloads.append(payload)
        notify_link_created(device.map_id, payload)
    return jsonify(
        created=[link.id for link in created], existing=existing, links=link_payloads
    )


@snmp_bp.post("/devices/<int:device_id>/snmp/discovery/topology/<action>")
@login_required
def discovered_topology(device_id, action):
    from services import snmp_topology
    from flask import url_for, current_app
    from services.map_service import invalidate_map_elements_cache
    from services.notifications import _notify

    if action not in {"preview", "confirm"}:
        return jsonify(error="Unknown topology action"), 404
    source = editable_device(device_id)
    if not source:
        return jsonify(error="Access denied"), 403
    map_id = source.map_id
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="Expected a JSON object"), 400
    try:
        source = snmp_topology.lock_source(device_id, map_id)
        plan = snmp_topology.prepare(source, data)
        if action == "preview" and not plan["replayed"]:
            response = dict(
                summary=plan["summary"],
                review=plan["review"],
                request_id=plan["request_id"],
                updates=[r["update"] for r in plan["rows"] if r["update"]],
            )
            db.session.rollback()
            return jsonify(response)
        if (
            action == "confirm"
            and not plan["replayed"]
            and data.get("review") != plan["review"]
        ):
            raise snmp_topology.StaleReview(
                "Review has changed; preview the batch again"
            )
        result = snmp_topology.apply(plan)
        if action == "preview":
            db.session.rollback()
        else:
            db.session.commit()
    except snmp_topology.StaleReview as error:
        db.session.rollback()
        return jsonify(error=str(error)), 409
    except ValueError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 400
    except Exception:
        db.session.rollback()
        current_app.logger.exception("Discovery topology batch failed")
        return jsonify(error="Could not create discovery topology"), 500

    devices = []
    for device in result["devices"]:
        dtype = device.type
        devices.append(
            dict(
                id=device.id,
                name=device.name,
                ips=[ip.ip_address for ip in device.ips],
                type_id=device.type_id,
                group_id=device.group_id,
                font_size=device.font_size,
                monitoring_enabled=device.monitoring_enabled,
                status=device.status,
                pos_x=device.pos_x,
                pos_y=device.pos_y,
                iconUrl=(
                    (
                        url_for(
                            "static", filename=f"uploads/icons/{dtype.icon_filename}"
                        )
                        + f"?v={dtype.id}"
                    )
                    if dtype and dtype.icon_filename
                    else None
                ),
                width=dtype.width if dtype else None,
                height=dtype.height if dtype else None,
            )
        )

    def serialize_link(link):
        return {
            key: getattr(link, key)
            for key in (
                "id",
                "source_device_id",
                "target_device_id",
                "source_interface",
                "target_interface",
                "link_type",
                "line_color",
                "line_width",
                "line_style",
                "font_size",
                "enabled",
                "manual_route",
            )
        }

    links = [serialize_link(link) for link in result["links"]]
    updated_links = [serialize_link(link) for link in result.get("updated_links", [])]
    payload = dict(
        devices=devices,
        links=links,
        updated_links=updated_links,
        summary=result["receipt"]["summary"],
        request_id=plan["request_id"],
        source_device_id=device_id,
        replayed=result["replayed"],
    )
    if not result["replayed"]:
        invalidate_map_elements_cache(map_id)
        try:
            _notify(map_id, "snmp_topology_created", payload)
            if payload["summary"].get("detached_bindings") or payload["summary"].get(
                "rebound_bindings"
            ):
                _notify(map_id, "snmp_bindings_updated", {})
            _notify(map_id, "snmp_discovery_updated", {"device_id": device_id})
        except Exception:
            current_app.logger.warning(
                "Discovery topology notification delivery failed"
            )
    return jsonify(payload)


@snmp_bp.route("/interfaces/<int:interface_id>/snmp/monitor", methods=["GET", "PUT"])
@login_required
def interface_monitor(interface_id):
    import time
    from models import SnmpInterface, SnmpInterfaceMonitor
    from services.permissions import can_view_map
    from services import snmp_monitoring

    interface = db.session.get(SnmpInterface, interface_id)
    if not interface or not can_view_map(interface.device.map_id):
        return jsonify(error="Access denied"), 403
    monitor = db.session.get(SnmpInterfaceMonitor, interface_id)
    if request.method == "PUT":
        if not can_edit_snmp_map(interface.device.map_id):
            return jsonify(error="Access denied"), 403
        from models import Map

        expected_map = interface.device.map_id
        changed = Map.query.filter_by(id=expected_map, is_locked=False).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        interface = db.session.get(SnmpInterface, interface_id)
        if (
            not changed
            or not interface
            or interface.device.map_id != expected_map
            or not can_edit_snmp_map(expected_map)
        ):
            db.session.rollback()
            return jsonify(error="Map or interface has changed"), 409
        monitor = db.session.get(SnmpInterfaceMonitor, interface_id)
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or set(data) - {"enabled", "speed_override"}:
            return jsonify(error="Invalid monitoring settings"), 400
        if "enabled" in data and type(data["enabled"]) is not bool:
            return jsonify(error="Invalid enabled flag"), 400
        speed = data.get("speed_override", monitor.speed_override if monitor else None)
        if speed is not None and (
            type(speed) is not int or not 1 <= speed <= 10000000000000
        ):
            return jsonify(error="Invalid speed override"), 400
        if data.get("enabled"):
            try:
                settings.resolve(interface.device)
            except ValueError as error:
                return jsonify(error=str(error)), 400
            if not interface.active:
                return jsonify(error="Refresh interface inventory first"), 400
        if monitor is None:
            monitor = SnmpInterfaceMonitor(interface_id=interface_id)
            db.session.add(monitor)
        if "enabled" in data:
            monitor.standalone = data["enabled"]
        if monitor.speed_override != speed:
            monitor.baseline = None
        monitor.speed_override = speed
        monitor.next_poll = time.time() + (interface.device_id % 10)
        db.session.commit()
    global_profile = settings.profile()
    options = {
        **settings.DEFAULTS,
        **(global_profile.options if global_profile else {}),
    }
    return jsonify(
        interface_id=interface_id,
        enabled=bool(monitor and monitor.standalone),
        collecting=bool(monitor and snmp_monitoring.enabled(monitor)),
        speed_override=monitor.speed_override if monitor else None,
        metrics=snmp_monitoring.current(monitor, options["stale_seconds"]),
    )


@snmp_bp.route("/links/<int:link_id>/snmp", methods=["GET", "PUT"])
@login_required
def link_monitor(link_id):
    import time
    from models import Link, SnmpInterface, SnmpInterfaceMonitor, SnmpLinkInterface
    from services.permissions import can_view_map
    from services import snmp_monitoring

    link = db.session.get(Link, link_id)
    if not link or not can_view_map(link.map_id):
        return jsonify(error="Access denied"), 403
    if request.method == "PUT":
        if not can_edit_snmp_map(link.map_id):
            return jsonify(error="Access denied"), 403
        from models import Map

        expected_map = link.map_id
        changed = Map.query.filter_by(id=expected_map, is_locked=False).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        link = db.session.get(Link, link_id)
        if (
            not changed
            or not link
            or link.map_id != expected_map
            or not can_edit_snmp_map(expected_map)
        ):
            db.session.rollback()
            return jsonify(error="Map or connection has changed"), 409
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or not data or set(data) - {"source", "target"}:
            return jsonify(error="Invalid link monitoring settings"), 400
        for side, values in data.items():
            if (
                not isinstance(values, dict)
                or set(values) - {"interface_id", "enabled"}
                or type(values.get("enabled")) is not bool
            ):
                db.session.rollback()
                return jsonify(error="Invalid endpoint settings"), 400
            interface_id = values.get("interface_id")
            if interface_id is None and not values["enabled"]:
                binding = db.session.get(SnmpLinkInterface, (link_id, side))
                if binding is not None:
                    db.session.delete(binding)
                continue
            interface = (
                db.session.get(SnmpInterface, interface_id)
                if type(interface_id) is int
                else None
            )
            expected = (
                link.source_device_id if side == "source" else link.target_device_id
            )
            if not interface or interface.device_id != expected:
                db.session.rollback()
                return jsonify(error="Interface does not belong to endpoint"), 400
            if values["enabled"]:
                try:
                    settings.resolve(interface.device)
                except ValueError as error:
                    db.session.rollback()
                    return jsonify(error=str(error)), 400
                if not interface.active:
                    db.session.rollback()
                    return jsonify(error="Refresh interface inventory first"), 400
            binding = db.session.get(SnmpLinkInterface, (link_id, side))
            if binding is None:
                binding = SnmpLinkInterface(link_id=link_id, side=side)
                db.session.add(binding)
            binding.interface_id, binding.enabled = interface_id, values["enabled"]
            monitor = db.session.get(SnmpInterfaceMonitor, interface_id)
            if monitor is None:
                db.session.add(
                    SnmpInterfaceMonitor(
                        interface_id=interface_id,
                        standalone=False,
                        next_poll=time.time() + expected % 10,
                    )
                )
        db.session.commit()
        from services.notifications import notify_snmp_bindings_updated

        notify_snmp_bindings_updated(link.map_id)
    global_profile = settings.profile()
    options = {
        **settings.DEFAULTS,
        **(global_profile.options if global_profile else {}),
    }
    endpoints = {}
    for binding in link.snmp_bindings:
        monitor = db.session.get(SnmpInterfaceMonitor, binding.interface_id)
        endpoints[binding.side] = dict(
            interface_id=binding.interface_id,
            name=binding.interface.name,
            device_name=binding.interface.device.name,
            lag_inventory=(binding.interface.details or {}).get("lag"),
            enabled=binding.enabled,
            metrics=snmp_monitoring.current(monitor, options["stale_seconds"]),
        )
    return jsonify(link_id=link_id, endpoints=endpoints)


@snmp_bp.post("/devices/<int:device_id>/snmp/lag/accept")
@login_required
def accept_lag_inventory(device_id):
    from models import Map, SnmpDeviceSchedule
    from services import snmp_lag_comparison
    from services.notifications import notify_snmp_inventory_updated

    device = editable_device(device_id)
    if not device:
        return jsonify(error="Access denied"), 403
    map_id = device.map_id
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify(error="Invalid request"), 400
    try:
        changed = Map.query.filter_by(id=map_id, is_locked=False).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        device = editable_device(device_id)
        if not changed or not device or device.map_id != map_id:
            db.session.rollback()
            return jsonify(error="Access denied"), 403
        row = (
            SnmpDeviceSchedule.query.filter_by(device_id=device_id)
            .populate_existing()
            .with_for_update()
            .first()
        )
        if not row:
            raise ValueError("Refresh interface inventory first")
        result = snmp_lag_comparison.acknowledge(row, body.get("fingerprint"))
        db.session.commit()
    except ValueError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 409
    notify_snmp_inventory_updated(map_id, device_id)
    return jsonify(lag_comparison=result)


@snmp_bp.get("/interfaces/<int:interface_id>/snmp/history")
@login_required
def interface_history(interface_id):
    from datetime import timedelta
    from models import SnmpInterface
    from services.permissions import can_view_map
    from services import snmp_monitoring

    interface = db.session.get(SnmpInterface, interface_id)
    if not interface or not can_view_map(interface.device.map_id):
        return jsonify(error="Access denied"), 403
    global_profile = settings.profile()
    options = {
        **settings.DEFAULTS,
        **(global_profile.options if global_profile else {}),
    }
    try:
        end = (
            datetime.fromtimestamp(float(request.args["end"]))
            if "end" in request.args
            else datetime.now()
        )
        start = (
            datetime.fromtimestamp(float(request.args["start"]))
            if "start" in request.args
            else end - timedelta(hours=24)
        )
        points = int(request.args.get("points", 500))
        if (
            not 10 <= points <= 1000
            or not start < end
            or end > datetime.now() + timedelta(seconds=5)
            or start
            < datetime.now() - timedelta(days=options["retention_days"], seconds=5)
        ):
            raise ValueError()
    except (ValueError, TypeError, OverflowError, OSError):
        return jsonify(error="Invalid history period or point count"), 400
    individual = settings.profile(interface.device_id)
    interval = options["poll_interval"]
    if individual and individual.mode == "individual":
        interval = individual.options.get("poll_interval", interval)
    kind = request.args.get("kind", "metrics")
    if kind not in {"metrics", "states"}:
        return jsonify(error="Invalid history kind"), 400
    if kind == "states":
        return jsonify(
            interface_id=interface_id,
            poll_interval=interval,
            **snmp_monitoring.state_history(
                interface_id, start, end, points, options["stale_seconds"]
            ),
        )
    return jsonify(
        interface_id=interface_id,
        poll_interval=interval,
        points=snmp_monitoring.history(interface_id, start, end, points),
    )


@snmp_bp.get("/snmp/diagnostics")
@login_required
def snmp_diagnostics():
    from flask import current_app

    if not current_user.is_admin:
        return jsonify(error="Access denied"), 403
    scheduler = current_app.extensions.get("snmp_scheduler")
    return jsonify(
        running=bool(scheduler and scheduler.thread.is_alive()),
        health=dict(scheduler.health) if scheduler else {},
    )


@snmp_bp.get("/map/<int:map_id>/snmp/events")
@login_required
def snmp_events(map_id):
    from models import Map, SnmpEvent, SnmpInterface
    from services.permissions import can_view_map

    if not db.session.get(Map, map_id) or not can_view_map(map_id):
        return jsonify(error="Access denied"), 403
    try:
        before = int(request.args.get("before", 0))
        limit = int(request.args.get("limit", 50))
        device_id = int(request.args.get("device_id", 0))
        if (
            not 0 <= before < 2**63
            or not 0 <= device_id < 2**63
            or not 1 <= limit <= 100
        ):
            raise ValueError()
    except ValueError:
        return jsonify(error="Invalid event query"), 400
    query = (
        db.session.query(SnmpEvent, Device.name, SnmpInterface.name)
        .join(Device, Device.id == SnmpEvent.device_id)
        .outerjoin(SnmpInterface, SnmpInterface.id == SnmpEvent.interface_id)
        .filter(Device.map_id == map_id)
    )
    if before:
        query = query.filter(SnmpEvent.id < before)
    if device_id:
        query = query.filter(SnmpEvent.device_id == device_id)
    rows = query.order_by(SnmpEvent.id.desc()).limit(limit + 1).all()
    events = [
        dict(
            id=e.id,
            device_id=e.device_id,
            device_name=device,
            interface_id=e.interface_id,
            interface_name=interface,
            kind=e.kind,
            previous=e.previous,
            state=e.state,
            severity=e.severity,
            details=e.details,
            created_at=e.created_at,
        )
        for e, device, interface in rows[:limit]
    ]
    return jsonify(
        events=events, next_before=events[-1]["id"] if len(rows) > limit else None
    )


@snmp_bp.get("/map/<int:map_id>/snmp")
@login_required
def map_metrics(map_id):
    from models import Map, Link, SnmpLinkInterface, SnmpInterface
    from sqlalchemy.orm import selectinload
    from services.permissions import can_view_map
    from services import snmp_monitoring

    if not db.session.get(Map, map_id) or not can_view_map(map_id):
        return jsonify(error="Access denied"), 403
    global_profile = settings.profile()
    options = {
        **settings.DEFAULTS,
        **(global_profile.options if global_profile else {}),
    }
    bindings = (
        SnmpLinkInterface.query.join(Link)
        .filter(Link.map_id == map_id)
        .options(
            selectinload(SnmpLinkInterface.interface).selectinload(
                SnmpInterface.monitor
            ),
            selectinload(SnmpLinkInterface.interface).selectinload(
                SnmpInterface.link_bindings
            ),
        )
        .all()
    )
    interfaces = {}
    links = {}
    for binding in bindings:
        interface = binding.interface
        interfaces[interface.id] = dict(
            interface_id=interface.id,
            metrics=snmp_monitoring.current(
                interface.monitor, options["stale_seconds"]
            ),
        )
        links.setdefault(binding.link_id, {})[binding.side] = dict(
            interface_id=interface.id, enabled=binding.enabled, name=interface.name
        )
    return jsonify(
        map_id=map_id,
        links=[dict(id=lid, endpoints=endpoints) for lid, endpoints in links.items()],
        interfaces=list(interfaces.values()),
        warning_percent=options["warning_percent"],
        critical_percent=options["critical_percent"],
        stale_seconds=options["stale_seconds"],
    )
