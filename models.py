from datetime import datetime
import hashlib
from flask_login import UserMixin
from werkzeug.security import generate_password_hash, check_password_hash
from extensions import db


class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(64), unique=True, index=True)
    password_hash = db.Column(db.String(128))
    is_admin = db.Column(db.Boolean, default=False)
    is_operator = db.Column(db.Boolean, default=False)
    must_change_password = db.Column(db.Boolean, default=False, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.now)
    last_map_id = db.Column(db.Integer, db.ForeignKey("map.id"), nullable=True)
    locale = db.Column(db.String(8), nullable=True)  # 'ru' / 'en' / None (авто)

    # Явно указываем foreign_keys для связи maps
    maps = db.relationship(
        "Map", backref="owner", lazy="dynamic", foreign_keys="Map.owner_id"
    )
    last_map = db.relationship("Map", foreign_keys=[last_map_id])

    def set_password(self, password):
        self.password_hash = generate_password_hash(password)

    def get_id(self):
        # Changing the password invalidates every previously issued login ID,
        # including remember cookies, without storing another database secret.
        digest = hashlib.sha256((self.password_hash or '').encode()).hexdigest()
        return f"{self.id}:{digest}"

    def check_password(self, password):
        return check_password_hash(self.password_hash, password)


class DeviceType(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(64))
    icon_filename = db.Column(db.String(256))
    width = db.Column(db.Integer, nullable=True)  # ширина иконки в пикселях
    height = db.Column(db.Integer, nullable=True)  # высота иконки в пикселях
    devices = db.relationship("Device", backref="type", lazy="dynamic")


class QualityProfile(db.Model):
    """
    Профиль порогов качества ICMP (потери/задержка/джиттер -> good/degraded/bad).

    Раньше эти пороги были захардкожены в коде (calculate_quality). Теперь
    один профиль с is_default=True действует на все устройства, у которых
    quality_profile_id не задан явно (NULL) — а для отдельных устройств можно
    точечно назначить другой профиль (например, более мягкий для линка с
    заведомо высокой задержкой, или более строгий для критичного сервиса).
    """

    __tablename__ = "quality_profile"
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(64), nullable=False, unique=True)
    is_default = db.Column(db.Boolean, default=False, nullable=False)
    # "Снижено" (degraded) — от этого значения и выше по каждой метрике.
    loss_degraded_percent = db.Column(db.Float, nullable=False, default=1.0)
    latency_degraded_ms = db.Column(db.Float, nullable=False, default=50.0)
    jitter_degraded_ms = db.Column(db.Float, nullable=False, default=10.0)
    # "Плохое" (bad) — от этого значения и выше по каждой метрике.
    loss_bad_percent = db.Column(db.Float, nullable=False, default=5.0)
    latency_bad_ms = db.Column(db.Float, nullable=False, default=100.0)
    jitter_bad_ms = db.Column(db.Float, nullable=False, default=30.0)
    created_at = db.Column(db.DateTime, default=datetime.now)

    devices = db.relationship("Device", backref="quality_profile", lazy="dynamic")

    __table_args__ = (
        # Ровно один профиль-дефолт — по значению колонки нельзя выразить
        # "только один True" через обычный constraint без вычисляемого
        # индекса, специфичного для БД, поэтому проверка "остался ли хотя бы
        # один дефолт" делается в сервисе (см. quality_profile_service.py) при
        # удалении/смене дефолта, а не на уровне схемы.
    )


class Device(db.Model):
    __tablename__ = "device"
    __table_args__ = (
        db.Index(
            "idx_device_map_monitoring_status", "map_id", "monitoring_enabled", "status"
        ),
        db.Index("idx_device_map_id", "map_id"),
        db.Index("idx_device_status", "status"),
    )
    id = db.Column(db.Integer, primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id"), index=True)
    type_id = db.Column(db.Integer, db.ForeignKey("device_type.id"), index=True)
    name = db.Column(db.String(255))
    primary_ip = db.Column(db.String(45), nullable=True)
    monitoring_ip = db.Column(db.String(45), nullable=True)
    ips = db.relationship(
        "DeviceIP", back_populates="device", cascade="all, delete-orphan"
    )
    font_size = db.Column(db.Integer, nullable=True)
    pos_x = db.Column(db.Float, default=0)
    pos_y = db.Column(db.Float, default=0)
    unplaced = db.Column(db.Boolean, nullable=False, default=False, server_default=db.false())
    status = db.Column(db.String(10), default="up")
    last_check = db.Column(db.DateTime, default=datetime.now)
    group_id = db.Column(db.Integer, db.ForeignKey("group.id"), index=True)
    monitoring_enabled = db.Column(db.Boolean, default=True)
    acknowledged = db.Column(db.Boolean, nullable=False, server_default=db.false())
    # Последнее рассчитанное качество ICMP для быстрого отображения на карте.
    quality_status = db.Column(db.String(12), default="unknown", nullable=False)
    quality_latency_ms = db.Column(db.Float, nullable=True)
    quality_jitter_ms = db.Column(db.Float, nullable=True)
    quality_loss_percent = db.Column(db.Float, nullable=True)
    quality_last_check = db.Column(db.DateTime, nullable=True)
    # NULL = устройство использует профиль, помеченный is_default=True (а не
    # "профиль по умолчанию на момент назначения") — если админ поменяет,
    # какой профиль дефолтный, устройства без явного профиля автоматически
    # подхватят новый дефолт, что и ожидается от "по умолчанию".
    quality_profile_id = db.Column(
        db.Integer,
        db.ForeignKey("quality_profile.id", use_alter=True),
        nullable=True,
        index=True,
    )

    source_links = db.relationship(
        "Link",
        foreign_keys="Link.source_device_id",
        backref="source",
        lazy="dynamic",
        cascade="all, delete-orphan",
    )
    target_links = db.relationship(
        "Link",
        foreign_keys="Link.target_device_id",
        backref="target",
        lazy="dynamic",
        cascade="all, delete-orphan",
    )


class DeviceIP(db.Model):
    __tablename__ = "device_ips"
    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(
        db.Integer, db.ForeignKey("device.id", ondelete="CASCADE"), nullable=False
    )
    ip_address = db.Column(db.String(45), nullable=False)
    created_at = db.Column(db.DateTime, default=db.func.now())
    device = db.relationship("Device", back_populates="ips")


class Link(db.Model):
    __tablename__ = "link"
    __table_args__ = (db.Index("idx_link_map_id", "map_id"),)
    id = db.Column(db.Integer, primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id"), index=True)
    source_device_id = db.Column(db.Integer, db.ForeignKey("device.id"), index=True)
    target_device_id = db.Column(db.Integer, db.ForeignKey("device.id"), index=True)
    display_name = db.Column(db.String(80), nullable=True)
    source_display_name = db.Column(db.String(80), nullable=True)
    target_display_name = db.Column(db.String(80), nullable=True)
    source_interface = db.Column(db.String(32), default="eth0")
    target_interface = db.Column(db.String(32), default="eth0")
    # Новые поля для кастомизации линии
    link_type = db.Column(
        db.String(20), nullable=True
    )  # например: '100m', '1G', 'vlan', 'radio'
    line_color = db.Column(db.String(7), default="#6c757d")  # hex-код цвета
    line_width = db.Column(db.Integer, default=2)  # толщина линии в пикселях
    line_style = db.Column(db.String(10), default="solid")  # solid, dashed, dotted
    enabled = db.Column(db.Boolean, nullable=False, default=True, server_default="1")
    manual_route = db.Column(db.JSON, nullable=True)
    font_size = db.Column(db.Integer, default=8)


# Membership tables deliberately contain no map_id: an object can only be
# assigned through the layer API, which validates that both objects belong to
# the same map.  Keeping this normalized also makes deletion of a layer safe.
map_layer_device = db.Table(
    "map_layer_device",
    db.Column("layer_id", db.Integer, db.ForeignKey("map_layer.id", ondelete="CASCADE"), primary_key=True),
    db.Column("device_id", db.Integer, db.ForeignKey("device.id", ondelete="CASCADE"), primary_key=True),
)
map_layer_link = db.Table(
    "map_layer_link",
    db.Column("layer_id", db.Integer, db.ForeignKey("map_layer.id", ondelete="CASCADE"), primary_key=True),
    db.Column("link_id", db.Integer, db.ForeignKey("link.id", ondelete="CASCADE"), primary_key=True),
)


class Settings(db.Model):
    key = db.Column(db.String(64), primary_key=True)
    value = db.Column(db.String(256))


class Map(db.Model):
    __table_args__ = {"extend_existing": True}
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(128))
    owner_id = db.Column(db.Integer, db.ForeignKey("user.id"))
    created_at = db.Column(db.DateTime, default=datetime.now)
    background_image = db.Column(db.String(256), nullable=True)
    is_locked = db.Column(db.Boolean, default=False, nullable=False)  # Блокировка карты
    # NULL = карта лежит в корне сайдбара, вне какой-либо папки.
    folder_id = db.Column(
        db.Integer,
        db.ForeignKey("map_folder.id", use_alter=True),
        nullable=True,
        index=True,
    )
    # Порядок среди "соседей" в дереве сайдбара — задаётся drag-and-drop'ом.
    position = db.Column(db.Integer, default=0, nullable=False)
    devices = db.relationship(
        "Device", backref="map", cascade="all, delete-orphan", lazy="dynamic"
    )
    links = db.relationship(
        "Link", backref="map", cascade="all, delete-orphan", lazy="dynamic"
    )


class MapLayer(db.Model):
    """A named, ordered layer of devices and links on one map."""

    __tablename__ = "map_layer"
    __table_args__ = (
        db.UniqueConstraint("map_id", "name", name="uq_map_layer_name"),
        db.Index("ix_map_layer_map_position", "map_id", "position"),
    )
    id = db.Column(db.Integer, primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id", ondelete="CASCADE"), nullable=False, index=True)
    name = db.Column(db.String(64), nullable=False)
    description = db.Column(db.String(255), nullable=True)
    position = db.Column(db.Integer, nullable=False, default=0)
    created_at = db.Column(db.DateTime, default=datetime.now, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)

    map = db.relationship("Map", backref=db.backref("layers", cascade="all, delete-orphan", lazy="dynamic"))
    devices = db.relationship("Device", secondary=map_layer_device, backref=db.backref("map_layers", lazy="select"), lazy="select")
    links = db.relationship("Link", secondary=map_layer_link, backref=db.backref("map_layers", lazy="select"), lazy="select")


class MapView(db.Model):
    """A display bookmark; deliberately contains no topology data."""
    id = db.Column(db.Integer, primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id", ondelete="CASCADE"), nullable=False, index=True)
    owner_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False, index=True)
    name = db.Column(db.String(80), nullable=False)
    zoom = db.Column(db.Float, nullable=False)
    pan_x = db.Column(db.Float, nullable=False)
    pan_y = db.Column(db.Float, nullable=False)
    visible_layer_ids = db.Column(db.JSON, nullable=False)
    is_shared = db.Column(db.Boolean, nullable=False, default=False)
    created_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    updated_at = db.Column(db.DateTime, nullable=False, default=datetime.now, onupdate=datetime.now)
    map = db.relationship("Map", backref=db.backref("saved_views", cascade="all, delete-orphan"))
    owner = db.relationship("User", backref=db.backref("saved_views", cascade="all, delete-orphan"))


class UserMapViewDefault(db.Model):
    user_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="CASCADE"), primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id", ondelete="CASCADE"), primary_key=True)
    view_id = db.Column(db.Integer, db.ForeignKey("map_view.id", ondelete="CASCADE"), nullable=False)
    view = db.relationship("MapView", backref=db.backref("defaults", cascade="all, delete-orphan"))
    user = db.relationship("User", backref=db.backref("view_defaults", cascade="all, delete-orphan"))
    map = db.relationship("Map", backref=db.backref("view_defaults", cascade="all, delete-orphan"))


class MapFolder(db.Model):
    """
    Папка сайдбара для группировки карт (дерево папок/подпапок).

    Права на папку (FolderPermission) действуют на ВСЕ карты внутри неё и во
    всех вложенных подпапках — это позволяет выдавать доступ сразу на группу
    карт, а не на каждую по отдельности.
    """

    __tablename__ = "map_folder"
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(128), nullable=False)
    # NULL = папка верхнего уровня.
    parent_id = db.Column(
        db.Integer,
        db.ForeignKey("map_folder.id", use_alter=True),
        nullable=True,
        index=True,
    )
    owner_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.now)
    # Порядок среди "соседей" на том же уровне дерева — см. Map.position.
    position = db.Column(db.Integer, default=0, nullable=False)

    # remote_side=[id] — self-referential relationship (родитель/подпапки).
    # cascade НЕ ставим "all, delete-orphan" на children: удаление папки с
    # подпапками — осознанное действие, которое явно проверяется в сервисе
    # (см. services/folder_service.py), а не побочный эффект ORM-каскада.
    children = db.relationship(
        "MapFolder",
        backref=db.backref("parent", remote_side=[id]),
        lazy="select",
    )
    maps = db.relationship("Map", backref="folder", lazy="dynamic")


class FolderPermission(db.Model):
    """
    Разрешение на папку карт для пользователя или роли — тот же принцип, что
    и MapPermission, но действует на всю папку (и её подпапки) целиком.
    """

    __tablename__ = "folder_permission"
    id = db.Column(db.Integer, primary_key=True)
    folder_id = db.Column(
        db.Integer,
        db.ForeignKey("map_folder.id", use_alter=True),
        nullable=False,
        index=True,
    )
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=True, index=True)
    role = db.Column(db.String(20), nullable=True)  # 'viewer', 'editor', 'admin'

    folder = db.relationship("MapFolder", backref="permissions", lazy="select")
    user = db.relationship("User", backref="folder_permissions", lazy="select")

    __table_args__ = (
        db.CheckConstraint(
            "(user_id IS NOT NULL) OR (role IS NOT NULL)",
            name="check_folder_user_or_role",
        ),
        # Только (folder_id, user_id) — умышленно БЕЗ аналога uq_map_role из
        # MapPermission: тот UniqueConstraint(map_id, role) без user_id стоит
        # на паре (map_id, role) целиком, из-за чего ДВУМ разным пользователям
        # нельзя выдать одну и ту же персональную роль на одну карту — второй
        # INSERT падает по уникальности, хотя user_id у записей разный. Здесь
        # не повторяем эту ловушку; защита от дублей персональных разрешений —
        # через (folder_id, user_id), а дубли ролевых (user_id IS NULL)
        # разрешений проверяются в сервисе перед INSERT (см. grant_map_role_permission
        # для карт — тот же паттерн применён в folder_service.py).
        db.UniqueConstraint("folder_id", "user_id", name="uq_folder_user"),
    )


class MapPermission(db.Model):
    """
    Разрешения на карту для пользователей и ролей.

    Позволяет гибко управлять доступом:
    - Владелец карты всегда имеет полный доступ
    - Можно дать доступ конкретному пользователю (user_id)
    - Можно дать доступ всем операторам (role='viewer' или 'editor')
    """

    __tablename__ = "map_permission"
    id = db.Column(db.Integer, primary_key=True)
    map_id = db.Column(
        db.Integer, db.ForeignKey("map.id", use_alter=True), nullable=False, index=True
    )
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=True, index=True)
    role = db.Column(db.String(20), nullable=True)  # 'viewer', 'editor', 'admin'

    # Отношения (lazy='select' для many-to-one)
    map = db.relationship("Map", backref="permissions", lazy="select")
    user = db.relationship("User", backref="map_permissions", lazy="select")

    # Один из user_id или role должен быть заполнен
    __table_args__ = (
        db.CheckConstraint(
            "(user_id IS NOT NULL) OR (role IS NOT NULL)", name="check_user_or_role"
        ),
        db.UniqueConstraint("map_id", "user_id", name="uq_map_user"),
        db.UniqueConstraint("map_id", "role", name="uq_map_role"),
    )


class DeviceHistory(db.Model):
    __tablename__ = "device_history"
    __table_args__ = (
        db.Index("idx_device_history_device_id_timestamp", "device_id", "timestamp"),
    )
    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(db.Integer, db.ForeignKey("device.id"), index=True)
    old_status = db.Column(db.String(10))
    new_status = db.Column(db.String(10))
    timestamp = db.Column(db.DateTime, default=datetime.now, index=True)

    device = db.relationship("Device", backref="history")


class DeviceQualityHistory(db.Model):
    """Пятиминутные агрегаты качества ICMP для устройства."""

    __tablename__ = "device_quality_history"
    __table_args__ = (
        db.Index("idx_device_quality_device_timestamp", "device_id", "timestamp"),
    )

    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(
        db.Integer,
        db.ForeignKey("device.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    timestamp = db.Column(db.DateTime, default=datetime.now, nullable=False, index=True)
    samples = db.Column(db.Integer, nullable=False, default=0)
    loss_percent = db.Column(db.Float, nullable=False, default=100.0)
    latency_min_ms = db.Column(db.Float, nullable=True)
    latency_avg_ms = db.Column(db.Float, nullable=True)
    latency_max_ms = db.Column(db.Float, nullable=True)
    jitter_ms = db.Column(db.Float, nullable=True)
    quality = db.Column(db.String(12), nullable=False, default="unknown")

    device = db.relationship(
        "Device", backref=db.backref("quality_history", lazy="dynamic")
    )


class Group(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(64), nullable=False)
    color = db.Column(db.String(7), default="#3498db")  # hex-код цвета
    font_size = db.Column(db.Integer, default=11)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id"), index=True)
    map = db.relationship("Map", backref="groups")
    devices = db.relationship("Device", backref="group", lazy="dynamic")

    # Вложенные группы
    parent_group_id = db.Column(
        db.Integer, db.ForeignKey("group.id"), nullable=True, index=True
    )
    children = db.relationship(
        "Group", backref=db.backref("parent", remote_side=[id]), lazy="dynamic"
    )


class UserMapSettings(db.Model):
    """Настройки просмотра карты для конкретного пользователя."""

    __tablename__ = "user_map_settings"
    user_id = db.Column(
        db.Integer, db.ForeignKey("user.id"), primary_key=True, index=True
    )
    map_id = db.Column(
        db.Integer, db.ForeignKey("map.id"), primary_key=True, index=True
    )
    pan_x = db.Column(db.Float, default=0)
    pan_y = db.Column(db.Float, default=0)
    zoom = db.Column(db.Float, default=1)
    # NULL means "all layers visible" (the default); [] intentionally means
    # that this user hid every layer on this map.
    visible_layer_ids = db.Column(db.JSON, nullable=True)

    user = db.relationship("User", backref="map_settings")
    map = db.relationship("Map", backref="user_settings")


class MapShape(db.Model):
    __tablename__ = "map_shape"
    id = db.Column(db.Integer, primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id"), nullable=False, index=True)
    shape_type = db.Column(
        db.String(20), nullable=False
    )  # square, rectangle, triangle, circle, diamond
    x = db.Column(db.Float, nullable=False)
    y = db.Column(db.Float, nullable=False)
    width = db.Column(db.Float, nullable=False)
    height = db.Column(db.Float, nullable=False)
    font_size = db.Column(db.Integer, default=12)
    color = db.Column(db.String(7), nullable=False, default="#3498db")
    opacity = db.Column(db.Float, nullable=False, default=1.0)
    description = db.Column(db.String(255), nullable=True)

    target_map_id = db.Column(db.Integer, db.ForeignKey("map.id", ondelete="SET NULL"))
    portal_shape = db.Column(db.String(12), nullable=True)

    map = db.relationship("Map", foreign_keys=[map_id], backref="shapes")


class AuditLog(db.Model):
    """
    Журнал аудита всех значимых действий в системе.

    Логирует:
    - Действия с картами (создание, редактирование, удаление, блокировка)
    - Действия с устройствами (CRUD)
    - Изменения прав доступа
    - Действия с пользователями (вход, выход, смена пароля)
    - Изменения настроек
    """

    __tablename__ = "audit_log"
    __table_args__ = (
        db.Index("idx_audit_user_timestamp", "user_id", "timestamp"),
        db.Index("idx_audit_target", "target_type", "target_id"),
        db.Index("idx_audit_action", "action"),
    )

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), index=True)
    username = db.Column(db.String(64))  # Денормализация для быстрого поиска
    action = db.Column(
        db.String(50), nullable=False, index=True
    )  # create_device, delete_map
    target_type = db.Column(db.String(30), index=True)  # device, map, user, permission
    target_id = db.Column(db.Integer, index=True)
    target_name = db.Column(db.String(128))  # Название объекта (имя карты, устройства)
    old_values = db.Column(db.JSON)  # Предыдущие значения (для обновлений)
    new_values = db.Column(db.JSON)  # Новые значения
    ip_address = db.Column(db.String(45))  # IP адрес клиента
    user_agent = db.Column(db.String(256))  # User-Agent браузера
    timestamp = db.Column(db.DateTime, default=datetime.now, index=True)

    # Отношения
    user = db.relationship("User", backref="audit_logs")


class SnmpConfiguration(db.Model):
    """Global, per-device and named discovery credentials share one cipher."""
    scope = db.Column(db.String(64), primary_key=True)
    device_id = db.Column(db.Integer, db.ForeignKey("device.id", ondelete="CASCADE"), unique=True)
    mode = db.Column(db.String(16), nullable=False, default="inherit")
    options = db.Column(db.JSON, nullable=False, default=dict)
    encrypted_secrets = db.Column(db.Text, nullable=True)
    last_success = db.Column(db.DateTime, nullable=True)
    device = db.relationship("Device", backref=db.backref("snmp_configuration", uselist=False, cascade="all, delete-orphan"))

class SnmpInterface(db.Model):
    __table_args__ = (db.Index('ix_snmp_interface_device_active', 'device_id', 'active'),)
    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(db.Integer, db.ForeignKey('device.id', ondelete='CASCADE'), nullable=False)
    if_index = db.Column(db.Integer, nullable=False)
    name = db.Column(db.String(255), nullable=False, default='')
    description = db.Column(db.Text, nullable=False, default='')
    mac = db.Column(db.String(128), nullable=False, default='')
    details = db.Column(db.JSON, nullable=False, default=dict)
    active = db.Column(db.Boolean, nullable=False, default=True)
    last_discovered = db.Column(db.DateTime, nullable=False, default=datetime.now)
    device = db.relationship('Device', backref=db.backref('snmp_interfaces', cascade='all, delete-orphan'))

class SnmpDiscoveryBatch(db.Model):
    id = db.Column(db.String(36), primary_key=True)
    map_id = db.Column(db.Integer, db.ForeignKey('map.id', ondelete='CASCADE'), nullable=False, index=True)
    owner_id = db.Column(db.Integer, db.ForeignKey('user.id', ondelete='SET NULL'), nullable=True)
    status = db.Column(db.String(20), nullable=False, default='queued')
    device_tokens = db.Column(db.JSON, nullable=False, default=dict)
    outcomes = db.Column(db.JSON, nullable=False, default=dict)
    skipped = db.Column(db.JSON, nullable=False, default=list)
    created_at = db.Column(db.DateTime, nullable=False, default=datetime.now, index=True)
    updated_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    map = db.relationship('Map', backref=db.backref('snmp_discovery_batches', cascade='all, delete-orphan'))


class SnmpDiscoveryBatchItem(db.Model):
    batch_id = db.Column(db.String(36), db.ForeignKey('snmp_discovery_batch.id', ondelete='CASCADE'), primary_key=True)
    # Keep completed progress when a device is intentionally removed.
    device_id = db.Column(db.Integer, primary_key=True)
    token = db.Column(db.String(36), nullable=False)
    result = db.Column(db.JSON(none_as_null=True), nullable=True)
    batch = db.relationship('SnmpDiscoveryBatch', backref=db.backref('items', cascade='all, delete-orphan', lazy='select'))


class SnmpDiscovery(db.Model):
    __table_args__ = (db.Index('ix_snmp_discovery_queue','status','priority','updated_at'),)
    device_id = db.Column(db.Integer, db.ForeignKey('device.id', ondelete='CASCADE'), primary_key=True)
    token = db.Column(db.String(36), nullable=False)
    status = db.Column(db.String(20), nullable=False, default='queued')
    priority = db.Column(db.Integer, nullable=False, default=0, server_default='0')
    results = db.Column(db.JSON, nullable=False, default=dict)
    error = db.Column(db.String(255), nullable=True)
    updated_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    device = db.relationship('Device', backref=db.backref('snmp_discovery', uselist=False, cascade='all, delete-orphan'))

class SnmpDeviceSchedule(db.Model):
    device_id = db.Column(db.Integer, db.ForeignKey('device.id', ondelete='CASCADE'), primary_key=True)
    next_discovery = db.Column(db.Float, nullable=False, default=0, index=True)
    next_inventory = db.Column(db.Float, nullable=False, default=0, index=True)
    inventory_status = db.Column(db.String(20), nullable=False, default='idle', index=True)
    inventory_token = db.Column(db.String(36), nullable=True)
    inventory_map_id = db.Column(db.Integer, nullable=True)
    inventory_updated = db.Column(db.Float, nullable=False, default=0)
    inventory_attempt = db.Column(db.Float, nullable=False, default=0)
    inventory_success = db.Column(db.Float, nullable=True)
    inventory_failures = db.Column(db.Integer, nullable=False, default=0)
    inventory_error = db.Column(db.String(255), nullable=True)
    inventory_automatic = db.Column(db.Boolean, nullable=False, default=False)
    alert_state = db.Column(db.JSON, nullable=True)
    device = db.relationship('Device', backref=db.backref('snmp_schedule', uselist=False, cascade='all, delete-orphan'))


class SnmpInterfaceMonitor(db.Model):
    interface_id = db.Column(db.Integer, db.ForeignKey('snmp_interface.id', ondelete='CASCADE'), primary_key=True)
    standalone = db.Column(db.Boolean, nullable=False, default=False)
    speed_override = db.Column(db.BigInteger, nullable=True)
    baseline = db.Column(db.JSON, nullable=True)
    alert_state = db.Column(db.JSON, nullable=True)
    latest = db.Column(db.JSON, nullable=False, default=dict)
    failures = db.Column(db.Integer, nullable=False, default=0)
    next_poll = db.Column(db.Float, nullable=False, default=0, index=True)
    interface = db.relationship('SnmpInterface', backref=db.backref('monitor', uselist=False, cascade='all, delete-orphan'))


class SnmpLinkInterface(db.Model):
    link_id = db.Column(db.Integer, db.ForeignKey('link.id', ondelete='CASCADE'), primary_key=True)
    side = db.Column(db.String(6), primary_key=True)
    interface_id = db.Column(db.Integer, db.ForeignKey('snmp_interface.id', ondelete='CASCADE'), nullable=False, index=True)
    enabled = db.Column(db.Boolean, nullable=False, default=False)
    link = db.relationship('Link', backref=db.backref('snmp_bindings', cascade='all, delete-orphan'))
    interface = db.relationship('SnmpInterface', backref=db.backref('link_bindings', cascade='all, delete-orphan'))


class SnmpInterfaceHistory(db.Model):
    __table_args__ = (
        db.Index("ix_snmp_history_interface_time", "interface_id", "timestamp"),
        db.Index("ix_snmp_history_time", "timestamp"),
    )
    id = db.Column(db.Integer, primary_key=True)
    interface_id = db.Column(db.Integer, db.ForeignKey('snmp_interface.id', ondelete='CASCADE'), nullable=False)
    timestamp = db.Column(db.DateTime, nullable=False)
    metrics = db.Column(db.JSON, nullable=False)
    interface = db.relationship('SnmpInterface', backref=db.backref('metric_history', cascade='all, delete-orphan', lazy='dynamic'))


class SnmpEvent(db.Model):
    """Confirmed infrastructure transitions; credentials and topology are excluded."""
    __table_args__ = (
        db.Index('ix_snmp_event_device_id', 'device_id', 'id'),
        db.Index('ix_snmp_event_interface_id', 'interface_id', 'id'),
        {'sqlite_autoincrement': True},
    )
    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(db.Integer, db.ForeignKey('device.id', ondelete='CASCADE'), nullable=False)
    interface_id = db.Column(db.Integer, db.ForeignKey('snmp_interface.id', ondelete='CASCADE'), nullable=True)
    kind = db.Column(db.String(24), nullable=False)
    previous = db.Column(db.String(32), nullable=False)
    state = db.Column(db.String(32), nullable=False)
    severity = db.Column(db.String(12), nullable=False)
    details = db.Column(db.JSON, nullable=False, default=dict)
    created_at = db.Column(db.Float, nullable=False, default=lambda: datetime.now().timestamp(), index=True)
    device = db.relationship('Device', backref=db.backref('snmp_events', cascade='all, delete-orphan'))
    interface = db.relationship('SnmpInterface', backref=db.backref('events', cascade='all, delete-orphan'))


class NetworkDiscoveryJob(db.Model):
    id = db.Column(db.String(36), primary_key=True)
    owner_id = db.Column(db.Integer, db.ForeignKey("user.id", ondelete="SET NULL"), index=True)
    map_id = db.Column(db.Integer, db.ForeignKey("map.id", ondelete="SET NULL"), nullable=True, index=True)
    status = db.Column(db.String(32), nullable=False, default="queued", index=True)
    settings = db.Column(db.JSON, nullable=False, default=dict)
    progress = db.Column(db.JSON, nullable=False, default=dict)
    results = db.Column(db.JSON, nullable=False, default=dict)
    imported = db.Column(db.JSON, nullable=True)
    created_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    updated_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    error = db.Column(db.String(255), nullable=True)


class NetworkDeviceIdentity(db.Model):
    device_id = db.Column(db.Integer, db.ForeignKey("device.id", ondelete="CASCADE"), primary_key=True)
    context = db.Column(db.String(255), nullable=False, default="")
    evidence = db.Column(db.JSON, nullable=False, default=dict)
    addresses = db.Column(db.JSON, nullable=False, default=list)
    updated_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    device = db.relationship("Device", backref=db.backref("network_identity", uselist=False, cascade="all, delete-orphan"))


class NetworkLinkEvidence(db.Model):
    link_id = db.Column(db.Integer, db.ForeignKey("link.id", ondelete="CASCADE"), primary_key=True)
    job_id = db.Column(db.String(36), db.ForeignKey("network_discovery_job.id", ondelete="SET NULL"), nullable=True)
    confidence = db.Column(db.String(32), nullable=False)
    evidence = db.Column(db.JSON, nullable=False, default=dict)
    created_at = db.Column(db.DateTime, nullable=False, default=datetime.now)
    link = db.relationship("Link", backref=db.backref("discovery_evidence", uselist=False, cascade="all, delete-orphan"))

class NetworkProfile(db.Model):
    scope = db.Column(db.String(64), primary_key=True)
    settings = db.Column(db.JSON, nullable=False, default=dict)
    encrypted = db.Column(db.LargeBinary)


class NetworkJob(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(db.Integer, db.ForeignKey("device.id", ondelete="CASCADE"), nullable=False, index=True)
    map_id = db.Column(db.Integer, nullable=False)
    active = db.Column(db.Integer, unique=True)
    state = db.Column(db.String(24), nullable=False, default="queued")
    options = db.Column(db.JSON, nullable=False)
    created = db.Column(db.Float, nullable=False)
    finished = db.Column(db.Float)
    progress = db.Column(db.Integer, default=0)
    error = db.Column(db.String(64))


class NetworkSnapshot(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    device_id = db.Column(db.Integer, db.ForeignKey("device.id", ondelete="CASCADE"), nullable=False)
    dataset = db.Column(db.String(30), nullable=False)
    vrf = db.Column(db.String(80), nullable=False)
    target = db.Column(db.String(50), nullable=False, default="")
    source = db.Column(db.String(32), nullable=False)
    collected = db.Column(db.Float, nullable=False)
    count = db.Column(db.Integer, nullable=False, default=0)
    current = db.Column(db.Boolean, nullable=False, default=False)
    records = db.Column(db.JSON)
    __table_args__ = (db.Index("ix_network_current", device_id, dataset, vrf, target, current),)


class NetworkRoute(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    snapshot_id = db.Column(db.Integer, db.ForeignKey("network_snapshot.id", ondelete="CASCADE"), nullable=False)
    prefix = db.Column(db.String(50), nullable=False)
    family = db.Column(db.Integer, nullable=False)
    protocol = db.Column(db.String(48), nullable=False)
    kind = db.Column(db.String(40), nullable=False)
    distance = db.Column(db.Integer)
    metric = db.Column(db.BigInteger)
    selected = db.Column(db.Boolean)
    fib = db.Column(db.Boolean)
    __table_args__ = (
        db.Index("ix_route_prefix", snapshot_id, prefix, id),
        db.Index("ix_route_protocol", snapshot_id, protocol, id),
        db.Index("ix_route_family", snapshot_id, family, id),
        db.Index("ix_route_kind", snapshot_id, kind, id),
    )


class NetworkHop(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    route_id = db.Column(db.Integer, db.ForeignKey("network_route.id", ondelete="CASCADE"), nullable=False, index=True)
    ip = db.Column(db.String(45), index=True)
    interface = db.Column(db.String(255), index=True)
    vrf = db.Column(db.String(80))
    weight = db.Column(db.Integer)
    state = db.Column(db.String(32))
    recursive = db.Column(db.Boolean)
