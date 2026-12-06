"""Benchmark 1000 devices and 4000 interfaces in a temporary SQLite database.

Set LINKVISION_BENCH_UDP=1 to use real PySNMP against a local SNMPv2c agent.
The UDP run includes 5% silent and 5% slow devices. Default mode stubs transport.
Set LINKVISION_BENCH_CADENCE=1 with UDP to measure real 60-second scheduling
while LinkVision's ICMP probe runs against localhost.
"""

import asyncio
import os
import ipaddress
import json
from pathlib import Path
import sys
from statistics import median, quantiles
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


class LoopbackAgent(asyncio.DatagramProtocol):
    def __init__(self, delay=0, silent=False):
        self.delay = delay
        self.silent = silent

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, packet, address):
        if self.silent:
            return
        from pyasn1.codec.ber import decoder, encoder
        from pysnmp.proto.api import v2c

        message, _ = decoder.decode(packet, asn1Spec=v2c.Message())
        reply = v2c.apiMessage.get_response(message)
        pdu = v2c.apiMessage.get_pdu(reply)
        bindings = []
        for oid, _ in v2c.apiPDU.get_varbinds(v2c.apiMessage.get_pdu(message)):
            prefix = str(oid).rsplit(".", 1)[0]
            counters = snmp_monitoring.COUNTERS
            if str(oid) == snmp_monitoring.UPTIME:
                value = v2c.TimeTicks(int(time.monotonic() * 100) % 2**32)
            elif prefix in (counters["rx64"], counters["tx64"]):
                value = v2c.Counter64(int(time.monotonic() * 1000000))
            elif prefix == counters["high_speed"]:
                value = v2c.Gauge32(100000)
            else:
                value = v2c.Integer32(
                    int(
                        prefix
                        in (
                            counters["admin_status"],
                            counters["oper_status"],
                        )
                    )
                )
            bindings.append((oid, value))
        v2c.apiPDU.set_varbinds(pdu, bindings)
        response = encoder.encode(reply)
        if self.delay:
            asyncio.get_running_loop().call_later(
                self.delay, self.transport.sendto, response, address
            )
        else:
            self.transport.sendto(response, address)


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

            async def simulated_request(config, oids, *, raw=False):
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
            use_udp = os.environ.get("LINKVISION_BENCH_UDP") == "1"

            measure_cadence = (
                use_udp and os.environ.get("LINKVISION_BENCH_CADENCE") == "1"
            )
            icmp = dict(success=0, failed=0)

            async def ping_background():
                from services.monitor import ping_host

                while True:
                    try:
                        latencies, _ = await asyncio.to_thread(ping_host, "127.0.0.1")
                    except OSError:
                        latencies = []
                    icmp["success" if latencies else "failed"] += 1
                    await asyncio.sleep(0.25)

            async def run_cycles(scheduler):
                transports = []
                ping_task = None
                sessions = []
                try:
                    if use_udp:
                        loop = asyncio.get_running_loop()
                        for delay, silent in ((0, False), (0.2, False), (0, True)):
                            transport, _ = await loop.create_datagram_endpoint(
                                lambda: LoopbackAgent(delay, silent),
                                local_addr=("127.0.0.1", 0),
                            )
                            transports.append(transport)

                        async def udp_request(config, oids, *, raw=False):
                            nonlocal requests, active, peak_active
                            group = int(ipaddress.ip_address(config["target"])) % 20
                            transport = transports[group + 1 if group < 2 else 0]
                            target = dict(
                                config,
                                target="127.0.0.1",
                                port=transport.get_extra_info("sockname")[1],
                                timeout=0.5,
                                retries=0,
                            )
                            requests += 1
                            active += 1
                            peak_active = max(peak_active, active)
                            try:
                                return await original(target, oids, raw=raw)
                            finally:
                                active -= 1

                        snmp_monitoring.request = udp_request
                    else:
                        snmp_monitoring.request = simulated_request
                    if measure_cadence:
                        ping_task = asyncio.create_task(ping_background())
                    started = time.perf_counter()
                    await scheduler.cycle(sessions)
                    first = time.perf_counter() - started
                    if measure_cadence:
                        while time.perf_counter() - started < 100:
                            await asyncio.sleep(1)
                            await scheduler.cycle(sessions)
                        return first, None
                    db.session.execute(
                        db.update(SnmpInterfaceMonitor).values(next_poll=0)
                    )
                    db.session.commit()
                    started = time.perf_counter()
                    await scheduler.cycle(sessions)
                    return first, time.perf_counter() - started
                finally:
                    for session in sessions:
                        session.close()
                    if ping_task is not None:
                        ping_task.cancel()
                        await asyncio.gather(ping_task, return_exceptions=True)
                    for transport in transports:
                        transport.close()

            trace_enabled = os.environ.get("LINKVISION_BENCH_TRACE", "1") != "0"
            if trace_enabled:
                tracemalloc.start()
            wall = time.perf_counter()
            cpu = time.process_time()
            try:
                scheduler = SnmpScheduler(app)
                first_cycle, second_cycle = asyncio.run(run_cycles(scheduler))
                elapsed = time.perf_counter() - wall
                cpu_seconds = time.process_time() - cpu
                _, peak = tracemalloc.get_traced_memory() if trace_enabled else (0, 0)
                total = SnmpInterfaceHistory.query.count()
                report = dict(
                    devices=1000,
                    interfaces=4000,
                    cycles=None if measure_cadence else 2,
                    first_cycle_seconds=round(first_cycle, 3),
                    second_cycle_seconds=(
                        round(second_cycle, 3) if second_cycle is not None else None
                    ),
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
                    transport=(
                        (
                            "PySNMP UDP loopback; 5% slow at 200ms, 5% silent"
                            + (
                                "; concurrent localhost ICMP"
                                if measure_cadence
                                else "; no ICMP load"
                            )
                        )
                        if use_udp
                        else "simulated 2ms response; no real SNMP or ICMP load"
                    ),
                )
                if measure_cadence:
                    first_seen = {}
                    gaps = []
                    for row in SnmpInterfaceHistory.query.order_by(
                        SnmpInterfaceHistory.interface_id,
                        SnmpInterfaceHistory.timestamp,
                    ).yield_per(500):
                        snapshot = row.metrics
                        observed = snapshot["observed_at"]
                        if snapshot.get("last_success") != observed:
                            continue
                        earlier = first_seen.setdefault(row.interface_id, observed)
                        if earlier != observed:
                            gaps.append(observed - earlier)
                    report.update(
                        icmp_localhost=icmp,
                        interfaces_with_interval=len(gaps),
                        interval_median_seconds=round(median(gaps), 3),
                        interval_p95_seconds=round(quantiles(gaps, n=20)[18], 3),
                        interval_max_seconds=round(max(gaps), 3),
                    )
                print(json.dumps(report, indent=2))
            finally:
                tracemalloc.stop()
                snmp_monitoring.request = original
                db.session.remove()
                db.engine.dispose()


if __name__ == "__main__":
    main()
