"""Bounded, numeric-OID, read-only PySNMP client."""

import asyncio
import ipaddress
import time
from pysnmp.hlapi.v3arch import asyncio as snmp

SYSTEM_OIDS = dict(
    sysDescr="1.3.6.1.2.1.1.1.0",
    sysObjectID="1.3.6.1.2.1.1.2.0",
    sysUpTime="1.3.6.1.2.1.1.3.0",
    sysName="1.3.6.1.2.1.1.5.0",
)


def authentication(config):
    if config["version"] == "2c":
        return snmp.CommunityData(config["community"], mpModel=1)
    auth = {
        "SHA": snmp.USM_AUTH_HMAC96_SHA,
        "SHA224": snmp.USM_AUTH_HMAC128_SHA224,
        "SHA256": snmp.USM_AUTH_HMAC192_SHA256,
        "SHA384": snmp.USM_AUTH_HMAC256_SHA384,
        "SHA512": snmp.USM_AUTH_HMAC384_SHA512,
    }
    privacy = {
        "AES128": snmp.USM_PRIV_CFB128_AES,
        "AES192": snmp.USM_PRIV_CFB192_AES,
        "AES256": snmp.USM_PRIV_CFB256_AES,
    }
    level = config["security_level"]
    return snmp.UsmUserData(
        config["username"],
        authKey=config.get("auth_password") if level != "noAuthNoPriv" else None,
        privKey=config.get("priv_password") if level == "authPriv" else None,
        authProtocol=(
            auth[config["auth_protocol"]]
            if level != "noAuthNoPriv"
            else snmp.USM_AUTH_NONE
        ),
        privProtocol=(
            privacy[config["priv_protocol"]]
            if level == "authPriv"
            else snmp.USM_PRIV_NONE
        ),
    )


def checked(response, raw=False):
    error, status, index, bindings = response
    if error or status:
        # Agent/library text can include credentials. Never return raw errors.
        raise ValueError("SNMP request failed: timeout, access policy or agent error")
    result = {}
    for oid, value in bindings:
        if value.__class__.__name__ in {
            "NoSuchObject",
            "NoSuchInstance",
            "EndOfMibView",
        }:
            decoded = None
        elif raw and hasattr(value, "asOctets"):
            decoded = value.asOctets()
        else:
            decoded = value.prettyPrint()
        result[str(oid)] = decoded
    return result


async def _request(config, oids, operation="get", raw=False):
    if operation not in {"get", "next", "bulk", "walk"}:
        raise ValueError("Unsupported read operation")
    if not 1 <= len(oids) <= 64:
        raise ValueError("Invalid OID count")
    for oid in oids:
        if (
            not isinstance(oid, str)
            or len(oid) > 256
            or any(not part.isdigit() for part in oid.split("."))
        ):
            raise ValueError("Only numeric OIDs are supported")
    engine = snmp.SnmpEngine()
    try:
        target_type = (
            snmp.Udp6TransportTarget
            if ipaddress.ip_address(config["target"]).version == 6
            else snmp.UdpTransportTarget
        )
        target = await target_type.create(
            (config["target"], config["port"]),
            timeout=config["timeout"],
            retries=config["retries"],
        )
        args = (
            engine,
            authentication(config),
            target,
            snmp.ContextData(contextName=config["context_name"]),
        )
        variables = [snmp.ObjectType(snmp.ObjectIdentity(oid)) for oid in oids]
        if operation == "walk":
            result = {}
            async for response in snmp.bulk_walk_cmd(
                *args, 0, 25, *variables, lexicographicMode=False, maxRows=10000
            ):
                result.update(checked(response, raw))
                if len(result) >= 10000:
                    raise ValueError("SNMP walk exceeded row limit")
            return result
        if operation == "bulk":
            return checked(await snmp.bulk_cmd(*args, 0, 25, *variables), raw)
        command = snmp.get_cmd if operation == "get" else snmp.next_cmd
        return checked(await command(*args, *variables), raw)
    except (asyncio.TimeoutError, OSError):
        raise ValueError("SNMP request timed out or transport is unavailable") from None
    finally:
        engine.close_dispatcher()


async def request(config, oids, operation="get", raw=False):
    try:
        return await asyncio.wait_for(
            _request(config, oids, operation, raw), timeout=60
        )
    except asyncio.TimeoutError:
        raise ValueError("SNMP operation exceeded time limit") from None


async def test_connection(config):
    started = time.monotonic()
    values = await request(config, list(SYSTEM_OIDS.values()))
    return dict(
        success=True,
        version=config["version"],
        source=config["source"],
        response_ms=round((time.monotonic() - started) * 1000, 2),
        **{name: values.get(oid) for name, oid in SYSTEM_OIDS.items()}
    )
