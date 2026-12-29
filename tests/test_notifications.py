"""
Регресс-тесты на payload'ы реалтайм-событий.

Ловят конкретные баги, которые уже случались:
- точечные события уходили БЕЗ map_id → клиент их отфильтровывал (реалтайм не работал);
- синхронизация блокировки должна нести is_locked/user_id/username.
"""

import pytest
from services import notifications


class TestGranularPayloads:
    """Каждое точечное событие обязано нести map_id и уходить в комнату map_<id>."""

    def test_device_created_carries_map_id(self, app, emit_recorder):
        with app.app_context():
            notifications.notify_device_created(7, {"id": 1, "name": "R1"})
        assert len(emit_recorder) == 1
        c = emit_recorder[0]
        assert c["event"] == "device_created"
        assert c["room"] == "map_7"
        assert c["payload"]["map_id"] == 7
        assert c["payload"]["device"] == {"id": 1, "name": "R1"}

    def test_position_event_carries_map_id_and_coords(self, app, emit_recorder):
        with app.app_context():
            notifications.notify_device_position_updated(7, 3, 120, 240)
        c = emit_recorder[0]
        assert c["event"] == "device_position_updated"
        assert c["payload"]["map_id"] == 7
        assert c["payload"]["device_id"] == 3
        assert c["payload"]["x"] == 120
        assert c["payload"]["y"] == 240

    @pytest.mark.parametrize(
        "call, event",
        [
            (
                lambda: notifications.notify_device_updated(7, {"id": 1}),
                "device_updated",
            ),
            (lambda: notifications.notify_device_deleted(7, 1), "device_deleted"),
            (
                lambda: notifications.notify_bulk_position_updated(7, [1, 2]),
                "bulk_position_updated",
            ),
            (lambda: notifications.notify_link_created(7, {"id": 1}), "link_created"),
            (lambda: notifications.notify_link_updated(7, {"id": 1}), "link_updated"),
            (lambda: notifications.notify_link_deleted(7, 1), "link_deleted"),
            (lambda: notifications.notify_group_created(7, {"id": 1}), "group_created"),
            (lambda: notifications.notify_group_updated(7, {"id": 1}), "group_updated"),
            (lambda: notifications.notify_group_deleted(7, 1), "group_deleted"),
            (lambda: notifications.notify_shape_created(7, {"id": 1}), "shape_created"),
            (lambda: notifications.notify_shape_updated(7, {"id": 1}), "shape_updated"),
            (lambda: notifications.notify_shape_deleted(7, 1), "shape_deleted"),
        ],
    )
    def test_all_granular_events_carry_map_id(self, app, emit_recorder, call, event):
        with app.app_context():
            call()
        assert emit_recorder, f"{event}: socketio.emit не вызван"
        c = emit_recorder[0]
        assert c["event"] == event
        assert c["room"] == "map_7"
        assert c["payload"]["map_id"] == 7


class TestLockSyncPayload:
    """Синхронизация блокировки карты между клиентами."""

    def test_map_lock_payload_shape(self, app, emit_recorder):
        with app.app_context():
            notifications.notify_map_lock(7, True, user_id=42, username="Иван")
        assert len(emit_recorder) == 1
        c = emit_recorder[0]
        assert c["event"] == "map_lock_updated"
        assert c["room"] == "map_7"
        assert c["payload"] == {
            "map_id": 7,
            "is_locked": True,
            "user_id": 42,
            "username": "Иван",
        }

    def test_map_lock_unlock_flag(self, app, emit_recorder):
        with app.app_context():
            notifications.notify_map_lock(7, False, user_id=1, username="Я")
        assert emit_recorder[0]["payload"]["is_locked"] is False


def test_native_notifications_are_delivered_on_eventlet_owner():
    import subprocess
    import sys
    import textwrap

    script = textwrap.dedent("""
        import eventlet
        eventlet.monkey_patch()
        from flask import Flask
        from services import notifications
        from extensions import socketio
        from eventlet import patcher
        native = patcher.original('threading')
        app = Flask(__name__)
        socketio.init_app(app, async_mode='eventlet')
        owner = native.get_ident()
        delivered = []
        queue = eventlet.queue.LightQueue()
        def emit(event, payload, **options):
            assert native.get_ident() == owner
            queue.put((event, payload, options))
        socketio.emit = emit
        consumer = eventlet.spawn(lambda: delivered.append(queue.get()))
        notifications._QUEUE_LIMIT = 2
        stop = notifications.start_event_dispatcher(app)
        def worker():
            with app.app_context():
                notifications.notify_snmp_discovery_updated(7, 42)
                notifications.emit_background('snmp_metrics', {'map_id': 7, 'interfaces': []}, room='map_7')
                for _ in range(3):
                    notifications.notify_device_deleted(7, 1)
        thread = native.Thread(target=worker)
        thread.start()
        thread.join(timeout=3)
        assert not thread.is_alive()
        for _ in range(30):
            eventlet.sleep(0.02)
            if delivered and queue.qsize() >= 2:
                break
        assert delivered[0] == ('snmp_discovery_updated', {'device_id': 42, 'map_id': 7}, {'room': 'map_7', 'skip_sid': None})
        assert queue.get_nowait()[0] == 'snmp_metrics'
        assert queue.get_nowait() == ('map_updated', {'map_id': 7}, {'room': 'map_7'})
        assert queue.empty()
        stop()
        eventlet.sleep(0.03)
    """)
    result = subprocess.run([sys.executable, '-c', script], capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr
    assert 'Cannot switch to a different thread' not in result.stderr


def test_invalidated_reader_cannot_overwrite_new_map_snapshot(monkeypatch):
    from services import map_service as maps

    def read(map_id):
        maps.invalidate_map_elements_cache(map_id)
        monkeypatch.setattr(maps, "_read_map_elements", lambda _: {"value": "new"})
        assert maps.get_map_elements(map_id)["value"] == "new"
        return {"value": "old"}

    monkeypatch.setattr(maps, "_read_map_elements", read)
    maps.invalidate_map_elements_cache(7)
    try:
        assert maps.get_map_elements(7)["value"] == "old"
        assert maps.get_map_elements(7)["value"] == "new"
    finally:
        maps.invalidate_map_elements_cache(7)
