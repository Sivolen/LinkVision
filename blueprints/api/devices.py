"""
API роуты для устройств (Devices).
"""

import math

from flask import Blueprint, jsonify, request, url_for
from flask_login import login_required

from models import Device, Link, Map, db
from services import (
    link_service,
    device_service,
    log_device_action,
    log_map_action,
    map_service,
    require_device_access,
    require_device_edit,
    snmp_discovery,
    validate_ip_list,
    validate_name,
)
from services.notifications import (
    notify_bulk_position_updated,
    notify_device_acknowledged,
    notify_device_created,
    notify_device_deleted,
    notify_device_position_updated,
    notify_device_updated,
    notify_layers_updated,
    notify_link_created,
    notify_map_updated,
    notify_snmp_discovery_updated,
)
from services.permissions import can_edit_map
from services.link_routing import validate_link_routing
from services.quality_service import (
    get_all_quality_profiles,
    get_device_quality_history,
)
from utils.logger import api_logger


devices_bp = Blueprint("devices", __name__)


# ============================================================================
# GET-запросы
# ============================================================================


@devices_bp.route("/device/<int:device_id>", methods=["GET"])
@login_required
@require_device_access
def get_device(device_id):
    """Получить устройство по ID."""
    device = device_service.get_device_by_id(device_id)
    return jsonify(
        {
            "id": device.id,
            "name": device.name,
            "ips": [ip.ip_address for ip in device.ips],
            "primary_ip": device.primary_ip or next((ip.ip_address for ip in device.ips), ""),
            "monitoring_ip": device.monitoring_ip or "",
            "type_id": device.type_id,
            "pos_x": device.pos_x,
            "pos_y": device.pos_y,
            "status": device.status,
            "monitoring_enabled": device.monitoring_enabled,
            "acknowledged": device.acknowledged,
        }
    )


@devices_bp.route("/device/<int:device_id>/history")
@login_required
@require_device_access
def get_device_history(device_id):
    """Получить историю изменений устройства."""
    page = request.args.get("page", 1, type=int)
    per_page = request.args.get("per_page", 10, type=int)
    history = device_service.get_device_history(device_id, page=page, per_page=per_page)
    return jsonify(history)


@devices_bp.route("/device/<int:device_id>/details", methods=["GET"])
@login_required
@require_device_access
def get_device_details(device_id):
    """Получить детальную информацию об устройстве."""
    try:
        data = device_service.get_device_details(device_id)
        return jsonify(data)
    except Exception as e:
        api_logger.error(f"Error fetching device details: {e}")
        return jsonify({"error": "Internal server error"}), 500


@devices_bp.route("/device/<int:device_id>/quality", methods=["GET"])
@login_required
@require_device_access
def get_device_quality(device_id):
    """Получить историю качества ICMP-мониторинга устройства."""
    hours = request.args.get("hours", 24, type=int)
    hours = min(hours, 720)  # максимум 30 дней
    data = get_device_quality_history(device_id, hours=hours)
    return jsonify(data)


@devices_bp.route("/quality-profiles", methods=["GET"])
@login_required
def list_quality_profiles():
    """
    Список профилей качества для выпадающего списка в карточке устройства.
    Доступен любому авторизованному пользователю (это справочник, не
    чувствительные данные) — управление профилями (создание/правка/удаление)
    по-прежнему только через /admin/quality-profiles (только для админов).
    """
    profiles = get_all_quality_profiles()
    return jsonify(
        [{"id": p.id, "name": p.name, "is_default": p.is_default} for p in profiles]
    )


# ============================================================================
# POST, PUT, DELETE – запрещены оператору
# ============================================================================


@devices_bp.route("/device", methods=["POST"])
@login_required
def create_device():
    """Создать новое устройство."""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="Expected a JSON object"), 400
    if "unplaced" in data and type(data["unplaced"]) is not bool:
        return jsonify(error="unplaced must be a boolean"), 400
    coordinate_presence = [data.get(axis) is not None for axis in ("x", "y")]
    if any(coordinate_presence) and not all(coordinate_presence):
        return jsonify(error="x and y must be provided together"), 400
    provisional = data.get("unplaced", False) or not any(coordinate_presence)

    font_size = data.get("font_size")
    if font_size is not None and (
        type(font_size) is not int or not 8 <= font_size <= 48
    ):
        return jsonify({"error": "font_size должен быть целым числом от 8 до 48"}), 400

    # Валидация обязательных полей
    if not all(k in data for k in ["map_id", "type_id", "name"]):
        return jsonify({"error": "map_id, type_id, name required"}), 400
    if "discovery" in data:
        invalid_ids = any(
            type(data[key]) is not int for key in ("map_id", "type_id")
        ) or any(
            data.get(key) is not None and type(data[key]) is not int
            for key in ("group_id", "quality_profile_id")
        )
        ips_value = data.get("ips", [])
        if (
            invalid_ids
            or not isinstance(ips_value, list)
            or any(not isinstance(ip, str) for ip in ips_value)
            or type(data.get("monitoring_enabled", True)) is not bool
        ):
            return jsonify(error="Invalid discovered device settings"), 400

    # Проверка права редактирования карты
    if not can_edit_map(data["map_id"]):
        return jsonify({"error": "Доступ запрещён"}), 403
    if "discovery" in data:
        map_obj = db.session.get(Map, data["map_id"])
        if not map_obj or map_obj.is_locked:
            return jsonify(error="Map is locked"), 403

    # Валидация названия
    is_valid, error = validate_name(data["name"], max_length=255)
    if not is_valid:
        return jsonify({"error": error}), 400

    # Валидация IP
    ips, error = validate_ip_list(data.get("ips", []))
    if error:
        return jsonify({"error": error}), 400
    if "primary_ip" in data and data["primary_ip"] not in ips:
        return jsonify(error="Primary IP must be one of the device addresses"), 400

    try:
        # Валидация через сервисы
        map_service.validate_map(data["map_id"])
        device_service.validate_device_type(data["type_id"])

        if data.get("group_id"):
            device_service.validate_group_for_map(data["group_id"], data["map_id"])

        discovery_state = None
        if "discovery" in data:
            discovery_state = snmp_discovery.prepare_device_creation(
                data["map_id"], data["discovery"], ips
            )
            data["x"] = (discovery_state["source"].pos_x or 0) + 100
            data["y"] = (discovery_state["source"].pos_y or 0) + 100

        api_logger.info(
            f"Creating device: map_id={data['map_id']}, type_id={data['type_id']}, name={data['name']}"
        )

        dev = device_service.create_device(
            map_id=data["map_id"],
            type_id=data["type_id"],
            name=data["name"],
            ips=ips,
            primary_ip=data.get("primary_ip"),
            font_size=data.get("font_size"),
            x=data["x"] if data.get("x") is not None else 100,
            y=data["y"] if data.get("y") is not None else 100,
            group_id=data.get("group_id"),
            monitoring_enabled=data.get("monitoring_enabled", True),
            quality_profile_id=data.get("quality_profile_id") or None,
            commit=discovery_state is None,
            unplaced=provisional or discovery_state is not None,
        )

        discovered_link = None
        if discovery_state:
            discovered_link = snmp_discovery.complete_device_creation(
                discovery_state, dev
            )
            db.session.commit()
            map_service.invalidate_map_elements_cache(data["map_id"])

        dtype = dev.type
        icon_url = None
        width = None
        height = None

        if dtype and dtype.icon_filename:
            icon_url = (
                url_for("static", filename=f"uploads/icons/{dtype.icon_filename}")
                + f"?v={dtype.id}"
            )
            width = dtype.width
            height = dtype.height

        device_data = {
            "id": dev.id,
            "name": dev.name,
            "ips": [ip.ip_address for ip in dev.ips],
            "primary_ip": dev.primary_ip or next((ip.ip_address for ip in dev.ips), ""),
            "type_id": dev.type_id,
            "pos_x": dev.pos_x,
            "pos_y": dev.pos_y,
            "unplaced": dev.unplaced,
            "status": dev.status,
            "monitoring_enabled": dev.monitoring_enabled,
            "group_id": dev.group_id,
            "iconUrl": icon_url,
            "width": width,
            "height": height,
        }
        notify_device_created(data["map_id"], device_data)

        links = []
        if discovered_link:
            payload = link_service.serialize_link(discovered_link)
            links.append(payload)
            notify_link_created(data["map_id"], payload)
        if discovery_state and discovery_state["layers"]:
            notify_layers_updated(data["map_id"], "assignments")
        if discovery_state:
            notify_snmp_discovery_updated(data["map_id"], discovery_state["source"].id)

        return (
            jsonify(
                {
                    "id": dev.id,
                    "iconUrl": icon_url,
                    "width": width,
                    "height": height,
                    "pos_x": dev.pos_x,
                    "pos_y": dev.pos_y,
                    "unplaced": dev.unplaced,
                    "links": links,
                }
            ),
            201,
        )

    except ValueError as e:
        db.session.rollback()
        api_logger.warning(f"Validation error creating device: {e}")
        return jsonify({"error": str(e)}), 400
    except Exception:
        db.session.rollback()
        api_logger.exception("Error creating device")
        return jsonify({"error": "Internal server error"}), 500


@devices_bp.route("/device/<int:device_id>", methods=["PUT"])
@login_required
@require_device_edit
def update_device(device_id):
    """Обновить устройство."""
    device = device_service.get_device_by_id(device_id)
    if not device:
        return jsonify({"error": "Device not found"}), 404

    data = request.json
    allowed_fields = [
        "name",
        "type_id",
        "pos_x",
        "pos_y",
        "group_id",
        "monitoring_enabled",
        "quality_profile_id",
    ]
    update_data = {k: v for k, v in data.items() if k in allowed_fields}
    if "name" in update_data:
        valid, error = validate_name(update_data["name"], max_length=255)
        if not valid:
            return jsonify(error=error), 400

    # Валидация IP
    if "ips" in data:
        ips, error = validate_ip_list(data["ips"])
        if error:
            return jsonify({"error": error}), 400
        update_data["ips"] = ips
    if "primary_ip" in data:
        update_data["primary_ip"] = data["primary_ip"]
    if "monitoring_ip" in data:
        if data["monitoring_ip"] is not None and not isinstance(data["monitoring_ip"], str):
            return jsonify(error="Invalid monitoring IP"), 400
        update_data["monitoring_ip"] = data["monitoring_ip"]

    if "font_size" in data:
        font_size = data["font_size"]
        if font_size is not None and (
            type(font_size) is not int or not 8 <= font_size <= 48
        ):
            return (
                jsonify({"error": "font_size должен быть целым числом от 8 до 48"}),
                400,
            )
        update_data["font_size"] = font_size

    try:
        if "type_id" in update_data:
            device_service.validate_device_type(update_data["type_id"])
        if "group_id" in update_data:
            device_service.validate_group_for_map(
                update_data["group_id"], device.map_id
            )

        # Сохраняем старые значения для аудита
        old_values = {
            "name": device.name,
            "type_id": device.type_id,
            "pos_x": device.pos_x,
            "pos_y": device.pos_y,
            "group_id": device.group_id,
            "monitoring_enabled": device.monitoring_enabled,
            "ips": [ip.ip_address for ip in device.ips],
            "primary_ip": device.primary_ip or next((ip.ip_address for ip in device.ips), ""),
            "monitoring_ip": device.monitoring_ip or "",
        }

        device_service.update_device(device_id, **update_data)

        # Инвалидация кэша сайдбара
        device = device_service.get_device_by_id(device_id)
        map_service.invalidate_sidebar_cache(device.map.owner_id)

        # Иконка/размеры по (возможно новому) типу — чтобы смена типа отражалась
        # у других клиентов в реалтайме, без F5.
        dtype = device.type
        icon_url = None
        width = None
        height = None
        if dtype and dtype.icon_filename:
            icon_url = (
                url_for("static", filename=f"uploads/icons/{dtype.icon_filename}")
                + f"?v={dtype.id}"
            )
            width = dtype.width
            height = dtype.height

        device_data = {
            "id": device.id,
            "name": device.name,
            "ips": [ip.ip_address for ip in device.ips],
            "primary_ip": device.primary_ip or next((ip.ip_address for ip in device.ips), ""),
            "type_id": device.type_id,
            "pos_x": device.pos_x,
            "pos_y": device.pos_y,
            "status": device.status,
            "monitoring_enabled": device.monitoring_enabled,
            "group_id": device.group_id,
            "acknowledged": device.acknowledged,
            "iconUrl": icon_url,
            "width": width,
            "height": height,
        }
        notify_device_updated(device.map_id, device_data)

        # Аудит
        new_values = {
            "name": device.name,
            "type_id": device.type_id,
            "pos_x": device.pos_x,
            "pos_y": device.pos_y,
            "group_id": device.group_id,
            "monitoring_enabled": device.monitoring_enabled,
            "ips": [ip.ip_address for ip in device.ips],
            "primary_ip": device.primary_ip or next((ip.ip_address for ip in device.ips), ""),
        }
        log_device_action(
            action="update_device",
            device_id=device_id,
            device_name=device.name,
            map_id=device.map_id,
            old_values=old_values,
            new_values=new_values,
        )

        return jsonify({"status": "ok", "id": device_id})

    except ValueError as e:
        db.session.rollback()
        api_logger.warning(f"Validation error updating device {device_id}: {e}")
        return jsonify({"error": str(e)}), 400
    except Exception:
        db.session.rollback()
        api_logger.exception(f"Error updating device {device_id}")
        return jsonify({"error": "Internal server error"}), 500


@devices_bp.route("/device/<int:device_id>/acknowledgment", methods=["PUT"])
@login_required
@require_device_edit
def set_device_acknowledgment(device_id):
    """Mark an active availability incident as known or clear the mark."""
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or type(data.get("acknowledged")) is not bool:
        return jsonify({"error": "acknowledged must be a boolean"}), 400

    device = db.session.get(Device, device_id)
    if device is None:
        return jsonify({"error": "Device not found"}), 404
    map_id = device.map_id
    acknowledged = data["acknowledged"]
    query = Device.query.filter_by(id=device_id)
    if acknowledged:
        query = query.filter(
            Device.monitoring_enabled.is_(True), Device.status.in_(("down", "partial"))
        )
    if not query.update({Device.acknowledged: acknowledged}, synchronize_session=False):
        return jsonify({"error": "Device has no active availability incident"}), 409
    db.session.commit()
    notify_device_acknowledged(map_id, device_id, acknowledged)
    return jsonify({"id": device_id, "acknowledged": acknowledged})


@devices_bp.route("/device/<int:device_id>", methods=["DELETE"])
@login_required
@require_device_edit
def delete_device(device_id):
    """Удалить устройство."""
    device = device_service.get_device_by_id(device_id)
    if not device:
        return jsonify({"error": "Device not found"}), 404

    try:
        map_id = device.map_id
        device_name = device.name

        # Аудит перед удалением
        log_device_action(
            action="delete_device",
            device_id=device_id,
            device_name=device_name,
            map_id=map_id,
            old_values={"name": device_name, "map_id": map_id},
        )

        device_service.delete_device(device_id)
        notify_device_deleted(map_id, device_id)
        return jsonify({"status": "deleted", "id": device_id})
    except Exception:
        api_logger.exception("Error deleting device")
        return jsonify({"error": "Internal server error"}), 500


def _coordinates(item):
    if not isinstance(item, dict) or any(isinstance(item[k], bool) for k in ("x", "y")):
        raise ValueError("Invalid coordinates")
    x, y = float(item["x"]), float(item["y"])
    if not math.isfinite(x) or not math.isfinite(y):
        raise ValueError("Invalid coordinates")
    return x, y


@devices_bp.route("/device/<int:device_id>/position", methods=["PUT"])
@login_required
@require_device_edit
def update_position(device_id):
    """Обновить позицию устройства."""
    device = device_service.get_device_by_id(device_id)
    if not device:
        return jsonify({"error": "Device not found"}), 404

    try:
        x, y = _coordinates(request.get_json(silent=True))
    except (KeyError, TypeError, ValueError, OverflowError):
        return jsonify(error="Finite x and y are required"), 400

    try:
        device_service.update_device_position(device_id, x, y)
        notify_device_position_updated(device.map_id, device_id, x, y)
        return jsonify({"status": "ok"})
    except Exception:
        api_logger.exception("Error updating position")
        return jsonify({"error": "Internal server error"}), 500


@devices_bp.route("/map/<int:map_id>/devices/bulk", methods=["PUT"])
@login_required
def bulk_edit_devices(map_id):
    """Изменить только явно перечисленные устройства этой карты."""
    map_obj = db.session.get(Map, map_id)
    if not map_obj or not can_edit_map(map_id):
        return jsonify({"error": "Access denied"}), 403

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Invalid bulk edit"}), 400
    ids = payload.get("device_ids")
    fields = payload.get("fields", {})
    center = payload.get("center")
    operation_id = payload.get("operation_id")
    if (
        not isinstance(ids, list)
        or not 1 <= len(ids) <= 5000
        or any(type(value) is not int or not 0 < value < 2**63 for value in ids)
        or len(set(ids)) != len(ids)
        or not isinstance(fields, dict)
        or not fields.keys()
        <= {"type_id", "group_id", "monitoring_enabled", "quality_profile_id"}
        or (not fields and center is None)
        or (
            operation_id is not None
            and (not isinstance(operation_id, str) or len(operation_id) > 64)
        )
    ):
        return jsonify({"error": "Invalid device selection or fields"}), 400
    for key in fields.keys() & {"type_id", "group_id", "quality_profile_id"}:
        value = fields[key]
        if key != "type_id" and value is None:
            continue
        if type(value) is not int or not 0 < value < 2**63:
            return jsonify({"error": f"Invalid {key}"}), 400
    if (
        "monitoring_enabled" in fields
        and type(fields["monitoring_enabled"]) is not bool
    ):
        return jsonify({"error": "Invalid monitoring setting"}), 400
    if center is not None:
        if (
            not isinstance(center, list)
            or len(center) != 2
            or any(
                type(value) not in (int, float) or not -1e9 <= value <= 1e9
                for value in center
            )
        ):
            return jsonify({"error": "Invalid center"}), 400
        if map_obj.is_locked:
            return jsonify({"error": "Map is locked"}), 403

    devices = []
    for start in range(0, len(ids), 500):
        devices.extend(
            Device.query.filter_by(map_id=map_id)
            .filter(Device.id.in_(ids[start : start + 500]))
            .all()
        )
    if len(devices) != len(ids):
        return jsonify({"error": "One or more devices do not belong to this map"}), 404

    map_name = map_obj.name
    try:
        if "type_id" in fields:
            device_service.validate_device_type(fields["type_id"])
        if "group_id" in fields:
            device_service.validate_group_for_map(fields["group_id"], map_id)
        if "quality_profile_id" in fields:
            device_service.validate_quality_profile(fields["quality_profile_id"])
        device_service.bulk_update_devices(
            devices, fields, tuple(center) if center is not None else None
        )
    except ValueError as error:
        db.session.rollback()
        return jsonify({"error": str(error)}), 400
    except Exception:
        db.session.rollback()
        api_logger.exception("Bulk device update failed for map %s", map_id)
        return jsonify({"error": "Internal server error"}), 500

    map_service.invalidate_all_sidebar_caches()
    notify_map_updated(map_id, bulk_device_edit=True, operation_id=operation_id)
    log_map_action(
        "bulk_update_devices",
        map_id,
        map_name,
        new_values={
            "device_ids": ids,
            "fields": fields,
            "center": center,
        },
    )
    return jsonify({"status": "ok", "updated": len(devices)})


@devices_bp.route("/devices/positions", methods=["PUT"])
@login_required
def update_devices_positions():
    """Массовое обновление позиций устройств."""
    payload = request.json
    operation_id = None
    if isinstance(payload, dict):
        data = payload.get("positions")
        operation_id = payload.get("operation_id")
        if operation_id is not None and (not isinstance(operation_id, str) or len(operation_id) > 64):
            return jsonify(error="Invalid operation ID"), 400
    else:
        data = payload
    routes = payload.get("routes", []) if isinstance(payload, dict) else []
    if not isinstance(routes, list) or len(routes) > 5000 or (
        routes and payload.get("operation") != "layout"
    ):
        return jsonify(error="Invalid layout routes"), 400
    if not isinstance(data, list) or not (data or routes):
        return jsonify({"error": "Invalid request, expected list of {id, x, y}"}), 400

    valid_updates = []
    seen_ids = set()
    for item in data:
        if not isinstance(item, dict):
            return jsonify({"error": "Each update must contain id, x and y"}), 400
        try:
            raw_device_id = item["id"]
            if isinstance(raw_device_id, bool) or (
                isinstance(raw_device_id, float) and not raw_device_id.is_integer()
            ):
                raise ValueError("Invalid device id")
            device_id = int(raw_device_id)
            x, y = _coordinates(item)
        except (KeyError, TypeError, ValueError, OverflowError):
            return (
                jsonify({"error": "Each update must contain numeric id, x and y"}),
                400,
            )
        if device_id <= 0 or device_id in seen_ids:
            return jsonify({"error": "Invalid or duplicate device position"}), 400
        seen_ids.add(device_id)
        if "unplaced" in item and type(item["unplaced"]) is not bool:
            return jsonify(error="unplaced must be a boolean"), 400
        valid_updates.append({"id": device_id, "x": x, "y": y, "unplaced": item.get("unplaced", False)})

    # Keep each IN clause below SQLite's bind-parameter limit so dragging
    # a large group does not fail before the realtime event is broadcast.
    device_ids = sorted(seen_ids)
    device_maps = {}
    query_batch_size = 500
    for start in range(0, len(device_ids), query_batch_size):
        batch_ids = device_ids[start : start + query_batch_size]
        device_maps.update(
            db.session.query(Device.id, Device.map_id)
            .filter(Device.id.in_(batch_ids))
            .all()
        )
    if len(device_maps) != len(seen_ids):
        return jsonify({"error": "One or more devices were not found"}), 404

    map_ids = set(device_maps.values())
    if not map_ids:
        first = routes[0]
        if not isinstance(first, dict) or type(first.get("id")) is not int:
            return jsonify(error="Invalid or duplicate layout link ID"), 400
        link_map = db.session.query(Link.map_id).filter(Link.id == first["id"]).scalar()
        if link_map is None:
            return jsonify(error="Link not found"), 404
        map_ids.add(link_map)
    if len(map_ids) != 1:
        return jsonify({"error": "All devices must belong to the same map"}), 400
    map_id = map_ids.pop()
    if not can_edit_map(map_id):
        return jsonify({"error": "Доступ запрещён"}), 403
    if isinstance(payload, dict) and payload.get("operation") == "layout":
        map_obj = db.session.get(Map, map_id)
        if not map_obj or map_obj.is_locked:
            return jsonify({"error": "Карта заблокирована"}), 403

    # Only automatic geometry participates in this operation. The expected
    # value protects against a different editor changing the route meanwhile.
    route_updates = {}
    for change in routes:
        if not isinstance(change, dict) or type(change.get("id")) is not int or change["id"] in route_updates:
            return jsonify(error="Invalid or duplicate layout link ID"), 400
        if not {"before", "after"}.issubset(change):
            return jsonify(error="Incomplete layout route"), 400
        for key in ("before", "after"):
            route = change[key]
            if route is not None and (
                not isinstance(route, dict) or route.get("origin") != "layout" or route.get("mode") != "segments"
            ):
                return jsonify(error="Invalid automatic route"), 400
            try:
                validate_link_routing({"manual_route": route})
            except ValueError as error:
                return jsonify(error=str(error)), 400
        route_updates[change["id"]] = change

    try:
        # Keep route validation and writes in the same transaction as positions.
        links = {}
        link_ids = sorted(route_updates)
        for start in range(0, len(link_ids), query_batch_size):
            batch = link_ids[start : start + query_batch_size]
            query = Link.query.filter(Link.map_id == map_id, Link.id.in_(batch)).order_by(Link.id)
            links.update((link.id, link) for link in query.with_for_update())
        if len(links) != len(route_updates) or any(
            link.manual_route != route_updates[link_id]["before"] for link_id, link in links.items()
        ):
            db.session.rollback()
            return jsonify(error="Layout route changed or is protected"), 409
        for link_id, link in links.items():
            link.manual_route = route_updates[link_id]["after"]
        if valid_updates:
            updated = device_service.update_devices_positions(valid_updates, map_id=map_id)
        else:
            db.session.commit()
            map_service.invalidate_map_elements_cache(map_id)
            updated = 0
        route_payload = [{"id": link_id, "manual_route": change["after"]}
                         for link_id, change in route_updates.items()]
        notify_bulk_position_updated(map_id, valid_updates, operation_id=operation_id, route_updates=route_payload)
        return jsonify({"status": "ok", "updated": updated})
    except Exception:
        db.session.rollback()
        api_logger.exception("Error updating multiple positions")
        return jsonify({"error": "Internal server error"}), 500
