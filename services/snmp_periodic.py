"""Persistent due times planned by the existing SNMP host leader, no new poller."""

import time
from collections import defaultdict
from sqlalchemy.orm import selectinload
from models import (
    Device,
    Map,
    SnmpConfiguration,
    SnmpDeviceSchedule,
    SnmpDiscovery,
    SnmpInterface,
    db,
)
from services import snmp_configuration as settings, snmp_jobs, snmp_inventory

TICK_SECONDS = 30
PLAN_LIMIT = 100


def selected(options, device):
    return bool(
        options.get("access_allowed", True)
        and options["enabled"]
        and options.get("periodic_polling", True)
        and options["reconciliation_enabled"]
        and (
            device.map_id in options["reconciliation_map_ids"]
            or device.id in options["reconciliation_device_ids"]
        )
    )


def discovery_allowed(device):
    profile = settings.profile()
    return selected(
        {**settings.DEFAULTS, **(profile.options if profile else {})}, device
    )


def plan(app, *, now=None, force=False):
    now = time.time() if now is None else now
    if (
        not force
        and now - app.extensions.get("snmp_periodic_planned", 0) < TICK_SECONDS
    ):
        return
    with app.app_context():
        profile = settings.profile()
        options = {**settings.DEFAULTS, **(profile.options if profile else {})}
        if not options["access_allowed"] or not options["enabled"] or not options["periodic_polling"]:
            app.extensions["snmp_periodic_planned"] = now
            return
        discovery_scope = db.or_(
            Device.map_id.in_(options["reconciliation_map_ids"]),
            Device.id.in_(options["reconciliation_device_ids"]),
        )
        known_inventory = SnmpInterface.query.filter(
            SnmpInterface.device_id == Device.id
        ).exists()
        explicit_polling = SnmpConfiguration.query.filter(
            SnmpConfiguration.device_id == Device.id,
            SnmpConfiguration.options["periodic_polling"].as_boolean().is_(True),
            SnmpConfiguration.mode != "disabled",
        ).exists()
        inventory_scope = db.or_(explicit_polling, known_inventory) if options["interface_refresh_enabled"] else explicit_polling
        candidates = [inventory_scope]
        if options["reconciliation_enabled"]:
            candidates.append(discovery_scope)
        # Seed at most 1000 new rows per tick, without loading every device's inventory.
        ids = [
            did
            for (did,) in db.session.query(Device.id)
            .outerjoin(SnmpDeviceSchedule, SnmpDeviceSchedule.device_id == Device.id)
            .filter(SnmpDeviceSchedule.device_id.is_(None), db.or_(*candidates))
            .order_by(Device.id)
            .limit(1000)
            .all()
        ]
        db.session.add_all(
            [
                SnmpDeviceSchedule(
                    device_id=did,
                    next_discovery=now
                    + (did * 97 % min(options["reconciliation_interval"], 300)),
                    next_inventory=now
                    + (did * 97 % min(options["interface_refresh"], 300)),
                )
                for did in ids
            ]
        )
        db.session.commit()
        for kind, predicate, enabled in [
            ("discovery", discovery_scope, options["reconciliation_enabled"]),
            ("inventory", inventory_scope, True),
        ]:
            if not enabled:
                continue
            due = getattr(SnmpDeviceSchedule, "next_" + kind)
            ids = (
                db.session.query(Device.id, Device.map_id)
                .join(SnmpDeviceSchedule, SnmpDeviceSchedule.device_id == Device.id)
                .join(Map, Map.id == Device.map_id)
                .filter(predicate, due <= now, Map.is_locked.is_(False))
                .order_by(due, Device.id)
                .limit(PLAN_LIMIT)
                .all()
            )
            groups = defaultdict(list)
            for did, mid in ids:
                groups[mid].append(did)
            for mid, device_ids in groups.items():
                if not Map.query.filter_by(id=mid, is_locked=False).update(
                    {Map.id: Map.id}, synchronize_session=False
                ):
                    db.session.rollback()
                    continue
                db.session.expire_all()
                devices = (
                    Device.query.filter(Device.map_id == mid, Device.id.in_(device_ids))
                    .options(selectinload(Device.ips))
                    .all()
                )
                schedules = {
                    row.device_id: row
                    for row in SnmpDeviceSchedule.query.filter(
                        SnmpDeviceSchedule.device_id.in_(device_ids)
                    ).all()
                }
                profiles = {
                    row.device_id: row
                    for row in SnmpConfiguration.query.filter(
                        SnmpConfiguration.device_id.in_(device_ids)
                    ).all()
                }
                jobs = {
                    row.device_id: row
                    for row in SnmpDiscovery.query.filter(
                        SnmpDiscovery.device_id.in_(device_ids)
                    ).all()
                }
                global_profile = settings.profile()
                for device in devices:
                    row = schedules[device.id]
                    try:
                        config = settings.resolve_monitoring(
                            device,
                            global_row=global_profile,
                            individual_row=profiles.get(device.id),
                        )
                    except ValueError:
                        setattr(row, "next_" + kind, now + 300)
                        continue
                    interval = (
                        config["reconciliation_interval"]
                        if kind == "discovery"
                        else config["interface_refresh"]
                    )
                    next_due = getattr(row, "next_" + kind)
                    job = jobs.get(device.id)
                    if (
                        kind == "discovery"
                        and job
                        and job.status not in {"queued", "running", "idle"}
                    ):
                        next_due = max(next_due, job.updated_at.timestamp() + interval)
                    elif kind == "inventory" and row.inventory_attempt:
                        delay = (
                            min(interval, 60 * 2 ** min(row.inventory_failures or 0, 6))
                            if row.inventory_failures
                            else interval
                        )
                        next_due = max(next_due, row.inventory_updated + delay)
                    elif next_due == 0:
                        next_due = now + (device.id * 97 % min(interval, 300))
                    setattr(row, "next_" + kind, next_due)
                    if next_due > now:
                        continue
                    try:
                        if kind == "discovery":
                            snmp_jobs.reserve(
                                device.id,
                                priority=-1,
                                map_id=mid,
                                existing_row=job,
                                periodic=True,
                            )
                        else:
                            snmp_inventory.reserve(device, automatic=True, queued=True)
                        setattr(row, "next_" + kind, now + interval)
                    except ValueError:
                        setattr(row, "next_" + kind, now + 60)
                db.session.commit()
        app.extensions["snmp_periodic_planned"] = now
