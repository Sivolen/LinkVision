import pytest
from cryptography.fernet import Fernet
from models import Device, DeviceIP, SnmpConfiguration, db
from services.snmp_configuration import save_profile, resolve, public_profile
from services.snmp_client import authentication


@pytest.fixture
def snmp_app(app):
    app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
    return app


def test_encryption_resolution_and_deletion(snmp_app, map_ids):
    with snmp_app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        db.session.add(DeviceIP(device_id=device.id, ip_address="192.0.2.1"))
        db.session.commit()
        row = save_profile(
            {
                "options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]},
                "secrets": {"community": "global-secret"},
            }
        )
        assert "global-secret" not in row.encrypted_secrets
        assert "global-secret" not in str(public_profile(row))
        assert resolve(device)["community"] == "global-secret"
        save_profile(
            {"mode": "individual", "secrets": {"community": "private-secret"}},
            device.id,
        )
        assert resolve(device)["community"] == "private-secret"
        save_profile({"mode": "disabled"}, device.id)
        with pytest.raises(ValueError, match="disabled"):
            resolve(device)
        save_profile({"mode": "individual", "secrets": {"community": None}}, device.id)
        assert resolve(device)["community"] == "global-secret"
        save_profile({"options": {"allowed_networks": []}})
        with pytest.raises(ValueError, match="not configured"):
            resolve(device)


@pytest.mark.parametrize(
    "data",
    [
        dict(options={"port": True}),
        dict(options={"timeout": float("nan")}),
        dict(options={"version": "1"}),
        dict(options={"allowed_networks": ["bad"]}),
        dict(secrets={"community": ""}),
        dict(options={"critical_percent": 20}),
    ],
)
def test_validation(snmp_app, data):
    with snmp_app.app_context(), pytest.raises((ValueError, TypeError)):
        save_profile(data)


def test_api_permissions_and_redaction(snmp_app, client, login, map_ids):
    login("testuser")
    assert client.get("/api/snmp/settings").status_code == 403
    with snmp_app.app_context():
        own = Device.query.filter_by(map_id=map_ids["Own Map"]).first().id
        foreign = Device.query.filter_by(map_id=map_ids["Foreign Map"]).first().id
    assert (
        client.put(
            f"/api/devices/{foreign}/snmp", json={"mode": "disabled"}
        ).status_code
        == 403
    )
    response = client.put(
        f"/api/devices/{own}/snmp",
        json={"mode": "individual", "secrets": {"community": "sensitive"}},
    )
    assert response.status_code == 200
    assert b"sensitive" not in response.data
    assert response.json["configured_secrets"] == ["community"]


def test_wrong_key_fails_closed(snmp_app):
    with snmp_app.app_context():
        save_profile({"secrets": {"community": "secret"}})
        snmp_app.config["SNMP_ENCRYPTION_KEY"] = Fernet.generate_key()
        with pytest.raises(ValueError, match="decrypt"):
            public_profile(db.session.get(SnmpConfiguration, "global"))


@pytest.mark.parametrize("level", ["noAuthNoPriv", "authNoPriv", "authPriv"])
def test_v3_credentials(level):
    auth = authentication(
        dict(
            version="3",
            username="operator",
            security_level=level,
            auth_protocol="SHA256",
            priv_protocol="AES128",
            auth_password="testpass1",
            priv_password="testpass2",
        )
    )
    assert auth.userName == "operator"


def test_read_only_and_timeout():
    import asyncio
    from services.snmp_client import request

    with pytest.raises(ValueError, match="Unsupported"):
        asyncio.run(request({}, ["1.3.6.1"], "set"))
    config = dict(
        version="2c",
        community="local-test-only",
        target="127.0.0.1",
        port=59671,
        timeout=0.1,
        retries=0,
        context_name="",
    )
    with pytest.raises(ValueError, match="SNMP request failed"):
        asyncio.run(request(config, ["1.3.6.1.2.1.1.5.0"]))


def test_probe_uses_one_effective_profile(
    snmp_app, client, login, map_ids, monkeypatch
):
    from blueprints.api import snmp

    calls = []

    async def probe(config):
        calls.append(config)
        return dict(
            success=True,
            source=config["source"],
            version=config["version"],
            sysName="fixture-agent",
        )

    monkeypatch.setattr(snmp, "test_connection", probe)
    login("testuser")
    with snmp_app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        did = device.id
        db.session.add(DeviceIP(device_id=did, ip_address="192.0.2.1"))
        db.session.commit()
        save_profile(
            {
                "options": {"enabled": True, "allowed_networks": ["192.0.2.0/24"]},
                "secrets": {"community": "global"},
            }
        )
        save_profile({"mode": "individual", "secrets": {"community": "local"}}, did)
    response = client.post(f"/api/devices/{did}/snmp/test")
    assert response.status_code == 200
    assert len(calls) == 1 and calls[0]["community"] == "local"
    assert response.json["source"] == "individual"
    assert "community" not in response.json
    with snmp_app.app_context():
        assert db.session.get(SnmpConfiguration, f"device:{did}").last_success


def test_interface_identity_survives_index_change(snmp_app, map_ids):
    from services.snmp_interfaces import reconcile_inventory

    with snmp_app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        original = reconcile_inventory(
            device.id, [dict(if_index=1, name="eth0", description="port", mac="aabb")]
        )[0].id
        current = reconcile_inventory(
            device.id, [dict(if_index=22, name="eth0", description="port", mac="aabb")]
        )[0]
        assert current.id == original and current.if_index == 22
        with pytest.raises(ValueError, match="Ambiguous"):
            reconcile_inventory(
                device.id,
                [dict(if_index=22, name="eth0"), dict(if_index=23, name="eth0")],
            )
        db.session.rollback()


def test_if_mib_parser():
    from services.snmp_interfaces import parse_inventory, COLUMNS

    result = parse_inventory(
        {
            COLUMNS["if_index"] + ".4": "4",
            COLUMNS["name"] + ".4": "Ethernet4",
            COLUMNS["high_speed"] + ".4": "800000",
        }
    )
    assert result[0]["speed_bps"] == 800000000000
    assert "admin_status" not in result[0]


def test_snmp_aes_backend_roundtrip():
    from pysnmp.proto.secmod.rfc3826.priv.aes import Aes
    from pyasn1.type.univ import OctetString

    cipher = Aes()
    key = OctetString(bytes(range(32)))
    payload = b"LinkVision SNMPv3 encryption check"
    encrypted, salt = cipher.encrypt_data(key, (1, 2, None), payload)
    assert cipher.decrypt_data(key, (1, 2, salt), encrypted) == payload


@pytest.mark.parametrize("version,expected", [
    ("3.10.12", "7.1.31"), ("3.11.0", "7.1.31"),
    ("3.11.4", "7.1.31"), ("3.11.5", "7.1.35"), ("3.12.0", "7.1.35"),
])
def test_snmp_requirement_matches_supported_python(version, expected):
    from pathlib import Path
    from packaging.requirements import Requirement
    from packaging.markers import default_environment

    environment = default_environment()
    environment.update(python_version=".".join(version.split(".")[:2]),
                       python_full_version=version)
    selected = []
    for line in (Path(__file__).resolve().parents[1] / "requirements.txt").read_text(
        encoding="utf-8"
    ).splitlines():
        if line.startswith("pysnmp"):
            requirement = Requirement(line)
            if requirement.marker.evaluate(environment):
                selected.append(str(requirement.specifier))
    assert selected == ["==" + expected]


def test_management_address_can_override_global_credentials(snmp_app, map_ids):
    with snmp_app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        save_profile(dict(options=dict(enabled=True, allowed_networks=["192.0.2.0/24"]),
                          secrets=dict(community="global-fixture")))
        save_profile(dict(mode="inherit", options=dict(management_ip="192.0.2.22")), device.id)
        resolved = resolve(device)
        assert resolved["target"] == "192.0.2.22"
        assert resolved["source"] == "global"
        assert resolved["community"] == "global-fixture"
        save_profile(dict(mode="inherit", options=dict(management_ip="198.51.100.1")), device.id)
        with pytest.raises(ValueError, match="outside"):
            resolve(device)


def test_public_snmp_errors_follow_locale(client, login, monkeypatch):
    login("testuser")
    from services.snmp_messages import MESSAGES
    with client.session_transaction() as session:
        session["locale"] = "ru"
    response = client.get("/api/snmp/settings")
    assert response.status_code == 403
    assert response.json["error"] == MESSAGES["Access denied"]
    with client.session_transaction() as session:
        session["locale"] = "en"
    monkeypatch.setattr("services.snmp_messages.get_locale", lambda: "en")
    assert client.get("/api/snmp/settings").json["error"] == "Access denied"


def test_legacy_device_scope_never_overrides_global_networks(snmp_app, map_ids):
    with snmp_app.app_context():
        device = Device.query.filter_by(map_id=map_ids["Own Map"]).first()
        save_profile(dict(options=dict(enabled=True, allowed_networks=["10.0.0.0/8"]),
                          secrets=dict(community="global-fixture")))
        row = save_profile(dict(mode="individual", options=dict(management_ip="10.255.100.201")), device.id)
        row.options = {**row.options, "allowed_networks": [], "max_workers": 1}
        db.session.commit()
        result = resolve(device)
        assert result["target"] == "10.255.100.201"
        assert result["allowed_networks"] == ["10.0.0.0/8"]
        save_profile(dict(options=dict(allowed_networks=["192.168.0.0/16"])))
        with pytest.raises(ValueError, match="outside"):
            resolve(device)


def test_global_networks_survive_other_settings_updates(snmp_app, client, login):
    login("admin")
    networks = ["10.0.0.0/8", "192.168.0.0/16"]
    saved = client.put("/api/snmp/settings", json={"options": {"allowed_networks": networks}})
    assert saved.status_code == 200
    assert saved.json["options"]["allowed_networks"] == networks
    changed = client.put("/api/snmp/settings", json={"options": {"timeout": 4}})
    assert changed.status_code == 200
    assert client.get("/api/snmp/settings").json["options"]["allowed_networks"] == networks


def test_snmp_failure_logging_keeps_context_without_exception_secrets(monkeypatch):
    from services import snmp_logging
    entries = []
    monkeypatch.setattr(snmp_logging.snmp_logger, "error", lambda fmt, *args: entries.append(fmt % args))
    credential = "private-fixture-value"
    try:
        raise ValueError(credential)
    except ValueError as error:
        snmp_logging.failure("Discovery", error, device_id=42, token="fixture-token")
    assert len(entries) == 1
    assert "device_id=42" in entries[0] and "fixture-token" in entries[0]
    assert "ValueError" in entries[0] and "test_snmp.py" in entries[0]
    assert credential not in entries[0]


@pytest.mark.parametrize("accepted_repetitions,expected_attempts", [(2, [10, 5, 2]), (0, [10, 5, 2, 1, 0])])
def test_walk_reduces_bulk_size_when_agent_drops_large_replies(accepted_repetitions, expected_attempts):
    import asyncio
    from pyasn1.codec.ber import encoder, decoder
    from pysnmp.proto.api import v2c
    from services.snmp_client import request

    received = []
    class Agent(asyncio.DatagramProtocol):
        def connection_made(self, transport):
            self.transport = transport
        def datagram_received(self, packet, address):
            message, _ = decoder.decode(packet, asn1Spec=v2c.Message())
            pdu = v2c.apiMessage.get_pdu(message)
            repetitions = int(v2c.apiBulkPDU.get_max_repetitions(pdu))
            received.append(repetitions)
            if repetitions > accepted_repetitions:
                return
            response = v2c.apiMessage.get_response(message)
            cursor = tuple(v2c.apiPDU.get_varbinds(pdu)[0][0])
            oid = (1, 0, 8802, 1, 1, 2, 1, 4, 1, 1, 9, 0, 1, 1)
            bindings = [(v2c.ObjectIdentifier(oid), v2c.OctetString("fixture-neighbor"))] if cursor < oid else [
                (v2c.ObjectIdentifier(oid), v2c.EndOfMibView(""))
            ]
            v2c.apiPDU.set_varbinds(v2c.apiMessage.get_pdu(response), bindings)
            self.transport.sendto(encoder.encode(response), address)
    async def run():
        transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(Agent, local_addr=("127.0.0.1", 0))
        try:
            config = dict(target="127.0.0.1", port=transport.get_extra_info("sockname")[1], version="2c",
                          community="fixture", timeout=0.1, retries=0, context_name="")
            result = await request(config, ["1.0.8802.1.1.2.1.4.1.1"], operation="walk", raw=True)
            assert list(result.values()) == [b"fixture-neighbor"]
        finally:
            transport.close()
    asyncio.run(run())
    assert received[:len(expected_attempts)] == expected_attempts


def test_walk_exposes_received_values_if_the_agent_stops_responding():
    import asyncio
    from pyasn1.codec.ber import encoder, decoder
    from pysnmp.proto.api import v2c
    from services.snmp_client import request, SnmpWalkError
    oid = (1, 0, 8802, 1, 1, 2, 1, 4, 2, 1, 3, 0, 1, 1, 1, 4, 192, 0, 2, 2)
    class Agent(asyncio.DatagramProtocol):
        def connection_made(self, transport):
            self.transport = transport
        def datagram_received(self, packet, address):
            message, _ = decoder.decode(packet, asn1Spec=v2c.Message())
            cursor = tuple(v2c.apiPDU.get_varbinds(v2c.apiMessage.get_pdu(message))[0][0])
            if cursor >= oid:
                return
            response = v2c.apiMessage.get_response(message)
            v2c.apiPDU.set_varbinds(v2c.apiMessage.get_pdu(response), [(v2c.ObjectIdentifier(oid), v2c.Integer32(2))])
            self.transport.sendto(encoder.encode(response), address)
    async def run():
        transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(Agent, local_addr=("127.0.0.1", 0))
        try:
            config = dict(target="127.0.0.1", port=transport.get_extra_info("sockname")[1], version="2c",
                          community="fixture", timeout=0.1, retries=0, context_name="", _walk_repetitions=2)
            with pytest.raises(SnmpWalkError) as failure:
                await request(config, ["1.0.8802.1.1.2.1.4.2.1.3"], operation="walk", raw=True)
            assert failure.value.partial_values == {".".join(map(str, oid)): "2"}
        finally:
            transport.close()
    asyncio.run(run())
