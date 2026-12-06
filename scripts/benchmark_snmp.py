"""Reproducible SNMP pipeline benchmark with a simulated read-only transport.

Run from the repository root with the project's Python interpreter.
No network requests are made. All data lives in a temporary SQLite database.
"""

import asyncio
import os
import ipaddress
import json
from pathlib import Path
import sys
import tempfile
import time
import tracemalloc

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flask import Flask
from cryptography.fernet import Fernet
from sqlalchemy import event
from extensions import db, socketio
from models import (
    Map,
    Device,
    DeviceIP,
    SnmpInterface,
    SnmpInterfaceMonitor,
    SnmpInterfaceHistory,
)
from services import snmp_monitoring, snmp_configuration
from services.snmp_scheduler import SnmpScheduler


def peak_process_memory_mib():
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("page_faults", wintypes.DWORD)] + [
                (name, ctypes.c_size_t)
                for name in (
                    "peak_working_set",
                    "working_set",
                    "peak_paged_pool",
                    "paged_pool",
                    "peak_nonpaged_pool",
                    "nonpaged_pool",
                    "pagefile",
                    "peak_pagefile",
                )
            ]

        counters = Counters()
        counters.cb = ctypes.sizeof(counters)
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetCurrentProcess.restype = wintypes.HANDLE
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        psapi.GetProcessMemoryInfo.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(Counters),
            wintypes.DWORD,
        ]
        if not psapi.GetProcessMemoryInfo(
            kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return round(counters.peak_working_set / 1024 / 1024, 2)
    import resource

    value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(value / (1024 * 1024 if sys.platform == "darwin" else 1024), 2)


def main():
    with tempfile.TemporaryDirectory(prefix="linkvision-snmp-bench-") as folder:
        app = Flask(__name__)
        app.config.update(
            SQLALCHEMY_DATABASE_URI="sqlite:///" + str(Path(folder) / "bench.db"),
            SQLALCHEMY_TRACK_MODIFICATIONS=False,
            SNMP_ENCRYPTION_KEY=Fernet.generate_key(),
        )
        db.init_app(app)
        socketio.init_app(app, async_mode="threading")
        with app.app_context():
            db.create_all()
            db.session.add(Map(id=1, name="Synthetic map"))
            db.session.flush()
            db.session.execute(
                db.insert(Device),
                [dict(id=i, map_id=1, name=f"switch-{i}") for i in range(1, 1001)],
            )
            db.session.execute(
                db.insert(DeviceIP),
                [
                    dict(
                        device_id=i,
                        ip_address=str(ipaddress.ip_address("198.18.0.0") + i),
                    )
                    for i in range(1, 1001)
                ],
            )
            interfaces = [
                dict(
                    id=(did - 1) * 4 + port,
                    device_id=did,
                    if_index=port,
                    name=f"Ethernet{port}",
                    description="",
                    mac="",
                    details={},
                    active=True,
                )
                for did in range(1, 1001)
                for port in range(1, 5)
            ]
            db.session.execute(db.insert(SnmpInterface), interfaces)
            db.session.execute(
                db.insert(SnmpInterfaceMonitor),
                [
                    dict(
                        interface_id=row["id"], standalone=True, next_poll=0, latest={}
                    )
                    for row in interfaces
                ],
            )
            db.session.commit()
            snmp_configuration.save_profile(
                dict(
                    options=dict(
                        enabled=True, allowed_networks=["198.18.0.0/15"], max_workers=20
                    ),
                    secrets=dict(community="synthetic-only"),
                )
            )
            query_count = [0]

            def count_sql(*args):
                query_count[0] += 1

            event.listen(db.engine, "before_cursor_execute", count_sql)
            active = 0
            peak_active = 0
            requests = 0

            async def simulated_request(config, oids):
                nonlocal active, peak_active, requests
                active += 1
                peak_active = max(peak_active, active)
                requests += 1
                try:
                    await asyncio.sleep(0.002)
                    result = {oid: "0" for oid in oids}
                    result[snmp_monitoring.UPTIME] = str(int(time.time() * 100) % 2**32)
                    for port in range(1, 5):
                        for name in ("admin_status", "oper_status"):
                            result[f"{snmp_monitoring.COUNTERS[name]}.{port}"] = "1"
                        result[f'{snmp_monitoring.COUNTERS["high_speed"]}.{port}'] = (
                            "100000"
                        )
                        for name in ("rx64", "tx64"):
                            result[f"{snmp_monitoring.COUNTERS[name]}.{port}"] = str(
                                int(time.time() * 1000000)
                            )
                    return result
                finally:
                    active -= 1

            original = snmp_monitoring.request
            snmp_monitoring.request = simulated_request
            trace_enabled = os.environ.get("LINKVISION_BENCH_TRACE", "1") != "0"
            if trace_enabled:
                tracemalloc.start()
            wall = time.perf_counter()
            cpu = time.process_time()
            try:
                scheduler = SnmpScheduler(app)
                asyncio.run(scheduler.cycle())
                first_cycle = time.perf_counter() - wall
                db.session.execute(db.update(SnmpInterfaceMonitor).values(next_poll=0))
                db.session.commit()
                asyncio.run(scheduler.cycle())
                elapsed = time.perf_counter() - wall
                cpu_seconds = time.process_time() - cpu
                _, peak = tracemalloc.get_traced_memory() if trace_enabled else (0, 0)
                total = SnmpInterfaceHistory.query.count()
                report = dict(
                    devices=1000,
                    interfaces=4000,
                    cycles=2,
                    first_cycle_seconds=round(first_cycle, 3),
                    total_seconds=round(elapsed, 3),
                    cpu_seconds=round(cpu_seconds, 3),
                    python_peak_mib=(
                        round(peak / 1024 / 1024, 2) if trace_enabled else None
                    ),
                    tracemalloc_enabled=trace_enabled,
                    process_peak_rss_mib=peak_process_memory_mib(),
                    sqlite_bytes=(Path(folder) / "bench.db").stat().st_size,
                    sql_statements=query_count[0],
                    requests=requests,
                    peak_concurrent_requests=peak_active,
                    history_rows=total,
                    diagnostics=scheduler.health,
                    transport="simulated 2ms response; no real SNMP or ICMP load",
                )
                print(json.dumps(report, indent=2))
            finally:
                tracemalloc.stop()
                snmp_monitoring.request = original
                db.session.remove()
                db.engine.dispose()


if __name__ == "__main__":
    main()
