"""
Сервис для работы со связями (Links).
"""

from models import Link, db
from utils.logger import api_logger
from .link_routing import validate_link_routing


def get_link_by_id(link_id: int):
    """Получить связь по ID или вернуть None."""
    return db.session.get(Link, link_id)


LINK_DISPLAY_NAME_FIELDS = ("display_name", "source_display_name", "target_display_name")
LINK_FIELDS = (
    "source_interface", "target_interface", "link_type", "line_color",
    "line_width", "line_style", "font_size", "enabled", "manual_route",
)


def link_values(link, *, include_names=True):
    fields = (*LINK_FIELDS, *LINK_DISPLAY_NAME_FIELDS) if include_names else LINK_FIELDS
    return {key: getattr(link, key) for key in fields}


def serialize_link(link, *, include_names=False):
    return {
        "id": link.id,
        "source_device_id": link.source_device_id,
        "target_device_id": link.target_device_id,
        **link_values(link, include_names=include_names),
    }


def normalize_link_display_name(value, field="display_name"):
    """Validate the optional map caption without changing interface identifiers."""
    if value is None:
        return None
    if not isinstance(value, str) or len(value.strip()) > 80:
        raise ValueError(f"{field} must be a string of up to 80 characters or null")
    return value.strip() or None


def create_link(
    map_id: int,
    source_id: int,
    target_id: int,
    src_iface: str = "eth0",
    tgt_iface: str = "eth0",
    link_type: str = None,
    line_color: str = "#6c757d",
    line_width: int = 2,
    line_style: str = "solid",
    font_size: int = 8,
    enabled: bool = True,
    manual_route: dict = None,
    commit: bool = True,
    display_name: str | None = None,
    source_display_name: str | None = None,
    target_display_name: str | None = None,
) -> Link:
    """Создать связь между устройствами."""
    validate_link_routing({"enabled": enabled, "manual_route": manual_route})
    link = Link(
        map_id=map_id,
        source_device_id=source_id,
        target_device_id=target_id,
        source_interface=src_iface,
        display_name=normalize_link_display_name(display_name),
        source_display_name=normalize_link_display_name(source_display_name, "source_display_name"),
        target_display_name=normalize_link_display_name(target_display_name, "target_display_name"),
        target_interface=tgt_iface,
        link_type=link_type,
        line_color=line_color,
        line_width=line_width,
        line_style=line_style,
        font_size=font_size,
        enabled=enabled,
        manual_route=manual_route,
    )
    db.session.add(link)
    if not commit:
        db.session.flush()
        return link
    db.session.commit()
    api_logger.info(f"Link created: ID={link.id}")

    # Инвалидируем кэш элементов карты.
    # Импорт ЗДЕСЬ, а не наверху файла — это настоящий, необходимый обход
    # циклического импорта: map_service.py сам импортирует этот модуль
    # (через "from services import (..., link_service, group_service,
    # shape_service, ...)" — см. map_service.py) для построения общего
    # фасада services.*. Если поднять этот импорт на верхний уровень файла,
    # получится ImportError: cannot import name ... from partially
    # initialized module 'services.map_service' — проверено, воспроизводится.
    from .map_service import invalidate_map_elements_cache

    invalidate_map_elements_cache(map_id)
    api_logger.info(f"Invalidated cache for map {map_id}")

    return link


def update_link(link_id: int, *, commit: bool = True, **kwargs) -> Link:
    """Обновить поля связи."""
    validate_link_routing(kwargs)
    for field in LINK_DISPLAY_NAME_FIELDS:
        if field in kwargs:
            kwargs[field] = normalize_link_display_name(kwargs[field], field)
    link = Link.query.get_or_404(link_id)

    for field in (*LINK_FIELDS, *LINK_DISPLAY_NAME_FIELDS):
        if field in kwargs:
            setattr(link, field, kwargs[field])

    if not commit:
        db.session.flush()
        return link
    db.session.commit()
    api_logger.info(f"Link updated: ID={link_id}")

    # Инвалидируем кэш элементов карты.
    # Импорт ЗДЕСЬ, а не наверху файла — это настоящий, необходимый обход
    # циклического импорта: map_service.py сам импортирует этот модуль
    # (через "from services import (..., link_service, group_service,
    # shape_service, ...)" — см. map_service.py) для построения общего
    # фасада services.*. Если поднять этот импорт на верхний уровень файла,
    # получится ImportError: cannot import name ... from partially
    # initialized module 'services.map_service' — проверено, воспроизводится.
    from .map_service import invalidate_map_elements_cache

    invalidate_map_elements_cache(link.map_id)
    api_logger.info(f"  🗑️ Invalidated cache for map {link.map_id}")

    return link


def delete_link(link_id: int) -> int:
    """Удалить связь."""
    link = Link.query.get_or_404(link_id)
    map_id = link.map_id
    db.session.delete(link)
    db.session.commit()
    api_logger.info(f"Link deleted: ID={link_id}")

    # Инвалидируем кэш элементов карты.
    # Импорт ЗДЕСЬ, а не наверху файла — это настоящий, необходимый обход
    # циклического импорта: map_service.py сам импортирует этот модуль
    # (через "from services import (..., link_service, group_service,
    # shape_service, ...)" — см. map_service.py) для построения общего
    # фасада services.*. Если поднять этот импорт на верхний уровень файла,
    # получится ImportError: cannot import name ... from partially
    # initialized module 'services.map_service' — проверено, воспроизводится.
    from .map_service import invalidate_map_elements_cache

    invalidate_map_elements_cache(map_id)
    api_logger.info(f"Invalidated cache for map {map_id}")

    return link_id
