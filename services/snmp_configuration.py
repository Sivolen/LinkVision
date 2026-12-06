"""Read-only SNMP configuration. Secrets never enter device serializers."""

import ipaddress
import json
import math
from cryptography.fernet import Fernet, InvalidToken
from flask import current_app
from models import SnmpConfiguration, db


class SnmpDisabled(ValueError):
    """The effective profile explicitly disables polling."""


SECRETS = {"community", "auth_password", "priv_password"}
DEFAULTS = dict(
    enabled=False,
    version="2c",
    username="",
    security_level="authPriv",
    auth_protocol="SHA256",
    priv_protocol="AES128",
    context_name="",
    port=161,
    timeout=3,
    retries=2,
    poll_interval=60,
    max_workers=20,
    interface_refresh=86400,
    reconciliation_enabled=False,
    reconciliation_interval=86400,
    retention_days=30,
    warning_percent=60,
    critical_percent=85,
    stale_seconds=180,
    allowed_networks=[],
    management_ip="",
)
RANGES = dict(
    port=(1, 65535),
    timeout=(0.1, 30),
    retries=(0, 3),
    poll_interval=(10, 86400),
    max_workers=(1, 100),
    interface_refresh=(300, 604800),
    reconciliation_interval=(300, 604800),
    retention_days=(1, 3650),
    warning_percent=(1, 99),
    critical_percent=(2, 100),
    stale_seconds=(30, 604800),
)


def cipher():
    key = current_app.config.get("SNMP_ENCRYPTION_KEY")
    if not key:
        raise ValueError("SNMP_ENCRYPTION_KEY is required to store or use credentials")
    try:
        return Fernet(key.encode() if isinstance(key, str) else key)
    except (ValueError, TypeError):
        raise ValueError("Invalid SNMP encryption key") from None


def decrypt(row):
    if not row or not row.encrypted_secrets:
        return {}
    try:
        return json.loads(cipher().decrypt(row.encrypted_secrets.encode()))
    except InvalidToken:
        raise ValueError(
            "Cannot decrypt SNMP credentials with the configured key"
        ) from None


def profile(device_id=None):
    return db.session.get(
        SnmpConfiguration, f"device:{device_id}" if device_id else "global"
    )


def public_profile(row):
    return dict(
        mode=row.mode if row else "inherit",
        options=row.options if row else {},
        configured_secrets=sorted(decrypt(row)),
        last_success=row.last_success.isoformat() if row and row.last_success else None,
    )


def save_profile(data, device_id=None):
    if not isinstance(data, dict) or set(data) - {"mode", "options", "secrets"}:
        raise ValueError("Invalid configuration")
    row = profile(device_id)
    mode = data.get("mode", row.mode if row else "inherit")
    if mode not in {"inherit", "individual", "disabled"}:
        raise ValueError("Invalid configuration mode")
    options = data.get("options", {})
    secrets = data.get("secrets", {})
    if not isinstance(options, dict) or set(options) - DEFAULTS.keys():
        raise ValueError("Invalid SNMP options")
    if not isinstance(secrets, dict) or set(secrets) - SECRETS:
        raise ValueError("Invalid secret fields")
    if device_id and set(options) & {
        "allowed_networks",
        "max_workers",
        "retention_days",
        "reconciliation_enabled",
        "reconciliation_interval",
    }:
        raise ValueError("Global policy cannot be overridden by a device")
    updated = {**(row.options if row else {}), **options}
    for key, value in updated.items():
        if key in RANGES:
            low, high = RANGES[key]
            if (
                type(value) not in (int, float)
                or not math.isfinite(value)
                or not low <= value <= high
            ):
                raise ValueError(f"Invalid {key}")
            if key != "timeout" and type(value) is not int:
                raise ValueError(f"{key} must be an integer")
        elif key in ("enabled", "reconciliation_enabled"):
            if type(value) is not bool:
                raise ValueError(f"Invalid {key}")
        elif key == "allowed_networks":
            if not isinstance(value, list) or len(value) > 256:
                raise ValueError("Invalid allowed networks")
            for network in value:
                ipaddress.ip_network(network, strict=False)
        elif not isinstance(value, str) or len(value) > 255:
            raise ValueError(f"Invalid {key}")
    enums = dict(
        version={"2c", "3"},
        security_level={"noAuthNoPriv", "authNoPriv", "authPriv"},
        auth_protocol={"SHA", "SHA224", "SHA256", "SHA384", "SHA512"},
        priv_protocol={"AES128", "AES192", "AES256"},
    )
    for key, allowed in enums.items():
        if updated.get(key, DEFAULTS[key]) not in allowed:
            raise ValueError(f"Invalid {key}")
    if updated.get("management_ip"):
        ipaddress.ip_address(updated["management_ip"])
    merged = {**DEFAULTS, **updated}
    if merged["warning_percent"] >= merged["critical_percent"]:
        raise ValueError("Warning threshold must be below critical threshold")
    credentials = decrypt(row)
    for key, value in secrets.items():
        if value is None:
            credentials.pop(key, None)
        elif isinstance(value, str) and 1 <= len(value) <= 255:
            credentials[key] = value
        else:
            raise ValueError("Invalid credential")
    encrypted = (
        cipher().encrypt(json.dumps(credentials).encode()).decode()
        if credentials
        else None
    )
    if not row:
        row = SnmpConfiguration(
            scope=f"device:{device_id}" if device_id else "global", device_id=device_id
        )
        db.session.add(row)
    row.mode, row.options, row.encrypted_secrets = mode, updated, encrypted
    db.session.commit()
    return row


_UNLOADED = object()


def resolve(device, *, global_row=_UNLOADED, individual_row=_UNLOADED):
    if global_row is _UNLOADED:
        global_row = profile()
    row = profile(device.id) if individual_row is _UNLOADED else individual_row
    config = {**DEFAULTS, **(global_row.options if global_row else {})}
    config.update(decrypt(global_row))
    config["source"] = "global"
    if row and row.mode == "disabled":
        config["enabled"] = False
    elif row and row.mode == "individual":
        config.update(row.options)
        config.update(decrypt(row))
        config["source"] = "individual"
    if not config["enabled"]:
        raise SnmpDisabled("SNMP is disabled")
    address = config["management_ip"] or next((ip.ip_address for ip in device.ips), "")
    target = ipaddress.ip_address(address)
    if not any(
        target in ipaddress.ip_network(n, strict=False)
        for n in config["allowed_networks"]
    ):
        raise ValueError("Management address is outside allowed SNMP networks")
    config["target"] = str(target)
    if config["version"] == "2c" and not config.get("community"):
        raise ValueError("SNMP community is required")
    if config["version"] == "3":
        if not config["username"]:
            raise ValueError("SNMPv3 username is required")
        for field in (
            ["auth_password"]
            if config["security_level"] == "authNoPriv"
            else (
                ["auth_password", "priv_password"]
                if config["security_level"] == "authPriv"
                else []
            )
        ):
            if len(config.get(field, "")) < 8:
                raise ValueError(
                    "SNMPv3 passphrases must contain at least 8 characters"
                )
    return config
