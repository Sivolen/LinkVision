"""One SNMP scheduler per application host, tied to the existing monitor lifecycle."""

import asyncio
import os
import time
import threading
from collections import defaultdict
from pathlib import Path
from models import Device, SnmpInterface, SnmpInterfaceMonitor, SnmpConfiguration, db
from sqlalchemy.orm import selectinload
from services import snmp_configuration, snmp_monitoring
from extensions import socketio


class HostLock:
    def __init__(self, path):
        self.path = path
        self.file = None

    def acquire(self):
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self.file = open(self.path, "a+b")
        if os.name == "nt":
            import msvcrt

            self.file.seek(0)
            if os.fstat(self.file.fileno()).st_size == 0:
                self.file.write(b"0")
                self.file.flush()
            self.file.seek(0)
            try:
                msvcrt.locking(self.file.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                self.file.close()
                self.file = None
                return False
        else:
            import fcntl

            try:
                fcntl.flock(self.file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                self.file.close()
                self.file = None
                return False
        return True

    def close(self):
        if self.file:
            self.file.close()
            self.file = None


class SnmpScheduler:
    def __init__(self, app):
        self.app = app
        # Eventlet deployments need a native thread to own their asyncio event loop.
        try:
            from eventlet import patcher

            native = (
                patcher.original("threading")
                if patcher.is_monkey_patched("thread")
                else threading
            )
        except ImportError:
            native = threading
        self.stop_event = native.Event()
        self.thread = native.Thread(target=self.run, name="snmp-poller", daemon=True)
        self.last_cleanup = 0
        self.health = dict(
            leader=False,
            active_tasks=0,
            queue=0,
            interfaces=0,
            success=0,
            errors=0,
            cycle_seconds=0,
            skipped=0,
        )

    def start(self):
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self.thread.join(timeout=5)

    async def cycle(self):
        started = time.monotonic()
        with self.app.app_context():
            db.session().expire_on_commit = False
            global_profile = snmp_configuration.profile()
            options = {
                **snmp_configuration.DEFAULTS,
                **(global_profile.options if global_profile else {}),
            }
            monitors = (
                snmp_monitoring.active_monitors()
                .filter(SnmpInterfaceMonitor.next_poll <= time.time())
                .options(
                    selectinload(SnmpInterfaceMonitor.interface).selectinload(
                        SnmpInterface.link_bindings
                    )
                )
                .all()
            )
            self.health["interfaces"] = snmp_monitoring.active_monitors().count()
            groups = defaultdict(list)
            for monitor in monitors:
                groups[monitor.interface.device_id].append(monitor)
            group_ids = {
                did: [m.interface_id for m in selected]
                for did, selected in groups.items()
            }
            devices = {
                d.id: d
                for d in Device.query.filter(Device.id.in_(groups))
                .options(selectinload(Device.ips))
                .all()
            }
            profiles = {
                p.device_id: p
                for p in SnmpConfiguration.query.filter(
                    SnmpConfiguration.device_id.in_(groups)
                ).all()
            }
            self.health["queue"] = len(groups)
            semaphore = asyncio.Semaphore(options["max_workers"])

            async def collect(device_id, selected):
                async with semaphore:
                    if self.stop_event.is_set():
                        return None
                    self.health["queue"] -= 1
                    self.health["active_tasks"] += 1
                    try:
                        device = devices.get(device_id)
                        if not device:
                            self.health["skipped"] += 1
                            return None
                        try:
                            config = snmp_configuration.resolve(
                                device,
                                global_row=global_profile,
                                individual_row=profiles.get(device_id),
                            )
                        except snmp_configuration.SnmpDisabled:
                            return (
                                device_id,
                                {},
                                options["poll_interval"],
                                "monitoring_disabled",
                            )
                        except ValueError:
                            self.health["errors"] += 1
                            return (device_id, {}, options["poll_interval"], "unknown")
                        specs = []
                        by_id = {m.interface_id: m.interface for m in selected}
                        overrides = {m.interface_id: m.speed_override for m in selected}
                        member_ids = {
                            iid
                            for interface in by_id.values()
                            for iid in (interface.details or {})
                            .get("lag", {})
                            .get("member_ids", [])
                        }
                        if member_ids:
                            dependencies = (
                                SnmpInterface.query.filter(
                                    SnmpInterface.device_id == device_id,
                                    SnmpInterface.id.in_(member_ids),
                                    SnmpInterface.active.is_(True),
                                )
                                .options(selectinload(SnmpInterface.monitor))
                                .all()
                            )
                            for interface in dependencies:
                                by_id[interface.id] = interface
                                overrides[interface.id] = (
                                    interface.monitor.speed_override
                                    if interface.monitor
                                    else None
                                )
                        for interface in by_id.values():
                            details = interface.details or {}
                            lag = details.get("lag", {})
                            specs.append(
                                dict(
                                    id=interface.id,
                                    name=interface.name,
                                    if_index=interface.if_index,
                                    speed_override=overrides[interface.id],
                                    lag_member_ids=lag.get("member_ids", []),
                                    lag_is_aggregate=lag.get("is_aggregate", False),
                                    lag_membership_complete=lag.get(
                                        "membership_complete", False
                                    ),
                                    lag_parent_id=details.get("lag_parent_id"),
                                )
                            )
                        try:
                            samples = await snmp_monitoring.poll(config, specs)
                            self.health["success"] += 1
                            return (device_id, samples, config["poll_interval"], None)
                        except Exception:
                            self.health["errors"] += 1
                            return (
                                device_id,
                                {},
                                config["poll_interval"],
                                "snmp_unreachable",
                            )
                    finally:
                        self.health["active_tasks"] -= 1

            tasks = [
                asyncio.create_task(collect(did, selected))
                for did, selected in groups.items()
            ]
            pending = set(tasks)
            pending_events = []
            pending_updates = defaultdict(dict)
            last_emit = time.monotonic()

            def flush_updates(force=False):
                nonlocal last_emit
                if not force and time.monotonic() - last_emit < 0.25:
                    return
                for target_map, updates in pending_updates.items():
                    items = list(updates.values())
                    for offset in range(0, len(items), 100):
                        socketio.emit(
                            "snmp_metrics",
                            dict(
                                map_id=target_map,
                                interfaces=items[offset : offset + 100],
                            ),
                            room=f"map_{target_map}",
                        )
                pending_updates.clear()
                from services import snmp_alerts
                snmp_alerts.publish(pending_events)
                pending_events.clear()
                last_emit = time.monotonic()

            while pending:
                done, pending = await asyncio.wait(
                    pending, timeout=0.25, return_when=asyncio.FIRST_COMPLETED
                )
                if self.stop_event.is_set():
                    for task in pending:
                        task.cancel()
                    await asyncio.gather(*pending, return_exceptions=True)
                    return
                for task in done:
                    outcome = task.result()
                    if not outcome:
                        continue
                    device_id, samples, interval, error = outcome
                    # Re-read subscriptions after network I/O; disabled/deleted consumers must stay disabled.
                    selected = (
                        snmp_monitoring.active_monitors()
                        .filter(
                            SnmpInterfaceMonitor.interface_id.in_(group_ids[device_id])
                        )
                        .options(
                            selectinload(SnmpInterfaceMonitor.interface).selectinload(
                                SnmpInterface.link_bindings
                            )
                        )
                        .populate_existing()
                        .all()
                    )
                    fresh = []
                    for monitor in selected:
                        sample = samples.get(monitor.interface_id)
                        changed = sample and (
                            sample["if_index"] != monitor.interface.if_index
                            or monitor.speed_override != sample.get("speed_override")
                        )
                        if changed:
                            monitor.baseline = None
                            monitor.next_poll = time.time()
                            monitor.latest = dict(
                                state="initializing",
                                observed_at=time.time(),
                                last_success=(monitor.latest or {}).get("last_success"),
                            )
                        else:
                            fresh.append(monitor)
                    pending_events.extend(snmp_monitoring.persist(fresh, samples, interval, error, notify=False))
                    device = db.session.get(Device, device_id)
                    if device and selected:
                        metrics = [
                            dict(
                                interface_id=m.interface_id,
                                metrics=snmp_monitoring.current(
                                    m, options["stale_seconds"]
                                ),
                            )
                            for m in selected
                        ]
                        pending_updates[device.map_id].update(
                            {item["interface_id"]: item for item in metrics}
                        )
                flush_updates()
            flush_updates(force=True)
            if time.time() - self.last_cleanup >= 60:
                snmp_monitoring.cleanup(options["retention_days"])
                self.last_cleanup = time.time()
        self.health["cycle_seconds"] = round(time.monotonic() - started, 3)

    def run(self):
        lock = HostLock(
            self.app.config.get(
                "SNMP_LOCK_PATH", str(Path(self.app.instance_path) / "snmp-poller.lock")
            )
        )
        try:
            while not self.stop_event.is_set():
                if not lock.file:
                    if not lock.acquire():
                        self.stop_event.wait(2)
                        continue
                    self.health["leader"] = True
                try:
                    from services import snmp_jobs
                    from services import snmp_periodic

                    snmp_periodic.plan(self.app)
                    snmp_jobs.dispatch(self.app)
                    asyncio.run(self.cycle())
                except Exception:
                    self.health["errors"] += 1
                    self.app.logger.error("SNMP polling cycle failed")
                self.stop_event.wait(1)
        finally:
            lock.close()
            self.health["leader"] = False


def start(app):
    previous = app.extensions.get("snmp_scheduler")
    if previous and previous.thread.is_alive():
        return
    scheduler = SnmpScheduler(app)
    app.extensions["snmp_scheduler"] = scheduler
    scheduler.start()


def stop(app):
    scheduler = app.extensions.get("snmp_scheduler")
    if scheduler:
        scheduler.stop()
