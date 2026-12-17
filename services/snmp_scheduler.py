"""One SNMP scheduler per application host, tied to the existing monitor lifecycle."""

import asyncio
import os
import threading
import time
from collections import defaultdict
from pathlib import Path

from sqlalchemy.orm import selectinload

from models import Device, SnmpConfiguration, SnmpInterface, SnmpInterfaceMonitor, db
from services import (
    snmp_alerts,
    snmp_configuration,
    snmp_jobs,
    snmp_monitoring,
    snmp_periodic,
)
from services.notifications import emit_background
from services.snmp_client import PollSession
from services.snmp_logging import failure


class HostLock:
    def __init__(self, path):
        self.path = path
        self.file = None

    def acquire(self):
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self.file = open(self.path, "a+b")
        # Each lock implementation is only available on its own OS.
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

    async def cycle(self, sessions=None):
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
            owns_sessions = sessions is None
            if owns_sessions:
                sessions = []
            sessions.extend(
                PollSession() for _ in range(options["max_workers"] - len(sessions))
            )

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
                            config = snmp_configuration.resolve_monitoring(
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
                            session = sessions.pop()
                            try:
                                with session.activate():
                                    samples = await snmp_monitoring.poll(config, specs)
                            finally:
                                sessions.append(session)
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
                        emit_background(
                            "snmp_metrics",
                            dict(
                                map_id=target_map,
                                interfaces=items[offset : offset + 100],
                            ),
                            room=f"map_{target_map}",
                        )
                pending_updates.clear()

                snmp_alerts.publish(pending_events)
                pending_events.clear()
                last_emit = time.monotonic()

            def persist_batch(outcomes):
                ids = [iid for did, *_ in outcomes for iid in group_ids[did]]
                selected = defaultdict(list)
                # Re-read subscriptions after network I/O; disabled consumers stay disabled.
                for monitor in (
                    snmp_monitoring.active_monitors()
                    .filter(SnmpInterfaceMonitor.interface_id.in_(ids))
                    .options(
                        selectinload(SnmpInterfaceMonitor.interface).selectinload(
                            SnmpInterface.link_bindings
                        )
                    )
                    .populate_existing()
                    .all()
                ):
                    selected[monitor.interface.device_id].append(monitor)

                batches = defaultdict(lambda: ([], {}))
                for device_id, samples, interval, error in outcomes:
                    fresh, combined_samples = batches[interval, error]
                    combined_samples.update(samples)
                    for monitor in selected[device_id]:
                        sample = samples.get(monitor.interface_id)
                        if sample and (
                            sample["if_index"] != monitor.interface.if_index
                            or monitor.speed_override != sample.get("speed_override")
                        ):
                            observed = time.time()
                            monitor.baseline = None
                            monitor.next_poll = observed
                            monitor.latest = dict(
                                state="initializing",
                                observed_at=observed,
                                last_success=(monitor.latest or {}).get("last_success"),
                            )
                        else:
                            fresh.append(monitor)
                events = []
                for (interval, error), (fresh, samples) in batches.items():
                    if fresh:
                        events.extend(
                            snmp_monitoring.persist(
                                fresh,
                                samples,
                                interval,
                                error,
                                notify=False,
                                commit=False,
                            )
                        )
                db.session.commit()
                pending_events.extend(events)
                for device_id, monitors in selected.items():
                    for monitor in monitors:
                        pending_updates[devices[device_id].map_id][
                            monitor.interface_id
                        ] = dict(
                            interface_id=monitor.interface_id,
                            metrics=snmp_monitoring.current(
                                monitor, options["stale_seconds"]
                            ),
                        )

            try:
                while pending:
                    done, pending = await asyncio.wait(
                        pending, timeout=0.25, return_when=asyncio.FIRST_COMPLETED
                    )
                    # Allow nearby responses to share one database transaction.
                    if done and pending and len(done) < 32:
                        more, pending = await asyncio.wait(pending, timeout=0.05)
                        done.update(more)
                    if self.stop_event.is_set():
                        return
                    outcomes = [outcome for task in done if (outcome := task.result())]
                    for offset in range(0, len(outcomes), 32):
                        persist_batch(outcomes[offset : offset + 32])
                    flush_updates()
            finally:
                for task in pending:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                if owns_sessions:
                    for session in sessions:
                        session.close()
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
            while not self.stop_event.is_set() and not lock.acquire():
                self.stop_event.wait(2)
            if lock.file:
                self.health["leader"] = True
                asyncio.run(self.run_cycles())
        finally:
            lock.close()
            self.health["leader"] = False

    async def run_cycles(self):
        sessions = []
        refresh_at = time.monotonic() + 300
        try:
            while not self.stop_event.is_set():
                # Bound PySNMP's target/USM caches across inventory turnover.
                if time.monotonic() >= refresh_at:
                    for session in sessions:
                        session.close()
                    sessions.clear()
                    refresh_at = time.monotonic() + 300
                try:
                    snmp_periodic.plan(self.app)
                    snmp_jobs.dispatch(self.app)
                    from services.network_discovery import dispatch as dispatch_network
                    dispatch_network(self.app)
                    await self.cycle(sessions)
                except Exception as error:
                    self.health["errors"] += 1
                    failure("Polling cycle", error)
                if not self.stop_event.is_set():
                    await asyncio.sleep(1)
        finally:
            for session in sessions:
                session.close()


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
