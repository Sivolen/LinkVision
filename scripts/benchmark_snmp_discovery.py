"""Real queue/DB/worker integration with 1000 simulated devices; no SNMP packets."""

import asyncio
import argparse
import ipaddress
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import tracemalloc

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flask import Flask
from cryptography.fernet import Fernet
from sqlalchemy import event
from extensions import db, socketio
from models import Device, DeviceIP, Map, SnmpDiscoveryBatch, SnmpDiscoveryBatchItem, Link
from services import snmp_batches, snmp_jobs, snmp_configuration
from benchmark_snmp import peak_process_memory_mib


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--trace-memory",
        action="store_true",
        help="Enable allocation tracing; this adds substantial runtime overhead",
    )
    parser.add_argument("--populated", action="store_true", help="Include existing links and one LLDP neighbor per device")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="linkvision-discovery-bench-") as folder:
        path = Path(folder) / "bench.db"
        app = Flask(__name__)
        app.config.update(
            SQLALCHEMY_DATABASE_URI="sqlite:///" + str(path),
            SQLALCHEMY_TRACK_MODIFICATIONS=False,
            SNMP_ENCRYPTION_KEY=Fernet.generate_key(),
        )
        db.init_app(app)
        socketio.init_app(app, async_mode="threading")
        with app.app_context():
            db.create_all()
            map_obj = Map(name="Synthetic discovery benchmark")
            db.session.add(map_obj)
            db.session.flush()
            mid = map_obj.id
            for index in range(1000):
                device = Device(map_id=mid, name=f"bench-{index}")
                db.session.add(device)
                db.session.flush()
                db.session.add(
                    DeviceIP(
                        device_id=device.id,
                        ip_address=str(ipaddress.ip_address("198.18.0.1") + index),
                    )
                )
            db.session.flush()
            device_ids = [r.id for r in Device.query.order_by(Device.id).all()]
            if args.populated:
                db.session.add_all([
                    Link(map_id=mid, source_device_id=did,
                         target_device_id=device_ids[(index + 1) % 1000],
                         source_interface="p1", target_interface="p2")
                    for index, did in enumerate(device_ids)
                ])
            db.session.commit()
            snmp_configuration.save_profile(
                {
                    "options": {"enabled": True, "allowed_networks": ["198.18.0.0/15"]},
                    "secrets": {"community": "benchmark-only"},
                }
            )
            sql = [0]

            def counted(*args):
                sql[0] += 1

            event.listen(db.engine, "before_cursor_execute", counted)
        active = peak = 0
        lock = threading.Lock()

        async def simulated(config, interfaces, cancelled):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            try:
                await asyncio.sleep(0.002)
                return {
                    "neighbors": [
                        dict(local_port="p1", remote_port="p2", chassis_id="",
                             system_name="", protocols=["LLDP"],
                             management_ips=[str(ipaddress.ip_address("198.18.0.1") +
                                 ((int(ipaddress.ip_address(config["target"])) -
                                   int(ipaddress.ip_address("198.18.0.1")) + 1) % 1000))])
                    ] if args.populated else [],
                    "protocols": ["LLDP"],
                    "unavailable_protocols": [],
                }
            finally:
                with lock:
                    active -= 1

        snmp_jobs.snmp_discovery.discover = simulated
        if args.trace_memory:
            tracemalloc.start()
        wall = time.perf_counter()
        cpu = time.process_time()
        with app.app_context():
            batch = snmp_batches.start(mid, None)
            bid = batch.id
        queued = time.perf_counter() - wall
        while True:
            snmp_jobs.dispatch(app)
            with app.app_context():
                batch = db.session.get(SnmpDiscoveryBatch, bid)
                complete = (
                    SnmpDiscoveryBatchItem.query.filter_by(batch_id=bid)
                    .filter(SnmpDiscoveryBatchItem.result.isnot(None))
                    .count()
                    == 1000
                )
            if complete:
                break
            if time.perf_counter() - wall > 180:
                raise RuntimeError("Benchmark exceeded 180 seconds")
            time.sleep(0.02)
        elapsed = time.perf_counter() - wall
        with app.app_context():
            read = time.perf_counter()
            result = snmp_batches.snapshot(db.session.get(SnmpDiscoveryBatch, bid))
            read = time.perf_counter() - read
            assert result["success"] == 1000, result
            db.session.remove()
            db.engine.dispose()
        python_peak = None
        if args.trace_memory:
            _, python_peak = tracemalloc.get_traced_memory()
            tracemalloc.stop()
        print(
            json.dumps(
                dict(
                    devices=1000,
                    populated=args.populated,
                    success=result["success"],
                    queue_seconds=round(queued, 3),
                    total_seconds=round(elapsed, 3),
                    cpu_seconds=round(time.process_time() - cpu, 3),
                    snapshot_seconds=round(read, 3),
                    peak_simulated_requests=peak,
                    sql_statements=sql[0],
                    peak_process_mib=peak_process_memory_mib(),
                    python_peak_mib=(
                        round(python_peak / 1024 / 1024, 2)
                        if python_peak is not None
                        else None
                    ),
                    tracemalloc_enabled=args.trace_memory,
                    sqlite_bytes=path.stat().st_size,
                ),
                indent=2,
            )
        )


if __name__ == "__main__":
    main()
