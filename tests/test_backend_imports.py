"""Exercise dependency initialization in fresh interpreters, without starting services."""

import subprocess
import sys
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    "first",
    ["models", "services.device_service", "services.snmp_jobs", "blueprints.api.snmp"],
)
def test_backend_import_order(first):
    code = f"""
import importlib
import threading
before = set(threading.enumerate())
importlib.import_module({first!r})
from app import create_app
from services import snmp_batches, snmp_periodic, snmp_scheduler
from services import device_service, map_service, link_service
assert callable(create_app)
assert callable(snmp_batches.record_outcome)
assert callable(snmp_periodic.discovery_allowed)
assert callable(device_service.create_device)
assert callable(link_service.create_link)
assert set(threading.enumerate()) == before, 'Import started background services'
"""
    result = subprocess.run(
        [sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=60
    )
    assert result.returncode == 0, result.stderr


def test_eventlet_imports_preserve_native_snmp_workers():
    pytest.importorskip("eventlet")
    code = """
import eventlet
eventlet.monkey_patch()
from eventlet import patcher
from flask import Flask
from app import create_app
from services import snmp_jobs
from services.snmp_scheduler import SnmpScheduler
native = patcher.original('threading')
scheduler = SnmpScheduler(Flask(__name__))
assert isinstance(scheduler.thread, native.Thread)
assert not scheduler.thread.is_alive()
assert snmp_jobs._threading is native
"""
    result = subprocess.run(
        [sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=60
    )
    assert result.returncode == 0, result.stderr
