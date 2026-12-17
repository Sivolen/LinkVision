"""One shared inventory lease for manual and scheduled IF-MIB refreshes."""

import asyncio
import time
from uuid import uuid4

from models import Device, Map, SnmpDeviceSchedule, SnmpInterface, db
from services import (
    snmp_configuration as settings,
    snmp_interfaces,
    snmp_lag_comparison,
)
from services.notifications import notify_snmp_inventory_updated
from services.snmp_logging import failure, snmp_logger

ACTIVE = {"queued", "running"}
LEASE_SECONDS = 600


class UnsupportedInventory(ValueError):
    pass


def public_state(row):
    return dict(
        status=row.inventory_status if row else "idle",
        last_success=row.inventory_success if row else None,
        error=row.inventory_error if row else None,
        automatic=bool(row and row.inventory_automatic),
    )


def reserve(device, *, automatic=False, queued=False):
    """Caller holds the map transaction lock; a token owns the eventual write."""
    row = (
        SnmpDeviceSchedule.query.filter_by(device_id=device.id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if row is None:
        row = SnmpDeviceSchedule(
            device_id=device.id, next_discovery=0, next_inventory=0
        )
        db.session.add(row)
    now = time.time()
    if (
        row.inventory_status == "running"
        and now - (row.inventory_updated or 0) < LEASE_SECONDS
    ):
        raise ValueError("Interface inventory is already refreshing")
    if automatic and row.inventory_status == "queued":
        raise ValueError("Interface inventory is already queued")
    row.inventory_token = str(uuid4())
    row.inventory_status = "queued" if queued else "running"
    row.inventory_map_id = device.map_id
    row.inventory_updated = now
    row.inventory_attempt = now
    row.inventory_automatic = automatic
    row.inventory_error = None
    return row


def acquire_manual(device):
    mid, did = device.map_id, device.id
    try:
        changed = Map.query.filter_by(id=mid, is_locked=False).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        source = db.session.get(Device, did)
        if not changed or not source or source.map_id != mid:
            raise ValueError("Map is locked or source changed")
        row = reserve(source)
        db.session.commit()
        return row.inventory_token
    except Exception:
        db.session.rollback()
        raise


async def controlled(coroutine, cancelled):
    task = asyncio.create_task(coroutine)
    try:
        while not task.done():
            if cancelled():
                task.cancel()
                raise asyncio.CancelledError()
            await asyncio.wait({task}, timeout=0.5)
        if cancelled():
            raise asyncio.CancelledError()
        return await task
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def execute(app, device_id, token, map_id):
    """Network I/O happens outside database locks; reconcile is a single commit."""
    with app.app_context():
        row = db.session.get(SnmpDeviceSchedule, device_id)
        if not row or row.inventory_token != token or row.inventory_status != "running":
            return False
        automatic = row.inventory_automatic

        def cancelled():
            db.session.expire_all()
            state = db.session.get(SnmpDeviceSchedule, device_id)
            source = db.session.get(Device, device_id)
            map_obj = db.session.get(Map, map_id)
            scheduler = app.extensions.get("snmp_scheduler")
            profile = settings.profile()
            options = {**settings.DEFAULTS, **(profile.options if profile else {})}
            device_profile = settings.profile(device_id) if automatic else None
            explicit_polling = bool(device_profile and device_profile.mode != "disabled"
                                    and device_profile.options.get("periodic_polling") is True)
            return (
                not state
                or state.inventory_token != token
                or state.inventory_status != "running"
                or not source
                or source.map_id != map_id
                or not map_obj
                or map_obj.is_locked
                or bool(scheduler and scheduler.stop_event.is_set())
                or (
                    automatic
                    and not (
                        options["access_allowed"] and options["enabled"] and options["periodic_polling"]
                        and (options["interface_refresh_enabled"] or explicit_polling)
                        and (not device_profile or device_profile.mode != "disabled"
                             and device_profile.options.get("periodic_polling") is not False)
                    )
                )
            )

        try:
            if cancelled():
                raise asyncio.CancelledError()
            source = db.session.get(Device, device_id)
            resolve = settings.resolve_monitoring if automatic else settings.resolve
            config = resolve(source)
            found = asyncio.run(controlled(snmp_interfaces.discover(config), cancelled))
            if cancelled():
                raise asyncio.CancelledError()
            # Serialise with manual refreshes and map changes after the WALK.
            if not Map.query.filter_by(id=map_id, is_locked=False).update(
                {Map.id: Map.id}, synchronize_session=False
            ):
                raise asyncio.CancelledError()
            db.session.expire_all()
            row = db.session.get(SnmpDeviceSchedule, device_id)
            source = db.session.get(Device, device_id)
            if (
                not row
                or row.inventory_token != token
                or row.inventory_status != "running"
                or not source
                or source.map_id != map_id
            ):
                raise asyncio.CancelledError()
            if resolve(source)["target"] != config["target"]:
                raise asyncio.CancelledError()
            if not found:
                raise UnsupportedInventory(
                    "No supported interfaces returned; inventory preserved"
                )
            snmp_interfaces.reconcile_inventory(device_id, found, commit=False)

            # The schedule JSON is also used by alert confirmation. Lock and
            # reload it before merging so concurrent metrics cannot be lost.
            row = (
                SnmpDeviceSchedule.query.filter_by(device_id=device_id)
                .populate_existing()
                .with_for_update()
                .one()
            )
            snmp_lag_comparison.observe(row)
            now = time.time()
            row.inventory_status = "complete"
            row.inventory_success = now
            row.inventory_updated = now
            row.inventory_failures = 0
            row.inventory_error = None
            row.next_inventory = now + config["interface_refresh"]
            db.session.commit()
            snmp_logger.info(
                "Interface inventory complete device_id=%s token=%s interfaces=%s",
                device_id,
                token,
                len(found),
            )
            success = True
        except (asyncio.CancelledError, settings.SnmpDisabled):
            snmp_logger.info(
                "Interface inventory cancelled device_id=%s token=%s", device_id, token
            )
            db.session.rollback()
            _finish_error(device_id, token, "cancelled", None)
            success = False
        except UnsupportedInventory:
            snmp_logger.warning(
                "Interface inventory unsupported device_id=%s token=%s",
                device_id,
                token,
            )
            db.session.rollback()
            _finish_error(
                device_id,
                token,
                "unsupported",
                "No supported interfaces returned; inventory preserved",
            )
            success = False
        except Exception as error:
            failure(
                "Interface inventory",
                error,
                device_id=device_id,
                map_id=map_id,
                token=token,
            )
            db.session.rollback()
            _finish_error(
                device_id,
                token,
                "failed",
                "Interface refresh failed; verify SNMP access and interface identity",
            )
            success = False
        try:
            notify_snmp_inventory_updated(map_id, device_id)
        except Exception:
            app.logger.warning("SNMP inventory notification delivery failed")
        return success


def _finish_error(device_id, token, status, error):
    row = db.session.get(SnmpDeviceSchedule, device_id)
    if not row or row.inventory_token != token or row.inventory_status != "running":
        return
    now = time.time()
    failures = (row.inventory_failures or 0) + 1
    SnmpDeviceSchedule.query.filter_by(
        device_id=device_id, inventory_token=token, inventory_status="running"
    ).update(
        dict(
            inventory_status=status,
            inventory_updated=now,
            inventory_error=error,
            inventory_failures=failures,
            next_inventory=now + min(3600, 60 * 2 ** min(failures, 6)),
        ),
        synchronize_session=False,
    )
    db.session.commit()
