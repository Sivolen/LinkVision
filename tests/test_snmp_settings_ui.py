"""Dedicated SNMP settings keep existing authorization and configuration contracts."""

from cryptography.fernet import Fernet
from models import Device, DeviceIP, SnmpConfiguration, db
from services import snmp_configuration as settings


def test_separate_admin_page_and_existing_icmp_page(client, login):
    login("admin")
    response = client.get("/admin/monitoring/snmp")
    assert response.status_code == 200
    html = response.get_data(as_text=True)
    assert 'class="snmp-settings snmp-global-settings"' in html
    assert 'data-snmp-scope="global"' in html
    assert 'href="/admin/monitoring/snmp"' in html
    assert '<details class="settings-section snmp-settings"' not in html
    icmp = client.get("/admin/monitoring/settings").get_data(as_text=True)
    assert 'name="ping_count"' in icmp
    assert 'data-snmp-scope="global"' not in icmp
    assert 'href="/admin/monitoring/snmp"' in icmp  # Sidebar navigation remains available.
    assert 'snmp-settings-shortcut' not in icmp


def test_english_page(client, login):
    login("admin")
    response = client.get("/admin/monitoring/snmp?lang=en")
    assert response.status_code == 200
    assert "Device access, interface polling" in response.get_data(as_text=True)


def test_regular_user_cannot_open_global_page(client, login):
    login("testuser")
    assert client.get("/admin/monitoring/snmp").status_code == 403
    assert client.get("/api/snmp/settings").status_code == 403


def test_device_defaults_are_real_inherited_values_without_secrets(
    app, client, login, map_ids
):
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        did = device.id
        settings.save_profile(
            {
                "options": {
                    "port": 1161,
                    "poll_interval": 120,
                    "username": "net-reader",
                },
                "secrets": {
                    "community": "not-for-ui",
                    "auth_password": "not-for-ui-auth",
                },
            }
        )
        settings.save_profile({"mode": "individual", "options": {"port": 2161}}, did)
    login("testuser")
    response = client.get(f"/api/devices/{did}/snmp")
    assert response.status_code == 200
    data = response.json
    assert data["inherited_options"]["port"] == 1161
    assert data["inherited_options"]["poll_interval"] == 120
    assert data["options"]["port"] == 2161
    assert "allowed_networks" not in data["inherited_options"]
    assert "not-for-ui" not in response.get_data(as_text=True)
    html = client.get(f'/map/{map_ids["Own Map"]}').get_data(as_text=True)
    assert 'class="snmp-settings snmp-device-settings"' in html
    assert '<details class="snmp-settings snmp-device-settings"' in html
    assert html.index('id="inspectorSettingsForm"') < html.index('class="snmp-settings snmp-device-settings"'), "Device identity precedes optional SNMP settings"
    assert "data-snmp-interface-search" in html
    assert "data-snmp-lag-panel" not in html
    assert "data-snmp-save" not in html, "Monitoring is saved automatically without a second Save button"
    assert 'id="linkUtilizationStatus" class="visually-hidden"' in html
    inventory = html.index('<details class="snmp-inventory">')
    assert html.rfind('</form>', 0, inventory) > html.rfind('<form', 0, inventory), "Port monitoring is separate from the access form"


def test_save_secret_then_update_without_deleting_it(app, client, login, map_ids):
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    with app.app_context():
        did = Device.query.filter_by(map_id=map_ids["Own Map"]).first().id
        db.session.add_all(
            [
                DeviceIP(device_id=did, ip_address="192.0.2.1"),
                DeviceIP(device_id=did, ip_address="2001:db8::1"),
            ]
        )
        db.session.commit()
    login("testuser")
    url = f"/api/devices/{did}/snmp"
    first = client.put(
        url,
        json={
            "mode": "individual",
            "options": {"management_ip": "192.0.2.1"},
            "secrets": {"community": "fixture-community"},
        },
    )
    assert first.status_code == 200
    assert first.json["configured_secrets"] == ["community"]
    assert first.json["device_addresses"] == ["192.0.2.1", "2001:db8::1"]
    second = client.put(
        url,
        json={
            "mode": "individual",
            "options": {"port": 1161, "management_ip": "2001:db8::1"},
            "secrets": {},
        },
    )
    assert second.status_code == 200
    assert second.json["configured_secrets"] == ["community"]
    assert "fixture-community" not in second.get_data(as_text=True)
    with app.app_context():
        row = settings.profile(did)
        assert settings.decrypt(row)["community"] == "fixture-community"
        assert row.options["management_ip"] == "2001:db8::1"
        encrypted = row.encrypted_secrets
        assert "fixture-community" not in encrypted
    deleted = client.put(url, json={"secrets": {"community": None}})
    assert deleted.status_code == 200
    assert deleted.json["configured_secrets"] == []


def test_missing_key_returns_specific_error_and_no_secret_is_written(
    app, client, login, map_ids
):
    app.config["SNMP_ENCRYPTION_KEY"] = None
    with app.app_context():
        did = Device.query.filter_by(map_id=map_ids["Own Map"]).first().id
    login("testuser")
    response = client.put(
        f"/api/devices/{did}/snmp",
        json={"mode": "individual", "secrets": {"community": "must-not-leak"}},
    )
    assert response.status_code == 400
    assert response.json["error_code"] == "snmp_key_missing"
    assert "must-not-leak" not in response.get_data(as_text=True)
    with app.app_context():
        assert settings.profile(did) is None


def test_locked_map_keeps_inventory_readable_without_exposing_configuration(app, client, login, map_ids):
    from models import Map, SnmpInterface

    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        did = device.id
        port = SnmpInterface(device_id=did, if_index=1, name="100GE1/0/1", active=True, details={})
        db.session.add(port)
        db.session.get(Map, device.map_id).is_locked = True
        db.session.commit()
        iid = port.id
    login("testuser")
    assert client.get(f"/api/devices/{did}/snmp").status_code == 403
    response = client.get(f"/api/devices/{did}/snmp/interfaces")
    assert response.status_code == 200
    assert response.json["can_edit"] is False
    assert any(port["id"] == iid for port in response.json["interfaces"])
    assert client.post(f"/api/devices/{did}/snmp/interfaces").status_code == 403
    assert client.put(f"/api/interfaces/{iid}/snmp/monitor", json={"enabled": True}).status_code == 403
    with app.app_context():
        db.session.get(Map, map_ids["Own Map"]).is_locked = False
        db.session.commit()
    assert client.get(f"/api/devices/{did}/snmp/interfaces").json["can_edit"] is True


def test_viewer_can_read_ports_but_not_poll_or_edit_them(app, client, login, map_ids):
    from models import SnmpInterface

    with app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Shared Viewer Map"]).first()
        if device is None:
            device = Device(map_id=map_ids["Shared Viewer Map"], name="Read-only SNMP fixture")
            db.session.add(device)
            db.session.flush()
        did = device.id
        db.session.add(SnmpInterface(device_id=did, if_index=1, name="Eth1", active=True, details={}))
        db.session.commit()
        foreign = Device.query.filter_by(map_id=map_ids["Foreign Map"]).first().id
    login("testuser")
    response = client.get(f"/api/devices/{did}/snmp/interfaces")
    assert response.status_code == 200
    assert response.json["can_edit"] is False
    assert len(response.json["interfaces"]) == 1
    assert client.post(f"/api/devices/{did}/snmp/interfaces").status_code == 403
    assert client.get(f"/api/devices/{foreign}/snmp/interfaces").status_code == 403
