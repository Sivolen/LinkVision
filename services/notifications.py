import threading
import time
from collections import OrderedDict, deque

from flask import current_app, has_app_context

from extensions import socketio
from services.map_service import (
    invalidate_all_sidebar_caches,
    invalidate_map_elements_cache,
)
from utils.logger import app_logger

try:
    from eventlet import patcher

    _native_threading = (
        patcher.original("threading")
        if patcher.is_monkey_patched("thread")
        else threading
    )
except ImportError:
    _native_threading = threading
_batch_signal_lock = _native_threading.Lock()
_batch_signals = OrderedDict()
_QUEUE_LIMIT = 4096


def start_event_dispatcher(app):
    """Drain native-thread notifications on the owning Eventlet hub."""
    if socketio.async_mode != "eventlet" or "socket_event_dispatcher" in app.extensions:
        return
    state = {
        "owner": _native_threading.get_ident(),
        "lock": _native_threading.Lock(),
        "queue": deque(),
        "resync": set(),
        "stop": _native_threading.Event(),
    }
    app.extensions["socket_event_dispatcher"] = state

    def drain():
        while not state["stop"].is_set():
            batch = []
            with state["lock"]:
                for _ in range(min(100, len(state["queue"]))):
                    batch.append(state["queue"].popleft())
                # Recover after older queued deltas, even under sustained load.
                while state["resync"] and len(state["queue"]) < _QUEUE_LIMIT:
                    map_id = state["resync"].pop()
                    state["queue"].append(("map_updated", {"map_id": map_id}, {"room": f"map_{map_id}"}))
            for event, payload, options in batch:
                try:
                    socketio.emit(event, payload, **options)
                except Exception as error:
                    app_logger.error(
                        "Socket event delivery failed event=%s exception=%s",
                        event, type(error).__name__,
                    )
            socketio.sleep(0.02)

    socketio.start_background_task(drain)
    return state["stop"].set


def emit_background(event, payload, **options):
    """Use the WebSocket owner's hub for messages from native workers."""
    state = (
        current_app.extensions.get("socket_event_dispatcher")
        if has_app_context() else None
    )
    if state and _native_threading.get_ident() != state["owner"]:
        with state["lock"]:
            if len(state["queue"]) >= _QUEUE_LIMIT:
                map_id = payload.get("map_id")
                if map_id is not None and options.get("room") == f"map_{map_id}":
                    if map_id in state["resync"]:
                        return
                    state["resync"].add(map_id)
                app_logger.error("Socket notification queue full event=%s", event)
                return
            state["queue"].append((event, payload, options))
        return
    socketio.emit(event, payload, **options)


def notify_map_updated(
    map_id, skip_sid=None, *, bulk_device_edit=False, operation_id=None
):
    """Отправить всем в комнату карты (кроме skip_sid) сигнал об обновлении и инвалидировать кэш."""
    invalidate_map_elements_cache(map_id)

    payload = {"map_id": map_id}
    if bulk_device_edit:
        payload["bulk_device_edit"] = True
        payload["operation_id"] = operation_id
    socketio.emit("map_updated", payload, room=f"map_{map_id}", skip_sid=skip_sid)


def notify_map_lock(map_id, is_locked, user_id=None, username=None):
    """Синхронизировать блокировку карты между всеми клиентами в комнате.

    Рассылается ВСЕМ (включая инициатора) — клиент сам отфильтрует собственное
    действие по user_id, чтобы не показывать себе тост.
    """
    socketio.emit(
        "map_lock_updated",
        {
            "map_id": map_id,
            "is_locked": is_locked,
            "user_id": user_id,
            "username": username,
        },
        room=f"map_{map_id}",
    )


# ─── Точечные уведомления ──────────────────────────────────────────────────────


def _notify(map_id, event, payload, skip_sid=None):
    """Отправить точечное событие в комнату карты."""
    # map_id обязателен в payload: клиентские обработчики отфильтровывают
    # события по data.map_id (см. static/js/src/map/index.js)
    emit_background(
        event, {**payload, "map_id": map_id}, room=f"map_{map_id}", skip_sid=skip_sid
    )


def notify_device_created(map_id, device_data, skip_sid=None):
    """Уведомление о создании устройства."""
    _notify(map_id, "device_created", {"device": device_data}, skip_sid)


def notify_device_updated(map_id, device_data, skip_sid=None):
    """Уведомление об обновлении устройства."""
    _notify(map_id, "device_updated", {"device": device_data}, skip_sid)


def notify_device_acknowledged(map_id, device_id, acknowledged):
    invalidate_map_elements_cache(map_id)
    invalidate_all_sidebar_caches()
    _notify(
        map_id,
        "device_acknowledged",
        {
            "id": device_id,
            "acknowledged": acknowledged,
        },
    )


def notify_device_deleted(map_id, device_id, skip_sid=None):
    """Уведомление об удалении устройства."""
    _notify(map_id, "device_deleted", {"device_id": device_id}, skip_sid)


def notify_device_position_updated(map_id, device_id, x, y, skip_sid=None):
    """Уведомление об изменении позиции устройства."""
    _notify(
        map_id,
        "device_position_updated",
        {"device_id": device_id, "x": x, "y": y},
        skip_sid,
    )


def notify_bulk_position_updated(map_id, positions, skip_sid=None, operation_id=None, route_updates=None):
    """Уведомление о массовом изменении позиций."""
    has_coordinates = all(
        isinstance(position, dict) and {"id", "x", "y"}.issubset(position)
        for position in positions
    )
    device_ids = [
        position["id"] if isinstance(position, dict) else position
        for position in positions
    ]
    payload = {"device_ids": device_ids}
    if has_coordinates:
        payload["positions"] = positions
    if operation_id:
        payload["operation_id"] = operation_id
    if route_updates:
        payload["route_updates"] = route_updates
    _notify(map_id, "bulk_position_updated", payload, skip_sid)


def notify_link_created(map_id, link_data, skip_sid=None):
    """Уведомление о создании связи."""
    _notify(map_id, "link_created", {"link": link_data}, skip_sid)


def notify_link_updated(map_id, link_data, skip_sid=None):
    """Уведомление об обновлении связи."""
    _notify(map_id, "link_updated", {"link": link_data}, skip_sid)


def notify_link_deleted(map_id, link_id, skip_sid=None):
    """Уведомление об удалении связи."""
    _notify(map_id, "link_deleted", {"link_id": link_id}, skip_sid)


def notify_group_created(map_id, group_data, skip_sid=None):
    """Уведомление о создании группы."""
    _notify(map_id, "group_created", {"group": group_data}, skip_sid)


def notify_group_updated(map_id, group_data, skip_sid=None):
    """Уведомление об обновлении группы."""
    _notify(map_id, "group_updated", {"group": group_data}, skip_sid)


def notify_group_deleted(map_id, group_id, skip_sid=None):
    """Уведомление об удалении группы."""
    _notify(map_id, "group_deleted", {"group_id": group_id}, skip_sid)


def notify_shape_created(map_id, shape_data, skip_sid=None):
    """Уведомление о создании фигуры."""
    _notify(map_id, "shape_created", {"shape": shape_data}, skip_sid)


def notify_shape_updated(map_id, shape_data, skip_sid=None):
    """Уведомление об обновлении фигуры."""
    _notify(map_id, "shape_updated", {"shape": shape_data}, skip_sid)


def notify_shape_deleted(map_id, shape_id, skip_sid=None):
    """Уведомление об удалении фигуры."""
    _notify(map_id, "shape_deleted", {"shape_id": shape_id}, skip_sid)


def notify_layers_updated(map_id, action="updated", skip_sid=None):
    """Layer definitions/assignments changed; clients refresh only layer data."""
    _notify(map_id, "layers_updated", {"action": action}, skip_sid)


def notify_views_updated(map_id, view_id):
    """Refresh bookmark metadata only; never broadcast camera or private state."""
    _notify(map_id, "views_updated", {"view_id": view_id})


def notify_snmp_bindings_updated(map_id):
    """Refresh only monitoring subscriptions; keep topology and viewport intact."""
    _notify(map_id, "snmp_bindings_updated", {})


def notify_snmp_discovery_updated(map_id, device_id):
    """Signal result changes without sending observations or changing the graph."""
    _notify(map_id, "snmp_discovery_updated", {"device_id": device_id})


def notify_snmp_inventory_updated(map_id,device_id):
    _notify(map_id,'snmp_inventory_updated',{'device_id':device_id})


def notify_snmp_discovery_batch_updated(map_id, batch_id, force=False):
    with _batch_signal_lock:
        previous = _batch_signals.get(map_id)
        now = time.monotonic()
        if (
            not force
            and previous
            and previous[0] == batch_id
            and now - previous[1] < 0.25
        ):
            return
        _batch_signals[map_id] = (batch_id, now)
        _batch_signals.move_to_end(map_id)
        if len(_batch_signals) > 1024:
            _batch_signals.popitem(last=False)
    _notify(map_id, "snmp_discovery_batch_updated", {"batch_id": batch_id})
