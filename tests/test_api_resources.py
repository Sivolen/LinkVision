"""
Тесты API ресурсов LinkVision с проверкой CSRF-токенов.

Покрывают CRUD-операции для всех ресурсов:
- Устройства (devices): create, update, delete, update_position
- Связи (links): create, update, delete
- Группы (groups): create, update, delete
- Фигуры (shapes): create, update, delete
- Карты (maps): update, lock/unlock, viewport, import/export

Тесты используют фикстуры из tests/conftest.py:
- admin / Admin123! — администратор
- testuser / User123! — обычный пользователь
- operator / Operator123! — оператор

Карты:
- Own Map — принадлежит testuser
- Foreign Map — принадлежит admin
- Locked Map — принадлежит testuser, но заблокирована
- Shared Viewer Map — admin владелец, testuser viewer
- Shared Editor Map — admin владелец, testuser editor
- Operator Shared Map — admin владелец, editor для всех операторов
"""

import pytest
from models import Map, Device, DeviceType, Link, Group, MapShape, DeviceIP, db
from services.security_service import rate_limiter

# ============================================================================
# Фикстуры и хелперы
# ============================================================================


@pytest.fixture(autouse=True)
def _reset_rate_limiter():
    """Сбрасываем rate limiter между тестами."""
    rate_limiter.reset_all()
    yield
    rate_limiter.reset_all()


def login(client, username, password):
    """Логин через форму (CSRF отключён в тестовом конфиге)."""
    return client.post(
        "/auth/login",
        data={"username": username, "password": password},
    )


def get_map_id(app, name: str) -> int:
    """Получить ID карты по имени."""
    with app.app_context():
        m = Map.query.filter_by(name=name).first()
        return m.id if m else None


def get_device_type_id(app) -> int:
    """Получить ID первого типа устройства."""
    with app.app_context():
        dt = DeviceType.query.first()
        return dt.id if dt else None


def create_device_via_api(client, map_id, type_id, name="Test Device", ips=None):
    """Создать устройство через API."""
    data = {
        "map_id": map_id,
        "type_id": type_id,
        "name": name,
        "ips": ips or ["192.168.1.1"],
        "x": 100,
        "y": 100,
    }
    return client.post("/api/device", json=data)


# ============================================================================
# Тесты устройств (Devices API)
# ============================================================================


class TestDeviceAPI:
    """Тесты CRUD для устройств."""

    def test_create_device_success(self, app, client):
        """Успешное создание устройства на своей карте."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        resp = create_device_via_api(client, map_id, type_id, "My Router")

        assert resp.status_code == 201
        assert "id" in resp.get_json()

        with app.app_context():
            dev = db.session.get(Device, resp.get_json()["id"])
            assert dev is not None
            assert dev.name == "My Router"
            assert dev.map_id == map_id

    def test_create_device_with_multiple_ips(self, app, client):
        """Создание устройства с несколькими IP-адресами."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        resp = create_device_via_api(
            client,
            map_id,
            type_id,
            "Multi-IP Server",
            ips=["192.168.1.10", "10.0.0.10", "2001:db8::1"],
        )

        assert resp.status_code == 201
        device_id = resp.get_json()["id"]

        with app.app_context():
            ips = DeviceIP.query.filter_by(device_id=device_id).all()
            assert len(ips) == 3
            ip_addresses = [ip.ip_address for ip in ips]
            assert "192.168.1.10" in ip_addresses
            assert "10.0.0.10" in ip_addresses
            assert "2001:db8::1" in ip_addresses

    def test_primary_ip_is_display_only_and_survives_address_changes(self, app, client):
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)
        created = create_device_via_api(client, map_id, type_id, "switch-long.example.net",
            ips=["192.0.2.10", "192.0.2.11"])
        assert created.status_code == 201
        device_id = created.get_json()["id"]
        assert client.put(f"/api/device/{device_id}", json={"primary_ip": "192.0.2.11"}).status_code == 200
        details = client.get(f"/api/device/{device_id}").get_json()
        assert details["primary_ip"] == "192.0.2.11"
        assert details["ips"] == ["192.0.2.10", "192.0.2.11"]
        with app.app_context():
            from services.map_service import get_map_elements
            node = next(row for row in get_map_elements(map_id)["nodes"] if row["data"]["id"] == str(device_id))
            assert node["data"]["ip"] == "192.0.2.11"
        assert client.put(f"/api/device/{device_id}", json={"ips": ["192.0.2.10"]}).status_code == 200
        assert client.get(f"/api/device/{device_id}").get_json()["primary_ip"] == "192.0.2.10"
        assert client.put(f"/api/device/{device_id}", json={"primary_ip": "192.0.2.99"}).status_code == 400

    def test_long_hostname_is_kept_in_api_and_map_card(self, app, client):
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)
        hostname = "distribution-" + "branch-" * 14 + "example.net"
        created = create_device_via_api(client, map_id, type_id, hostname, ips=["192.0.2.20"])
        assert created.status_code == 201
        device_id = created.get_json()["id"]
        assert client.get(f"/api/device/{device_id}").get_json()["name"] == hostname
        with app.app_context():
            from services.map_service import get_map_elements
            node = next(row for row in get_map_elements(map_id)["nodes"] if row["data"]["id"] == str(device_id))
            assert node["data"]["name"] == hostname

    def test_update_device_success(self, app, client):
        """Успешное обновление устройства."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        # Создаём устройство
        create_resp = create_device_via_api(client, map_id, type_id, "Old Name")
        device_id = create_resp.get_json()["id"]

        # Обновляем
        update_resp = client.put(
            f"/api/device/{device_id}",
            json={"name": "New Name", "pos_x": 200, "pos_y": 300},
        )

        assert update_resp.status_code == 200
        with app.app_context():
            dev = db.session.get(Device, device_id)
            assert dev.name == "New Name"
            assert dev.pos_x == 200
            assert dev.pos_y == 300

    def test_update_device_position(self, app, client):
        """Обновление позиции устройства (drag & drop)."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        create_resp = create_device_via_api(client, map_id, type_id)
        device_id = create_resp.get_json()["id"]

        update_resp = client.put(
            f"/api/device/{device_id}/position", json={"x": 500, "y": 600}
        )

        assert update_resp.status_code == 200
        with app.app_context():
            dev = db.session.get(Device, device_id)
            assert dev.pos_x == 500
            assert dev.pos_y == 600

    def test_delete_device_success(self, app, client):
        """Успешное удаление устройства."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        create_resp = create_device_via_api(client, map_id, type_id)
        device_id = create_resp.get_json()["id"]

        delete_resp = client.delete(f"/api/device/{device_id}")

        assert delete_resp.status_code == 200
        with app.app_context():
            dev = db.session.get(Device, device_id)
            assert dev is None

    def test_create_device_on_foreign_map_forbidden(self, app, client):
        """Запрет создания устройства на чужой карте."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Foreign Map")
        type_id = get_device_type_id(app)

        resp = create_device_via_api(client, map_id, type_id)

        assert resp.status_code == 403
        assert resp.get_json()["error"] == "Доступ запрещён"

    def test_create_device_on_locked_map_forbidden(self, app, client):
        """Запрет создания устройства на заблокированной карте."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Locked Map")
        type_id = get_device_type_id(app)

        resp = create_device_via_api(client, map_id, type_id)

        assert resp.status_code == 403

    def test_admin_can_create_device_on_any_map(self, app, client):
        """Администратор может создавать устройства на любой карте."""
        login(client, "admin", "Admin123!")
        map_id = get_map_id(app, "Own Map")  # чужая для admin
        type_id = get_device_type_id(app)

        resp = create_device_via_api(client, map_id, type_id, "Admin Device")

        assert resp.status_code == 201


# ============================================================================
# Тесты связей (Links API)
# ============================================================================


class TestLinkAPI:
    """Тесты CRUD для связей."""

    def test_create_link_success(self, app, client):
        """Успешное создание связи между устройствами."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        # Создаём два устройства
        r1 = create_device_via_api(client, map_id, type_id, "Device 1")
        r2 = create_device_via_api(client, map_id, type_id, "Device 2")
        source_id, target_id = r1.get_json()["id"], r2.get_json()["id"]

        # Создаём связь
        resp = client.post(
            "/api/link",
            json={
                "map_id": map_id,
                "source_id": source_id,
                "target_id": target_id,
                "src_iface": "eth0",
                "tgt_iface": "eth1",
            },
        )

        assert resp.status_code == 201
        link = resp.get_json()["link"]
        assert link["id"] == resp.get_json()["id"]
        assert link["source_interface"] == "eth0"
        assert link["target_interface"] == "eth1"

    def test_create_link_with_custom_style(self, app, client):
        """Создание связи с кастомными стилями."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        r1 = create_device_via_api(client, map_id, type_id, "D1")
        r2 = create_device_via_api(client, map_id, type_id, "D2")

        resp = client.post(
            "/api/link",
            json={
                "map_id": map_id,
                "source_id": r1.get_json()["id"],
                "target_id": r2.get_json()["id"],
                "link_type": "10G",
                "line_color": "#FF5733",
                "line_width": 4,
                "line_style": "dashed",
            },
        )

        assert resp.status_code == 201
        with app.app_context():
            link = db.session.get(Link, resp.get_json()["id"])
            assert link.link_type == "10G"
            assert link.line_color == "#FF5733"
            assert link.line_width == 4
            assert link.line_style == "dashed"

    def test_update_link_success(self, app, client):
        """Успешное обновление связи."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        r1 = create_device_via_api(client, map_id, type_id, "D1")
        r2 = create_device_via_api(client, map_id, type_id, "D2")

        create_resp = client.post(
            "/api/link",
            json={
                "map_id": map_id,
                "source_id": r1.get_json()["id"],
                "target_id": r2.get_json()["id"],
            },
        )
        link_id = create_resp.get_json()["id"]

        update_resp = client.put(
            f"/api/link/{link_id}",
            json={"line_color": "#00FF00", "line_width": 5, "line_style": "dotted"},
        )

        assert update_resp.status_code == 200
        assert update_resp.get_json()["link"]["line_width"] == 5
        with app.app_context():
            link = db.session.get(Link, link_id)
            assert link.line_color == "#00FF00"
            assert link.line_width == 5
            assert link.line_style == "dotted"

    def test_link_display_name_can_be_set_and_cleared_without_changing_ports(self, app, client):
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)
        source = create_device_via_api(client, map_id, type_id, "Display source").get_json()["id"]
        target = create_device_via_api(client, map_id, type_id, "Display target").get_json()["id"]
        created = client.post("/api/link", json={
            "map_id": map_id, "source_id": source, "target_id": target,
            "src_iface": "GigabitEthernet0/1", "tgt_iface": "Gi0/2", "display_name": "  Uplink  ",
        })
        assert created.status_code == 201
        link_id = created.get_json()["id"]
        url = f"/api/link/{link_id}"

        def caption():
            edges = client.get(f"/api/map/{map_id}/elements").get_json()["edges"]
            return next(edge["data"]["display_name"] for edge in edges if str(edge["data"]["id"]) == str(link_id))

        assert caption() == "Uplink"
        assert client.put(url, json={"line_width": 3}).status_code == 200
        assert caption() == "Uplink"
        assert client.put(url, json={"display_name": "x" * 81}).status_code == 400
        assert client.put(url, json={"display_name": "  Backup  "}).status_code == 200
        assert caption() == "Backup"
        assert client.put(url, json={
            "source_display_name": "  Router  ", "target_display_name": "Switch",
        }).status_code == 200
        assert client.put(url, json={"target_display_name": 34}).status_code == 400
        assert client.put(url, json={"target_display_name": ""}).status_code == 200
        edges = client.get(f"/api/map/{map_id}/elements").get_json()["edges"]
        data = next(edge["data"] for edge in edges if str(edge["data"]["id"]) == str(link_id))
        assert (data["display_name"], data["source_display_name"], data["target_display_name"]) == ("Backup", "Router", None)
        assert client.put(url, json={"display_name": " "}).status_code == 200
        assert caption() is None
        with app.app_context():
            link = db.session.get(Link, link_id)
            assert (link.source_interface, link.target_interface) == ("GigabitEthernet0/1", "Gi0/2")
            assert (link.source_display_name, link.target_display_name) == ("Router", None)

    def test_delete_link_success(self, app, client):
        """Успешное удаление связи."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        r1 = create_device_via_api(client, map_id, type_id, "D1")
        r2 = create_device_via_api(client, map_id, type_id, "D2")

        create_resp = client.post(
            "/api/link",
            json={
                "map_id": map_id,
                "source_id": r1.get_json()["id"],
                "target_id": r2.get_json()["id"],
            },
        )
        link_id = create_resp.get_json()["id"]

        delete_resp = client.delete(f"/api/link/{link_id}")

        assert delete_resp.status_code == 200
        with app.app_context():
            link = db.session.get(Link, link_id)
            assert link is None

    def test_create_link_on_foreign_map_forbidden(self, app, client):
        """Запрет создания связи на чужой карте."""
        # Admin создаёт устройства на Foreign Map (он владелец)
        login(client, "admin", "Admin123!")
        map_id = get_map_id(app, "Foreign Map")
        type_id = get_device_type_id(app)
        r1 = create_device_via_api(client, map_id, type_id, "D1")
        r2 = create_device_via_api(client, map_id, type_id, "D2")
        source_id = r1.get_json()["id"]
        target_id = r2.get_json()["id"]
        client.post("/auth/logout")

        # testuser пытается создать связь на чужой карте
        login(client, "testuser", "User123!")
        resp = client.post(
            "/api/link",
            json={"map_id": map_id, "source_id": source_id, "target_id": target_id},
        )

        assert resp.status_code == 403


# ============================================================================
# Тесты групп (Groups API)
# ============================================================================


class TestGroupAPI:
    """Тесты CRUD для групп."""

    def test_create_group_success(self, app, client):
        """Успешное создание группы."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        resp = client.post(
            "/api/group",
            json={"map_id": map_id, "name": "Server Room", "color": "#E74C3C"},
        )

        assert resp.status_code == 201
        with app.app_context():
            group = db.session.get(Group, resp.get_json()["id"])
            assert group.name == "Server Room"
            assert group.color == "#E74C3C"

    def test_update_group_success(self, app, client):
        """Успешное обновление группы."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        create_resp = client.post(
            "/api/group", json={"map_id": map_id, "name": "Old Group"}
        )
        group_id = create_resp.get_json()["id"]

        update_resp = client.put(
            f"/api/group/{group_id}",
            json={"name": "New Group", "color": "#3498DB", "font_size": 14},
        )

        assert update_resp.status_code == 200
        with app.app_context():
            group = db.session.get(Group, group_id)
            assert group.name == "New Group"
            assert group.color == "#3498DB"
            assert group.font_size == 14

    def test_update_group_rejects_post_method(self, app, client):
        """POST на /api/group/<id> должен возвращать 405.

        Защита от регрессии: фронтенд отправляет PUT на /api/group/<id>,
        поэтому POST на этот URL должен быть запрещён.
        Если фронтенд ошибочно шлёт POST — сервер ответит 405,
        а не молча создаст новую группу.
        """
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        # Создаём группу
        create_resp = client.post("/api/group", json={"map_id": map_id, "name": "Test"})
        group_id = create_resp.get_json()["id"]

        # POST на /api/group/<id> должен быть запрещён (405)
        resp = client.post(
            f"/api/group/{group_id}",
            json={"name": "Should Not Work"},
        )
        assert resp.status_code == 405

    def test_delete_group_success(self, app, client):
        """Успешное удаление группы."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        create_resp = client.post(
            "/api/group", json={"map_id": map_id, "name": "ToDelete"}
        )
        group_id = create_resp.get_json()["id"]

        delete_resp = client.delete(f"/api/group/{group_id}")

        assert delete_resp.status_code == 200
        with app.app_context():
            group = db.session.get(Group, group_id)
            assert group is None

    def test_get_groups_success(self, app, client):
        """Получение списка групп карты."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        client.post("/api/group", json={"map_id": map_id, "name": "Group 1"})
        client.post("/api/group", json={"map_id": map_id, "name": "Group 2"})

        resp = client.get(f"/api/map/{map_id}/groups")

        assert resp.status_code == 200
        groups = resp.get_json()
        assert len(groups) == 2
        group_names = [g["name"] for g in groups]
        assert "Group 1" in group_names
        assert "Group 2" in group_names

        def counts():
            rows = client.get(f"/api/map/{map_id}/groups").get_json()
            return {g["id"]: g["device_count"] for g in rows}

        first, second = [g["id"] for g in groups]
        created = client.post("/api/device", json={
            "map_id": map_id, "type_id": get_device_type_id(app), "name": "Grouped",
            "ips": ["192.0.2.10"], "group_id": first, "x": 100, "y": 100,
        })
        assert created.status_code == 201
        url = f"/api/device/{created.get_json()['id']}"
        assert counts() == {first: 1, second: 0}
        assert client.put(url, json={"group_id": second}).status_code == 200
        assert counts() == {first: 0, second: 1}
        assert client.delete(url).status_code == 200
        assert counts() == {first: 0, second: 0}


# ============================================================================
# Тесты фигур (Shapes API)
# ============================================================================


class TestShapeAPI:
    """Тесты CRUD для фигур."""

    def test_create_shape_success(self, app, client):
        """Успешное создание фигуры."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        resp = client.post(
            "/api/shape",
            json={
                "map_id": map_id,
                "shape_type": "rectangle",
                "x": 100,
                "y": 100,
                "width": 200,
                "height": 150,
                "color": "#9B59B6",
                "opacity": 0.5,
                "description": "Network Zone",
            },
        )

        assert resp.status_code == 201
        with app.app_context():
            shape = db.session.get(MapShape, resp.get_json()["id"])
            assert shape.shape_type == "rectangle"
            assert shape.width == 200
            assert shape.height == 150
            assert shape.description == "Network Zone"

    def test_update_shape_success(self, app, client):
        """Успешное обновление фигуры."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        create_resp = client.post(
            "/api/shape",
            json={
                "map_id": map_id,
                "shape_type": "circle",
                "x": 0,
                "y": 0,
                "width": 100,
                "height": 100,
            },
        )
        shape_id = create_resp.get_json()["id"]

        update_resp = client.put(
            f"/api/shape/{shape_id}",
            json={"x": 50, "y": 50, "color": "#2ECC71", "opacity": 0.8},
        )

        assert update_resp.status_code == 200
        with app.app_context():
            shape = db.session.get(MapShape, shape_id)
            assert shape.x == 50
            assert shape.y == 50
            assert shape.color == "#2ECC71"
            assert shape.opacity == 0.8

    def test_delete_shape_success(self, app, client):
        """Успешное удаление фигуры."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        create_resp = client.post(
            "/api/shape",
            json={
                "map_id": map_id,
                "shape_type": "square",
                "x": 0,
                "y": 0,
                "width": 100,
                "height": 100,
            },
        )
        shape_id = create_resp.get_json()["id"]

        delete_resp = client.delete(f"/api/shape/{shape_id}")

        assert delete_resp.status_code == 200
        with app.app_context():
            shape = db.session.get(MapShape, shape_id)
            assert shape is None


# ============================================================================
# Тесты карт (Maps API)
# ============================================================================


class TestMapAPI:
    """Тесты операций с картами."""

    def test_get_maps_success(self, app, client):
        """Получение списка доступных карт."""
        login(client, "testuser", "User123!")

        resp = client.get("/api/maps")

        assert resp.status_code == 200
        maps = resp.get_json()
        assert len(maps) >= 3  # Own Map, Locked Map, Shared Viewer, Shared Editor
        map_names = [m["name"] for m in maps]
        assert "Own Map" in map_names
        assert "Locked Map" in map_names

    def test_update_map_name_success(self, app, client):
        """Успешное обновление названия карты."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        resp = client.put(f"/api/map/{map_id}", data={"name": "Renamed Map"})

        assert resp.status_code == 200
        with app.app_context():
            m = db.session.get(Map, map_id)
            assert m.name == "Renamed Map"

    def test_toggle_map_lock_success(self, app, client):
        """Блокировка/разблокировка карты администратором."""
        login(client, "admin", "Admin123!")
        map_id = get_map_id(app, "Own Map")

        # Заблокировать
        lock_resp = client.put(f"/api/map/{map_id}/lock", json={"locked": True})
        assert lock_resp.status_code == 200
        assert lock_resp.get_json()["is_locked"] is True

        # Разблокировать (admin может редактировать заблокированные карты)
        unlock_resp = client.put(f"/api/map/{map_id}/lock", json={"locked": False})
        assert unlock_resp.status_code == 200
        assert unlock_resp.get_json()["is_locked"] is False

    def test_get_map_lock_status(self, app, client):
        """Получение статуса блокировки карты."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Locked Map")

        resp = client.get(f"/api/map/{map_id}/lock")

        assert resp.status_code == 200
        assert resp.get_json()["is_locked"] is True

    def test_update_viewport_success(self, app, client):
        """Обновление viewport пользователя."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        resp = client.put(
            f"/api/map/{map_id}/viewport",
            json={"pan_x": 100, "pan_y": 200, "zoom": 1.5},
        )

        assert resp.status_code == 200
        assert resp.get_json()["status"] == "ok"

    def test_get_types_success(self, app, client):
        """Получение типов устройств."""
        login(client, "testuser", "User123!")

        resp = client.get("/api/types")

        assert resp.status_code == 200
        types = resp.get_json()
        assert len(types) >= 1  # Router создан в conftest

    def test_get_elements_success(self, app, client):
        """Получение всех элементов карты."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        # Создаём устройство
        create_device_via_api(client, map_id, type_id, "Test Device")

        resp = client.get(f"/api/map/{map_id}/elements")

        assert resp.status_code == 200
        elements = resp.get_json()
        # API возвращает элементы в формате Cytoscape: nodes, edges, groups, shapes
        assert "nodes" in elements
        assert "edges" in elements
        assert "groups" in elements
        assert "shapes" in elements
        # Проверяем, что устройство (node) присутствует
        assert len(elements["nodes"]) >= 2  # Own Device (из conftest) + Test Device


# ============================================================================
# Тесты с CSRF-токенами (для продакшена)
# ============================================================================


class TestCSRFProtection:
    """
    Тесты CSRF-защиты.

    В тестовом конфиге CSRF отключён для API (csrf.exempt(api_bp)),
    но эти тесты документируют, как должно работать в продакшене
    с включённым CSRF.
    """

    def test_csrf_token_required_for_post(self, app):
        """
        Документирует: в продакшене POST/PUT/DELETE требуют X-CSRFToken.

        Для включения:
        1. Убрать csrf.exempt(api_bp) в conftest.py / app.py
        2. Фронтенд должен слать заголовок X-CSRFToken
        """
        # Этот тест помечает поведение для продакшена
        # В текущем тестовом конфиге CSRF отключён для API
        pytest.skip("CSRF отключён для API в тестовом конфиге")

    def test_api_endpoints_exempt_from_csrf(self, app, client):
        """
        API-эндпоинты освобождены от CSRF в тестовом конфиге.
        POST-запрос без X-CSRFToken заголовка проходит.
        """
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        # POST без CSRF-токена — должно работать (csrf.exempt(api_bp))
        resp = create_device_via_api(client, map_id, type_id, "CSRF Test Device")
        assert resp.status_code == 201


# ============================================================================
# Тесты валидации данных
# ============================================================================


class TestDataValidation:
    """Тесты валидации входных данных API."""

    def test_create_device_without_name_fails(self, app, client):
        """Создание устройства без имени отклоняется."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        resp = client.post(
            "/api/device", json={"map_id": map_id, "type_id": type_id}  # нет name
        )

        assert resp.status_code == 400

    def test_create_device_with_invalid_ip_fails(self, app, client):
        """Создание устройства с невалидным IP отклоняется."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")
        type_id = get_device_type_id(app)

        resp = client.post(
            "/api/device",
            json={
                "map_id": map_id,
                "type_id": type_id,
                "name": "Bad IP Device",
                "ips": ["999.999.999.999"],  # невалидный IP
            },
        )

        assert resp.status_code == 400

    def test_create_link_without_required_fields_fails(self, app, client):
        """Создание связи без обязательных полей отклоняется."""
        login(client, "testuser", "User123!")

        resp = client.post("/api/link", json={"map_id": 1})  # нет source_id, target_id

        assert resp.status_code == 400

    def test_create_shape_without_required_fields_fails(self, app, client):
        """Создание фигуры без обязательных полей отклоняется."""
        login(client, "testuser", "User123!")
        map_id = get_map_id(app, "Own Map")

        resp = client.post(
            "/api/shape", json={"map_id": map_id}  # нет shape_type, x, y, width, height
        )

        assert resp.status_code == 500  # KeyError в коде

    def test_update_nonexistent_device_fails(self, app, client):
        """Обновление несуществующего устройства отклоняется (403 — проверка прав до проверки существования)."""
        login(client, "testuser", "User123!")

        resp = client.put("/api/device/99999", json={"name": "New Name"})

        # require_device_edit проверяет права до проверки существования — 403
        assert resp.status_code == 403

    def test_update_nonexistent_link_fails(self, app, client):
        """Обновление несуществующей связи отклоняется."""
        login(client, "testuser", "User123!")

        resp = client.put("/api/link/99999", json={"line_color": "#FF0000"})

        assert resp.status_code == 404

    def test_get_nonexistent_map_elements_fails(self, app, client):
        """Получение элементов несуществующей карты отклоняется (403 — can_view_map для несуществующей карты)."""
        login(client, "testuser", "User123!")

        resp = client.get("/api/map/99999/elements")

        # require_map_access проверяет can_view_map — для несуществующей карты 403
        assert resp.status_code == 403


def test_incremental_placement_state_survives_reload_and_undo(app, client):
    login(client, "testuser", "User123!")
    map_id = get_map_id(app, "Own Map")
    payload = {"map_id": map_id, "type_id": get_device_type_id(app), "x": 0, "y": 0}
    placed = client.post("/api/device", json={**payload, "name": "Explicit origin"})
    assert placed.status_code == 201
    assert placed.get_json()["unplaced"] is False
    pending = client.post("/api/device", json={**payload, "name": "Pending", "unplaced": True})
    assert pending.status_code == 201
    device_id = pending.get_json()["id"]

    def placement_state():
        response = client.get(f"/api/map/{map_id}/elements")
        devices = (node["data"] for node in response.get_json()["nodes"])
        return next(node["unplaced"] for node in devices if str(node["id"]) == str(device_id))

    assert placement_state() is True
    assert client.put(f"/api/device/{device_id}/position", json={"x": 120, "y": 140}).status_code == 200
    assert placement_state() is False
    position = {"id": device_id, "x": 0, "y": 0}
    restore = {"operation": "layout", "positions": [{**position, "unplaced": True}]}
    assert client.put("/api/devices/positions", json=restore).status_code == 200
    assert placement_state() is True
    assert client.put("/api/devices/positions", json={"positions": [position]}).status_code == 200
    assert placement_state() is False


def test_layout_rejects_locked_map_even_for_admin(app, client):
    login(client, "admin", "Admin123!")
    with app.app_context():
        map_obj = Map.query.filter_by(name="Locked Map").one()
        device = Device(map_id=map_obj.id, name="locked layout", pos_x=10, pos_y=20)
        db.session.add(device)
        db.session.commit()
        device_id, map_id = device.id, map_obj.id
    payload = {"operation": "layout", "positions": [{"id": device_id, "x": 30, "y": 40}]}
    assert client.put("/api/devices/positions", json=payload).status_code == 403
    with app.app_context():
        assert (db.session.get(Device, device_id).pos_x, db.session.get(Device, device_id).pos_y) == (10, 20)
        db.session.get(Map, map_id).is_locked = False
        db.session.commit()
    assert client.put("/api/devices/positions", json=payload).status_code == 200


def test_layout_moves_devices_and_automatic_routes_atomically(app, client):
    login(client, "testuser", "User123!")
    with app.app_context():
        map_id = Map.query.filter_by(name="Own Map").one().id
        source = Device(map_id=map_id, name="Route source", pos_x=30, pos_y=40)
        target = Device(map_id=map_id, name="Route target", pos_x=190, pos_y=240)
        db.session.add_all([source, target])
        db.session.flush()
        link = Link(map_id=map_id, source_device_id=source.id, target_device_id=target.id)
        db.session.add(link)
        db.session.commit()
        device_id, link_id = source.id, link.id

    positions = [{"id": device_id, "x": 60, "y": 120}]
    route = {"mode": "segments", "origin": "layout", "points": [{"weight": 0.5, "distance": 50}]}
    endpoint = "/api/devices/positions"
    only_routes = {"operation": "layout", "positions": [], "routes": [{"id": link_id, "before": None, "after": route}]}
    assert client.put(endpoint, json=only_routes).status_code == 200
    assert client.put(endpoint, json=only_routes).status_code == 409
    with app.app_context():
        assert db.session.get(Link, link_id).manual_route == route
        assert db.session.get(Device, device_id).pos_x == 30
    assert client.put(endpoint, json={
        "operation": "layout", "positions": [], "routes": [{"id": link_id, "before": route, "after": None}],
    }).status_code == 200
    assert client.put(endpoint, json={
        "operation": "layout", "positions": positions, "routes": [{"id": link_id, "before": None, "after": route}],
    }).status_code == 200
    with app.app_context():
        assert db.session.get(Link, link_id).manual_route == route
        assert db.session.get(Device, device_id).pos_x == 60

    original = [{"id": device_id, "x": 30, "y": 40}]
    assert client.put(endpoint, json={
        "operation": "layout", "positions": original, "routes": [{"id": link_id, "before": None, "after": route}],
    }).status_code == 409
    with app.app_context():
        assert db.session.get(Device, device_id).pos_x == 60

    assert client.put(endpoint, json={
        "operation": "layout", "positions": original, "routes": [{"id": link_id, "before": route, "after": None}],
    }).status_code == 200
    with app.app_context():
        assert db.session.get(Link, link_id).manual_route is None
        assert db.session.get(Device, device_id).pos_x == 30
        db.session.get(Link, link_id).manual_route = {"mode": "segments", "points": [{"weight": 0.5, "distance": -50}]}
        db.session.commit()

    assert client.put(endpoint, json={
        "operation": "layout", "positions": positions, "routes": [{"id": link_id, "before": None, "after": route}],
    }).status_code == 409
    with app.app_context():
        assert db.session.get(Device, device_id).pos_x == 30
        assert db.session.get(Link, link_id).manual_route["points"][0]["distance"] == -50
