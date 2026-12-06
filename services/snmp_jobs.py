"""Bounded manual discovery jobs. DB compare-and-swap prevents duplicate runs."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from threading import BoundedSemaphore
from uuid import uuid4
from models import SnmpDiscovery, Device, SnmpInterface, db
from services import snmp_configuration, snmp_discovery

_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="snmp-discovery")
_slots = BoundedSemaphore(4)
_UNLOADED = object()


def reserve(device_id, priority=1, map_id=None, existing_row=_UNLOADED):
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
    if map_id is not None:
        row.results = {**(row.results or {}), "_requested_map_id": map_id}
    return token


def start(app, device):
    # Only queue on request threads; the existing host leader dispatches all jobs.
    snmp_configuration.resolve(device)
    from models import Map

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
        return token
    except Exception:
        db.session.rollback()
        raise


def dispatch(app):
    """Called exclusively by the existing SNMP scheduler's elected host leader."""
    with app.app_context():
        import time

        if time.time() - app.extensions.get("snmp_batch_cleanup", 0) >= 3600:
            from models import SnmpDiscoveryBatch, SnmpDiscoveryBatchItem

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
        from models import Map, SnmpDiscoveryBatch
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
        running = SnmpDiscovery.query.filter_by(status="running").count()
        candidates = (
            SnmpDiscovery.query.filter_by(status="queued")
            .order_by(
                SnmpDiscovery.priority.desc(),
                SnmpDiscovery.updated_at,
                SnmpDiscovery.device_id,
            )
            .limit(max(0, limit - running))
            .all()
        )
        for row in candidates:
            if not _slots.acquire(blocking=False):
                break
            device_id, token = row.device_id, row.token
            device = db.session.get(Device, device_id)
            if not device:
                _slots.release()
                continue
            map_id = (row.results or {}).get("_requested_map_id", device.map_id)
            if device.map_id != map_id:
                row.status = "cancelled"
                db.session.commit()
                _slots.release()
                from services.snmp_batches import record_outcome

                record_outcome(device_id, token, map_id)
                continue
            try:
                changed = SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="queued"
                ).update(
                    dict(status="running", updated_at=datetime.now()),
                    synchronize_session=False,
                )
                db.session.commit()
                if not changed:
                    _slots.release()
                    continue
                _executor.submit(run, app, device_id, token, map_id)
            except Exception:
                db.session.rollback()
                _slots.release()
                SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="running"
                ).update(dict(status="queued"), synchronize_session=False)
                db.session.commit()
        db.session.commit()


def run(app, device_id, token, map_id=None):
    try:
        with app.app_context():
            row = db.session.get(SnmpDiscovery, device_id)
            if not row or row.token != token or row.status != "running":
                return

            def cancelled():
                db.session.expire_all()
                current = db.session.get(SnmpDiscovery, device_id)
                scheduler = app.extensions.get("snmp_scheduler")
                from models import Map

                source = db.session.get(Device, device_id)
                map_obj = db.session.get(Map, source.map_id) if source else None
                return (
                    (scheduler and scheduler.stop_event.is_set())
                    or not map_obj
                    or map_obj.is_locked
                    or (source and map_id is not None and source.map_id != map_id)
                    or not current
                    or current.token != token
                    or current.status == "cancelled"
                )

            try:
                device = db.session.get(Device, device_id)
                config = snmp_configuration.resolve(device)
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
                row = db.session.get(SnmpDiscovery, device_id)
                results["ignored_keys"] = (row.results or {}).get("ignored_keys", [])
                results["created_devices"] = (row.results or {}).get(
                    "created_devices", {}
                )
                results["created_identities"] = (row.results or {}).get(
                    "created_identities", {}
                )
                SnmpDiscovery.query.filter_by(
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
                db.session.commit()
                try:
                    from services.notifications import notify_snmp_discovery_updated

                    notify_snmp_discovery_updated(device.map_id, device_id)
                except Exception:
                    app.logger.warning(
                        "SNMP discovery notification could not be delivered"
                    )
                return
            except asyncio.CancelledError:
                SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="running"
                ).update(
                    dict(status="cancelled", updated_at=datetime.now()),
                    synchronize_session=False,
                )
                db.session.commit()
                return
            except Exception:
                db.session.rollback()
                row = db.session.get(SnmpDiscovery, device_id)
                if not row or row.token != token or row.status == "cancelled":
                    return
                SnmpDiscovery.query.filter_by(
                    device_id=device_id, token=token, status="running"
                ).update(
                    dict(
                        status="failed",
                        error="Discovery failed; check SNMP access and protocol support",
                        updated_at=datetime.now(),
                    ),
                    synchronize_session=False,
                )
                db.session.commit()
                return
    finally:
        try:
            with app.app_context():
                from services.snmp_batches import record_outcome

                record_outcome(device_id, token, map_id)
        except Exception:
            app.logger.warning("SNMP batch progress could not be updated")
        _slots.release()
