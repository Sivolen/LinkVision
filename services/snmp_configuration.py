"""Read-only SNMP configuration. Secrets never enter device serializers."""

import hashlib
import ipaddress
import json
import math
import time

from cryptography.fernet import Fernet, InvalidToken
from flask import current_app

from models import Device, Map, SnmpConfiguration, SnmpDeviceSchedule, db
from utils.logger import snmp_logger


class SnmpDisabled(ValueError):
    """The effective profile explicitly disables polling."""


class SnmpKeyError(ValueError):
    """Safe, distinguishable configuration errors; never include secret values."""

    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


SECRETS = {"community", "auth_password", "priv_password"}
DEFAULTS = dict(
    access_allowed=True,
    enabled=False,
    periodic_polling=True,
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
    interface_refresh_enabled=False,
    reconciliation_enabled=False,
    reconciliation_interval=86400,
    reconciliation_map_ids=[],
    reconciliation_device_ids=[],
    notifications_enabled=True,
    alert_samples=2,
    alert_min_seconds=60,
    alert_unreachable_seconds=180,
    alert_hysteresis=5,
    retention_days=30,
    warning_percent=60,
    critical_percent=85,
    stale_seconds=180,
    allowed_networks=[],
    management_ip="",
)
GLOBAL_POLICY_KEYS = {
    "access_allowed",
    "notifications_enabled",
    "alert_samples",
    "alert_min_seconds",
    "alert_unreachable_seconds",
    "alert_hysteresis",
    "allowed_networks",
    "max_workers",
    "retention_days",
    "reconciliation_enabled",
    "reconciliation_interval",
    "reconciliation_map_ids",
    "reconciliation_device_ids",
    "interface_refresh_enabled",
}
DEVICE_POLLING_OPTIONS = {"poll_interval", "interface_refresh", "warning_percent", "critical_percent", "stale_seconds"}

RANGES = dict(
    port=(1, 65535),
    timeout=(0.1, 30),
    retries=(0, 3),
    poll_interval=(10, 86400),
    max_workers=(1, 100),
    interface_refresh=(300, 604800),
    reconciliation_interval=(300, 604800),
    alert_samples=(1, 20),
    alert_min_seconds=(0, 86400),
    alert_unreachable_seconds=(0, 604800),
    alert_hysteresis=(0, 30),
    retention_days=(1, 3650),
    warning_percent=(1, 99),
    critical_percent=(2, 100),
    stale_seconds=(30, 604800),
)


def cipher():
    key = current_app.config.get("SNMP_ENCRYPTION_KEY")
    if not key:
        raise SnmpKeyError(
            "SNMP_ENCRYPTION_KEY is required to store or use credentials",
            "snmp_key_missing",
        )
    try:
        return Fernet(key.encode() if isinstance(key, str) else key)
    except (ValueError, TypeError):
        raise SnmpKeyError("Invalid SNMP encryption key", "snmp_key_invalid") from None


def decrypt(row):
    if not row or not row.encrypted_secrets:
        return {}
    try:
        return json.loads(cipher().decrypt(row.encrypted_secrets.encode()))
    except InvalidToken:
        raise SnmpKeyError(
            "Cannot decrypt SNMP credentials with the configured key",
            "snmp_key_mismatch",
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


def referenced_profile(row):
    reference = row.options.get("credential_profile", "") if row and row.mode == "individual" else ""
    return db.session.get(SnmpConfiguration, reference) if reference.startswith("discovery:") else None


def credential_revision(row, global_row):
    """Track changes to encrypted stored credentials without hashing plaintext."""
    records = (global_row, row, referenced_profile(row))
    state = [(item.scope, item.mode, item.options, item.encrypted_secrets) for item in records if item]
    return hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()


def save_profile(data, device_id=None, *, discovery_name=None, temporary_scope=None, commit=True):
    if not isinstance(data, dict) or set(data) - {"mode", "options", "secrets"}:
        raise ValueError("Invalid configuration")
    discovery_scope = None
    if discovery_name is not None:
        if device_id or not isinstance(discovery_name, str) or not 1 <= len(discovery_name) <= 50 or not all(
            char.isalnum() or char in " _-" for char in discovery_name
        ):
            raise ValueError("Invalid discovery profile name")
        discovery_scope = "discovery:" + discovery_name
    elif temporary_scope is not None:
        discovery_scope = temporary_scope
    row = db.session.get(SnmpConfiguration, discovery_scope) if discovery_scope else profile(device_id)
    mode = data.get("mode", row.mode if row else "inherit")
    if mode not in {"inherit", "individual", "disabled"}:
        raise ValueError("Invalid configuration mode")
    options = data.get("options", {})
    secrets = data.get("secrets", {})
    if not isinstance(options, dict) or set(options) - DEFAULTS.keys():
        raise ValueError("Invalid SNMP options")
    if not device_id and options.get("management_ip"):
        raise ValueError("Management IP is a per-device setting")
    if not isinstance(secrets, dict) or set(secrets) - SECRETS:
        raise ValueError("Invalid secret fields")
    if (device_id or discovery_scope) and set(options) & GLOBAL_POLICY_KEYS:
        raise ValueError("Global policy cannot be overridden by a device")
    previous_options = {**DEFAULTS, **(row.options if row else {})}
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
        elif key in (
            "access_allowed",
            "enabled",
            "periodic_polling",
            "reconciliation_enabled",
            "interface_refresh_enabled",
            "notifications_enabled",
        ):
            if type(value) is not bool:
                raise ValueError(f"Invalid {key}")
        elif key in ("reconciliation_map_ids", "reconciliation_device_ids"):
            if (
                not isinstance(value, list)
                or len(value) > 2000
                or any(type(i) is not int or i < 1 for i in value)
            ):
                raise ValueError("Invalid discovery targets")
            if key in options:
                model = Map if key == "reconciliation_map_ids" else Device
                if {
                    row.id for row in model.query.filter(model.id.in_(value)).all()
                } != set(value):
                    raise ValueError("A scheduled target does not exist")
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
    if merged["reconciliation_enabled"] and not (
        merged["reconciliation_map_ids"] or merged["reconciliation_device_ids"]
    ):
        raise ValueError("Choose maps or devices for periodic discovery")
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
            scope=discovery_scope or (f"device:{device_id}" if device_id else "global"), device_id=device_id
        )
        db.session.add(row)
    row.mode, row.options, row.encrypted_secrets = mode, updated, encrypted

    changed_options = {key for key in options if merged[key] != previous_options[key]}
    if not device_id and not discovery_scope and changed_options & {
        "reconciliation_interval",
        "reconciliation_enabled",
        "reconciliation_map_ids",
        "reconciliation_device_ids",
    }:
        SnmpDeviceSchedule.query.update(
            {
                SnmpDeviceSchedule.next_discovery: time.time()
                + (
                    SnmpDeviceSchedule.device_id
                    * 97
                    % min(merged["reconciliation_interval"], 300)
                )
            },
            synchronize_session=False,
        )
    if not discovery_scope and changed_options & {"interface_refresh", "interface_refresh_enabled"}:
        query = SnmpDeviceSchedule.query
        if device_id:
            query = query.filter_by(device_id=device_id)
        query.update(
            {
                SnmpDeviceSchedule.next_inventory: time.time()
                + (
                    SnmpDeviceSchedule.device_id
                    * 97
                    % min(merged["interface_refresh"], 300)
                )
            },
            synchronize_session=False,
        )
    if commit:
        db.session.commit()
    else:
        db.session.flush()

    snmp_logger.info(
        "SNMP configuration saved scope=%s mode=%s option_keys=%s secret_keys_changed=%s allowed_network_count=%s",
        row.scope,
        row.mode,
        ",".join(sorted(options)),
        ",".join(sorted(secrets)),
        len(merged["allowed_networks"]) if not device_id else "global",
    )
    return row


_UNLOADED = object()


def resolve(device, *, global_row=_UNLOADED, individual_row=_UNLOADED):
    if global_row is _UNLOADED:
        global_row = profile()
    row = profile(device.id) if individual_row is _UNLOADED else individual_row
    config = {**DEFAULTS, **(global_row.options if global_row else {})}
    if not config["access_allowed"]:
        raise SnmpDisabled("SNMP is disabled by global policy")
    config["management_ip"] = ""
    config.update(decrypt(global_row))
    config["source"] = "global"
    if row and row.mode == "disabled":
        config["enabled"] = False
    elif row and row.mode == "individual":
        scope = row.options.get("credential_profile", "")
        if scope:
            reference = referenced_profile(row)
            if not reference:
                raise ValueError("The SNMP credential profile is unavailable")
            config.update({key: value for key, value in reference.options.items()
                           if key not in GLOBAL_POLICY_KEYS})
            config.update(decrypt(reference))
        config.update(
            {
                key: value
                for key, value in row.options.items()
                if key not in GLOBAL_POLICY_KEYS
            }
        )
        config.update(decrypt(row))
        config["source"] = "individual"
    elif row:
        config.update({key: value for key, value in row.options.items() if key in DEVICE_POLLING_OPTIONS})
    if row and row.options.get("periodic_polling") is False:
        config["periodic_polling"] = False
    if global_row and global_row.options.get("periodic_polling") is False:
        config["periodic_polling"] = False
    if not config["enabled"]:
        raise SnmpDisabled("SNMP is disabled")
    if row:
        config["management_ip"] = row.options.get("management_ip", "")
    address = config["management_ip"] or next((ip.ip_address for ip in device.ips), "")
    if not address:
        raise ValueError("Device has no management address")
    try:
        target = ipaddress.ip_address(address)
    except ValueError:
        raise ValueError("Invalid management address") from None
    if not config["allowed_networks"]:
        raise ValueError("Allowed SNMP networks are not configured")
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


def resolve_monitoring(device, **options):
    config = resolve(device, **options)
    if not config.get("periodic_polling", True):
        raise SnmpDisabled("Periodic SNMP polling is disabled")
    return config
