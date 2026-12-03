from extensions import socketio
from services.map_service import invalidate_all_sidebar_caches, invalidate_map_elements_cache


def notify_map_updated(map_id, skip_sid=None, *, bulk_device_edit=False, operation_id=None):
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
    socketio.emit(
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
    _notify(map_id, "device_acknowledged", {
        "id": device_id, "acknowledged": acknowledged,
    })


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


def notify_bulk_position_updated(map_id, positions, skip_sid=None, operation_id=None):
    """Уведомление о массовом изменении позиций."""
    has_coordinates = all(
        isinstance(position, dict) and {"id", "x", "y"}.issubset(position)
        for position in positions
    )
    device_ids = [position["id"] if isinstance(position, dict) else position for position in positions]
    payload = {"device_ids": device_ids}
    if has_coordinates:
        payload["positions"] = positions
    if operation_id:
        payload["operation_id"] = operation_id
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
