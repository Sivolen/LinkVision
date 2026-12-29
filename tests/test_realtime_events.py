"""
Интеграционные регресс-тесты на реалтайм-события устройств.

Гарантируют, что при add/update/move устройства сервер шлёт событие с полями,
которых клиенту хватает для инкрементального обновления БЕЗ F5:
- позиция (pos_x/pos_y) — иначе устройство «уезжает» в (100,100) и «не появляется»;
- ips + iconUrl/размеры — иначе смена IP/типа не видна другим клиентам.
"""


class TestDeviceCreatedEvent:
    def test_created_event_has_map_id_and_position(
        self, client, login, map_ids, router_type_id, emit_recorder
    ):
        login("testuser")
        emit_recorder.clear()
        r = client.post(
            "/api/device",
            json={
                "map_id": map_ids["Own Map"],
                "type_id": router_type_id,
                "name": "RT-1",
                "x": 150,
                "y": 250,
            },
        )
        assert r.status_code == 201

        created = [c for c in emit_recorder if c["event"] == "device_created"]
        assert created, "device_created не отправлен"
        payload = created[0]["payload"]
        assert payload["map_id"] == map_ids["Own Map"]
        dev = payload["device"]
        # Позиция должна прийти как pos_x/pos_y (клиент их читает)
        assert dev["pos_x"] == 150
        assert dev["pos_y"] == 250
        # Поля для инкрементального рендера
        for key in ("id", "name", "ips", "iconUrl", "status", "monitoring_enabled"):
            assert key in dev, f"нет поля {key} в device_created"


class TestDeviceUpdatedEvent:
    def _create(self, client, map_id, type_id):
        r = client.post(
            "/api/device",
            json={
                "map_id": map_id,
                "type_id": type_id,
                "name": "Base",
                "x": 10,
                "y": 20,
            },
        )
        assert r.status_code == 201
        return r.get_json()["id"]

    def test_bulk_edit_moves_devices_together_and_sends_one_map_update(
        self, client, login, map_ids, router_type_id, emit_recorder
    ):
        login("testuser")
        map_id = map_ids["Own Map"]
        first = self._create(client, map_id, router_type_id)
        second = self._create(client, map_id, router_type_id)
        assert client.put(f"/api/device/{second}", json={"pos_x": 30, "pos_y": 60}).status_code == 200
        emit_recorder.clear()
        response = client.put(f"/api/map/{map_id}/devices/bulk", json={
            "device_ids": [first, second],
            "fields": {"monitoring_enabled": False, "group_id": None},
            "center": [100, 200],
            "operation_id": "bulk-test",
        })
        assert response.status_code == 200
        assert response.get_json()["updated"] == 2
        for device_id, position in [(first, (90, 180)), (second, (110, 220))]:
            device = client.get(f"/api/device/{device_id}").get_json()
            assert (device["pos_x"], device["pos_y"]) == position
            assert device["monitoring_enabled"] is False
        events = [event for event in emit_recorder if event["event"] in ("map_updated", "device_updated")]
        assert [event["event"] for event in events] == ["map_updated"]
        assert events[0]["payload"] == {
            "map_id": map_id, "bulk_device_edit": True, "operation_id": "bulk-test",
        }

    def test_bulk_edit_rejects_foreign_device_without_changing_any_target(
        self, app, client, login, map_ids, router_type_id, emit_recorder
    ):
        from models import Device, db

        login("testuser")
        map_id = map_ids["Own Map"]
        first = self._create(client, map_id, router_type_id)
        with app.app_context():
            other = Device(map_id=next(value for value in map_ids.values() if value != map_id),
                           type_id=router_type_id, name="Foreign")
            db.session.add(other)
            db.session.commit()
            other_id = other.id
        emit_recorder.clear()
        response = client.put(f"/api/map/{map_id}/devices/bulk", json={
            "device_ids": [first, other_id], "fields": {"monitoring_enabled": False},
        })
        assert response.status_code == 404
        assert client.get(f"/api/device/{first}").get_json()["monitoring_enabled"] is True
        assert not [event for event in emit_recorder if event["event"] == "map_updated"]

    def test_bulk_quality_profile_assignment_reset_and_invalid_profile(
        self, app, client, login, map_ids, router_type_id
    ):
        from models import Device, QualityProfile, db

        login("testuser")
        map_id = map_ids["Own Map"]
        selected = [self._create(client, map_id, router_type_id) for _ in range(2)]
        untouched = self._create(client, map_id, router_type_id)
        with app.app_context():
            profile = QualityProfile(name="Bulk quality profile")
            db.session.add(profile)
            db.session.commit()
            profile_id = profile.id

        url = f"/api/map/{map_id}/devices/bulk"
        assert client.put(url, json={
            "device_ids": selected, "fields": {"quality_profile_id": profile_id},
        }).status_code == 200
        assert client.put(url, json={
            "device_ids": selected,
            "fields": {"quality_profile_id": profile_id + 10000, "monitoring_enabled": False},
        }).status_code == 400
        with app.app_context():
            for device_id in selected:
                device = db.session.get(Device, device_id)
                assert device.quality_profile_id == profile_id
                assert device.monitoring_enabled is True
            assert db.session.get(Device, untouched).quality_profile_id is None

        assert client.put(url, json={
            "device_ids": selected, "fields": {"quality_profile_id": None},
        }).status_code == 200
        with app.app_context():
            assert all(db.session.get(Device, device_id).quality_profile_id is None for device_id in selected)

    def test_acknowledgment_preserves_monitoring_and_notifies_map(
        self, app, client, login, map_ids, router_type_id, emit_recorder, monkeypatch
    ):
        from concurrent.futures import Future
        from threading import Event

        from models import Device, db
        from services import monitor

        login("testuser")
        map_id = map_ids["Own Map"]
        device_id = self._create(client, map_id, router_type_id)
        url = f"/api/device/{device_id}/acknowledgment"
        assert client.put(url, json={"acknowledged": "true"}).status_code == 400
        assert client.put(url, json={"acknowledged": True}).status_code == 409
        with app.app_context():
            device = db.session.get(Device, device_id)
            device.status = "down"
            db.session.commit()

        for acknowledged in (True, False, True):
            assert client.put(url, json={"acknowledged": acknowledged}).status_code == 200
            payload = client.get(f"/api/device/{device_id}").get_json()
            assert payload["acknowledged"] is acknowledged
            assert payload["status"] == "down"
            assert payload["monitoring_enabled"] is True
            assert emit_recorder[-1]["event"] == "device_acknowledged"
            assert emit_recorder[-1]["room"] == f"map_{map_id}"
            assert emit_recorder[-1]["payload"] == {
                "map_id": map_id, "id": device_id, "acknowledged": acknowledged
            }

        assert client.put(
            f"/api/device/{device_id}", json={"monitoring_enabled": True}
        ).status_code == 200
        assert client.get(f"/api/device/{device_id}").get_json()["acknowledged"] is True

        # Exercise two real monitor cycles with deterministic probe results.
        stop = Event()
        probe_status = "up"

        class ProbeExecutor:
            def submit(self, check, dev_id, ips, count):
                result = Future()
                result.set_result((dev_id, probe_status, None))
                return result

        monkeypatch.setattr(monitor, "app_instance", app)
        monkeypatch.setattr(monitor, "_executor", ProbeExecutor())
        monkeypatch.setattr(monitor, "_executor_worker_count", 1)
        monkeypatch.setattr(monitor, "_compute_max_workers", lambda: 1)
        monkeypatch.setattr(monitor, "_find_fping", lambda: None)
        monkeypatch.setattr(monitor, "_monitor_stop_event", stop)
        monkeypatch.setattr(monitor, "_monitor_stop_flag", False)
        monkeypatch.setattr(monitor, "_record_monitor_health", lambda *_: stop.set())

        monitor.monitor_loop()
        payload = client.get(f"/api/device/{device_id}").get_json()
        assert (payload["status"], payload["acknowledged"]) == ("up", False)
        recovery = next(item for item in emit_recorder[-1]["payload"] if item["id"] == device_id)
        assert (recovery["status"], recovery["acknowledged"]) == ("up", False)

        probe_status = "down"
        stop.clear()
        monitor.monitor_loop()
        payload = client.get(f"/api/device/{device_id}").get_json()
        assert (payload["status"], payload["acknowledged"]) == ("down", False)
        assert client.put(url, json={"acknowledged": True}).status_code == 200

        assert client.put(
            f"/api/device/{device_id}", json={"monitoring_enabled": False}
        ).status_code == 200
        assert client.get(f"/api/device/{device_id}").get_json()["acknowledged"] is False

    def test_updated_event_carries_icon_and_ips(
        self, client, login, map_ids, router_type_id, emit_recorder
    ):
        login("testuser")
        dev_id = self._create(client, map_ids["Own Map"], router_type_id)

        emit_recorder.clear()
        r = client.put(
            f"/api/device/{dev_id}",
            json={"name": "Renamed", "ips": ["8.8.8.8"], "type_id": router_type_id},
        )
        assert r.status_code == 200

        updated = [c for c in emit_recorder if c["event"] == "device_updated"]
        assert updated, "device_updated не отправлен"
        dev = updated[0]["payload"]["device"]
        assert updated[0]["payload"]["map_id"] == map_ids["Own Map"]
        # Регресс: смена IP/типа должна отражаться в реалтайме → эти поля в payload
        assert dev["ips"] == ["8.8.8.8"]
        for key in ("iconUrl", "width", "height"):
            assert (
                key in dev
            ), f"нет поля {key} в device_updated (смена типа не отразится)"


class TestDevicePositionEvent:
    def test_position_event_carries_coords(
        self, client, login, map_ids, router_type_id, emit_recorder
    ):
        login("testuser")
        r = client.post(
            "/api/device",
            json={
                "map_id": map_ids["Own Map"],
                "type_id": router_type_id,
                "name": "Pos",
                "x": 1,
                "y": 2,
            },
        )
        assert r.status_code == 201
        dev_id = r.get_json()["id"]

        emit_recorder.clear()
        for invalid in (None, True, "NaN", "Infinity", [], {}):
            for url, body in (
                (f"/api/device/{dev_id}/position", {"x": invalid, "y": 1}),
                ("/api/devices/positions", [{"id": dev_id, "x": 1, "y": invalid}]),
            ):
                assert client.put(url, json=body).status_code == 400
        assert not emit_recorder
        pr = client.put(f"/api/device/{dev_id}/position", json={"x": 333, "y": 444})
        assert pr.status_code == 200

        pos = [c for c in emit_recorder if c["event"] == "device_position_updated"]
        assert pos, "device_position_updated не отправлен"
        payload = pos[0]["payload"]
        assert payload["map_id"] == map_ids["Own Map"]
        assert payload["x"] == 333
        assert payload["y"] == 444
