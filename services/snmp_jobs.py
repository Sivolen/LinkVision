"""Bounded discovery and inventory jobs, dispatched by the existing host leader."""

import asyncio
import threading
import time
from datetime import datetime, timedelta
from uuid import uuid4

from models import (
    Device,
    Map,
    SnmpDeviceSchedule,
    SnmpDiscovery,
    SnmpDiscoveryBatch,
    SnmpDiscoveryBatchItem,
    SnmpInterface,
    db,
)
from services import snmp_alerts, snmp_configuration, snmp_discovery, snmp_inventory
from services.notifications import notify_snmp_discovery_updated
from services.snmp_logging import failure, snmp_logger

try:
    from eventlet import patcher

    _threading = (
        patcher.original("threading")
        if patcher.is_monkey_patched("thread")
        else threading
    )
except ImportError:
    _threading = threading

_slots = _threading.BoundedSemaphore(4)


def _start_worker(worker, *args):
    # dispatch reserves one of four slots before creating a native thread.
    # Eventlet's patched ThreadPoolExecutor would run asyncio on green threads
    # sharing the scheduler's already-running event loop.
    thread = _threading.Thread(
        target=worker, args=args, name="snmp-discovery", daemon=True
    )
    thread.start()


_UNLOADED = object()


def reserve(device_id, priority=1, map_id=None, existing_row=_UNLOADED, periodic=False):
    """Reserve one durable job. Caller serializes map changes and commits."""
    row = (
        db.session.get(SnmpDiscovery, device_id)
        if existing_row is _UNLOADED
        else existing_row
    )
    cutoff = datetime.now() - timedelta(minutes=5)
    if row and (
        row.status == "queued" or (row.status == "running" and row.updated_at >= cutoff)
    ):
        raise ValueError("Discovery already running")
    token = str(uuid4())
    if row is None:
        row = SnmpDiscovery(device_id=device_id, results={})
        db.session.add(row)
    row.token, row.status, row.error, row.updated_at = (
        token,
        "queued",
        None,
        datetime.now(),
    )
    row.priority = priority
    row.results = {**(row.results or {}), "_periodic": periodic}
    if map_id is not None:
        row.results = {**(row.results or {}), "_requested_map_id": map_id}
    return token


def start(app, device):
    # Only queue on request threads; the existing host leader dispatches all jobs.
    snmp_configuration.resolve(device)

    map_id, device_id = device.map_id, device.id
    try:
        Map.query.filter_by(id=map_id).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        current = db.session.get(Device, device_id)
        map_obj = db.session.get(Map, map_id)
        if not current or current.map_id != map_id or not map_obj or map_obj.is_locked:
            raise ValueError("Map is locked or source changed")
        token = reserve(device_id, map_id=map_id)
        db.session.commit()
        snmp_logger.info(
            "Discovery queued device_id=%s map_id=%s token=%s", device_id, map_id, token
        )
        return token
    except Exception:
        db.session.rollback()
        raise


def dispatch(app):
    """Called exclusively by the existing SNMP scheduler's elected host leader."""
    with app.app_context():
        if time.time() - app.extensions.get("snmp_batch_cleanup", 0) >= 3600:
            expired = db.select(SnmpDiscoveryBatch.id).where(
                SnmpDiscoveryBatch.created_at < datetime.now() - timedelta(days=30),
                SnmpDiscoveryBatch.status.notin_(["queued", "running"]),
            )
            SnmpDiscoveryBatchItem.query.filter(
                SnmpDiscoveryBatchItem.batch_id.in_(expired)
            ).delete(synchronize_session=False)

            SnmpDiscoveryBatch.query.filter(
                SnmpDiscoveryBatch.created_at < datetime.now() - timedelta(days=30),
                SnmpDiscoveryBatch.status.notin_(["queued", "running"]),
            ).delete(synchronize_session=False)
            db.session.commit()
            app.extensions["snmp_batch_cleanup"] = time.time()
        options = snmp_configuration.profile()
        limit = min(4, (options.options if options else {}).get("max_workers", 20))
        stale = datetime.now() - timedelta(minutes=5)
        # snmp_batches imports this job runner; defer the reverse dependency.
        from services import snmp_batches

        expired_jobs = (
            db.session.query(
                SnmpDiscovery.device_id, SnmpDiscovery.token, Device.map_id
            )
            .join(Device, Device.id == SnmpDiscovery.device_id)
            .filter(SnmpDiscovery.status == "running", SnmpDiscovery.updated_at < stale)
            .all()
        )
        SnmpDiscovery.query.filter(
            SnmpDiscovery.status == "running", SnmpDiscovery.updated_at < stale
        ).update(
            dict(
                status="failed", error="Discovery worker stopped; retry the operation"
            ),
            synchronize_session=False,
        )
        db.session.commit()
        for device_id, token, map_id in expired_jobs:
            snmp_batches.record_outcome(device_id, token, map_id)
        locked_ids = [
            mid
            for (mid,) in db.session.query(Map.id).filter(Map.is_locked.is_(True)).all()
        ]
        if locked_ids:
            locked_devices = db.select(Device.id).where(Device.map_id.in_(locked_ids))
            changed = SnmpDiscovery.query.filter(
                SnmpDiscovery.device_id.in_(locked_devices),
                SnmpDiscovery.status.in_(["queued", "running"]),
            ).update(
                dict(status="cancelled", updated_at=datetime.now()),
                synchronize_session=False,
            )
            db.session.commit()
            if changed:
                for batch in SnmpDiscoveryBatch.query.filter(
                    SnmpDiscoveryBatch.map_id.in_(locked_ids),
                    SnmpDiscoveryBatch.status.in_(["queued", "running"]),
                ).all():
                    snmp_batches.cancel(batch)

        now = time.time()
        SnmpDeviceSchedule.query.filter(
            SnmpDeviceSchedule.inventory_status == "running",
            SnmpDeviceSchedule.inventory_updated < now - snmp_inventory.LEASE_SECONDS,
        ).update(
            dict(
                inventory_status="failed",
                inventory_error="Inventory worker stopped; retry the operation",
                inventory_updated=now,
                inventory_failures=SnmpDeviceSchedule.inventory_failures + 1,
                next_inventory=now + 120,
            ),
            synchronize_session=False,
        )
        if locked_ids:
            SnmpDeviceSchedule.query.filter(
                SnmpDeviceSchedule.device_id.in_(locked_devices),
                SnmpDeviceSchedule.inventory_status.in_(["queued", "running"]),
            ).update(
                dict(
                    inventory_status="cancelled",
                    inventory_updated=now,
                    inventory_failures=SnmpDeviceSchedule.inventory_failures + 1,
                    next_inventory=now + 120,
                ),
                synchronize_session=False,
            )
        db.session.commit()
        running = (
            SnmpDiscovery.query.filter_by(status="running").count()
            + SnmpDeviceSchedule.query.filter_by(inventory_status="running").count()
        )
        capacity = max(0, limit - running)
        neighbors = (
            SnmpDiscovery.query.filter_by(status="queued")
            .order_by(
                SnmpDiscovery.priority.desc(),
                SnmpDiscovery.updated_at,
                SnmpDiscovery.device_id,
            )
            .limit(capacity)
            .all()
        )
        inventory = (
            SnmpDeviceSchedule.query.filter_by(inventory_status="queued")
            .order_by(
                SnmpDeviceSchedule.inventory_updated, SnmpDeviceSchedule.device_id
            )
            .limit(capacity)
            .all()
        )
        candidates = [
            (
                row.priority,
                row.updated_at.timestamp(),
                "discovery",
                row.device_id,
                row.token,
                (row.results or {}).get("_requested_map_id"),
            )
            for row in neighbors
        ]
        candidates.extend(
            (
                -1,
                row.inventory_updated,
                "inventory",
                row.device_id,
                row.inventory_token,
                row.inventory_map_id,
            )
            for row in inventory
        )
        candidates.sort(key=lambda item: (-item[0], item[1], item[3], item[2]))
        for _, _, kind, device_id, token, expected_map in candidates[:capacity]:
            if not _slots.acquire(blocking=False):
                break
            device = db.session.get(Device, device_id)
            if not device:
                _slots.release()
                continue
            map_id = expected_map if expected_map is not None else device.map_id
            if kind == "inventory":
                query = SnmpDeviceSchedule.query.filter_by(
                    device_id=device_id,
                    inventory_token=token,
                    inventory_status="queued",
                )
                values = dict(inventory_status="running", inventory_updated=time.time())
                worker = run_inventory
            else:
                query = SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="queued"
                )
                values = dict(status="running", updated_at=datetime.now())
                worker = run
            if device.map_id != map_id:
                query.update(
                    (
                        dict(inventory_status="cancelled")
                        if kind == "inventory"
                        else dict(status="cancelled")
                    ),
                    synchronize_session=False,
                )
                db.session.commit()
                _slots.release()
                if kind == "discovery":
                    snmp_batches.record_outcome(device_id, token, map_id)
                continue
            try:
                changed = query.update(values, synchronize_session=False)
                db.session.commit()
                if not changed:
                    _slots.release()
                    continue
                snmp_logger.info(
                    "SNMP job started kind=%s device_id=%s map_id=%s token=%s",
                    kind,
                    device_id,
                    map_id,
                    token,
                )
                _start_worker(worker, app, device_id, token, map_id)
            except Exception:
                db.session.rollback()
                _slots.release()
                if kind == "inventory":
                    SnmpDeviceSchedule.query.filter_by(
                        device_id=device_id,
                        inventory_token=token,
                        inventory_status="running",
                    ).update(dict(inventory_status="queued"), synchronize_session=False)
                else:
                    SnmpDiscovery.query.filter_by(
                        device_id=device_id, token=token, status="running"
                    ).update(dict(status="queued"), synchronize_session=False)
                db.session.commit()
        db.session.commit()


def run_inventory(app, device_id, token, map_id):
    try:
        snmp_inventory.execute(app, device_id, token, map_id)
    finally:
        _slots.release()


def run(app, device_id, token, map_id=None):
    try:
        with app.app_context():
            row = db.session.get(SnmpDiscovery, device_id)
            if not row or row.token != token or row.status != "running":
                return

            periodic = bool((row.results or {}).get("_periodic"))
            previous = dict(row.results or {})

            def cancelled():
                db.session.expire_all()
                current = db.session.get(SnmpDiscovery, device_id)
                scheduler = app.extensions.get("snmp_scheduler")

                source = db.session.get(Device, device_id)
                map_obj = db.session.get(Map, source.map_id) if source else None
                # snmp_periodic queues work through this module.
                from services.snmp_periodic import discovery_allowed
                device_profile = snmp_configuration.profile(device_id) if periodic else None

                return (
                    (periodic and (not source or not discovery_allowed(source)))
                    or (periodic and device_profile and (device_profile.mode == "disabled"
                        or device_profile.options.get("periodic_polling") is False))
                    or (scheduler and scheduler.stop_event.is_set())
                    or not map_obj
                    or map_obj.is_locked
                    or (source and map_id is not None and source.map_id != map_id)
                    or not current
                    or current.token != token
                    or current.status == "cancelled"
                )

            try:
                if cancelled():
                    raise asyncio.CancelledError()
                device = db.session.get(Device, device_id)
                resolve = snmp_configuration.resolve_monitoring if periodic else snmp_configuration.resolve
                config = resolve(device)
                interfaces = SnmpInterface.query.filter_by(
                    device_id=device_id, active=True
                ).all()
                results = asyncio.run(
                    snmp_discovery.discover(config, interfaces, cancelled)
                )
                if cancelled():
                    raise asyncio.CancelledError()
                results["neighbors"] = snmp_discovery.match_topology(
                    device, results["neighbors"]
                )
                ignored = set(previous.get("ignored_keys", []))
                before = {
                    snmp_discovery.result_key(row)
                    for row in previous.get("neighbors", [])
                    if snmp_discovery.result_key(row) not in ignored
                }
                after = {
                    snmp_discovery.result_key(row)
                    for row in results["neighbors"]
                    if snmp_discovery.result_key(row) not in ignored
                }
                baseline = "protocols" in previous
                results["scheduled"] = periodic
                results["changes"] = {
                    "baseline": baseline,
                    "added": len(after - before) if baseline else 0,
                    "missing": len(before - after) if baseline else 0,
                }
                row = db.session.get(SnmpDiscovery, device_id)
                results["ignored_keys"] = (row.results or {}).get("ignored_keys", [])
                results["created_devices"] = (row.results or {}).get(
                    "created_devices", {}
                )
                results["created_identities"] = (row.results or {}).get(
                    "created_identities", {}
                )
                changed = SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="running"
                ).update(
                    dict(
                        results=results,
                        status="complete",
                        error=None,
                        updated_at=datetime.now(),
                    ),
                    synchronize_session=False,
                )

                events = (
                    snmp_alerts.discovery(device_id, results)
                    if changed and periodic
                    else []
                )
                db.session.commit()
                snmp_alerts.publish(events)
                snmp_logger.info(
                    "Discovery complete device_id=%s token=%s neighbors=%s",
                    device_id,
                    token,
                    len(results["neighbors"]),
                )
                try:
                    notify_snmp_discovery_updated(device.map_id, device_id)
                except Exception:
                    app.logger.warning(
                        "SNMP discovery notification could not be delivered"
                    )
                return
            except asyncio.CancelledError:
                snmp_logger.info(
                    "Discovery cancelled device_id=%s token=%s", device_id, token
                )
                SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="running"
                ).update(
                    dict(status="cancelled", updated_at=datetime.now()),
                    synchronize_session=False,
                )
                db.session.commit()
                return
            except Exception as error:
                failure(
                    "Discovery", error, device_id=device_id, map_id=map_id, token=token
                )
                db.session.rollback()
                row = db.session.get(SnmpDiscovery, device_id)
                if not row or row.token != token or row.status == "cancelled":
                    return
                message = "Discovery failed; check SNMP access and protocol support"
                if isinstance(error, ValueError) and str(error) in {
                    "Neighbor discovery incomplete; no neighbors obtained",
                    "LLDP and CDP requests timed out",
                    "LLDP and CDP could not be read; previous results preserved",
                }:
                    message = str(error)
                SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="running"
                ).update(
                    dict(
                        status="failed",
                        error=message,
                        updated_at=datetime.now(),
                    ),
                    synchronize_session=False,
                )
                db.session.commit()
                return
    finally:
        try:
            with app.app_context():
                # Batch orchestration imports snmp_jobs at module initialization.
                from services.snmp_batches import record_outcome

                record_outcome(device_id, token, map_id)
        except Exception:
            app.logger.warning("SNMP batch progress could not be updated")
        _slots.release()
