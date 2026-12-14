"""Bounded, numeric-OID, read-only PySNMP client."""

import asyncio
import ipaddress
import time
from contextlib import contextmanager
from contextvars import ContextVar

from pysnmp.hlapi.v3arch import asyncio as snmp

from utils.logger import snmp_logger

SYSTEM_OIDS = dict(
    sysDescr="1.3.6.1.2.1.1.1.0",
    sysObjectID="1.3.6.1.2.1.1.2.0",
    sysUpTime="1.3.6.1.2.1.1.3.0",
    sysName="1.3.6.1.2.1.1.5.0",
    sysLocation="1.3.6.1.2.1.1.6.0",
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


class SnmpRequestError(ValueError):
    def __init__(self, reason):
        self.reason = reason
        super().__init__("SNMP request failed: timeout, access policy or agent error")


class SnmpWalkError(SnmpRequestError):
    def __init__(self, reason, partial_values):
        super().__init__(reason)
        self.partial_values = dict(partial_values)


def checked(response, raw=False):
    error, status, index, bindings = response
    if error or status:
        # Agent/library text can include credentials. Never return raw errors.
        reason = type(error).__name__ if error else f"agent_status_{int(status)}"
        raise SnmpRequestError(reason)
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


# The scheduler lends each concurrent poll its own session. PySNMP caches
# USM users by username, so an engine must never mix credentials for that user.
_poll_session = ContextVar("snmp_poll_session", default=None)


class PollSession:
    def __init__(self):
        self.engine = None
        self.credentials = None
        self.auth = None
        self.target = None
        self.address = None

    @contextmanager
    def activate(self):
        token = _poll_session.set(self)
        try:
            yield
        finally:
            _poll_session.reset(token)

    def close(self):
        if self.engine is not None:
            self.engine.close_dispatcher()
        self.engine = self.credentials = self.auth = self.target = self.address = None

    async def arguments(self, config):
        credentials = tuple(
            config.get(key)
            for key in (
                "version",
                "community",
                "username",
                "security_level",
                "auth_protocol",
                "auth_password",
                "priv_protocol",
                "priv_password",
            )
        )
        if self.engine is None or self.credentials != credentials:
            self.close()
            self.engine = snmp.SnmpEngine()
            self.auth = authentication(config)
            self.credentials = credentials
        address = tuple(config[key] for key in ("target", "port", "timeout", "retries"))
        if self.address != address:
            host, port, timeout, retries = address
            target_type = (
                snmp.Udp6TransportTarget
                if ipaddress.ip_address(host).version == 6
                else snmp.UdpTransportTarget
            )
            self.target = await target_type.create(
                (host, port), timeout=timeout, retries=retries
            )
            self.address = address
        return (
            self.engine,
            self.auth,
            self.target,
            snmp.ContextData(contextName=config["context_name"]),
        )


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
    shared = _poll_session.get()
    session = shared if shared is not None else PollSession()
    try:
        args = await session.arguments(config)
        variables = [snmp.ObjectType(snmp.ObjectIdentity(oid)) for oid in oids]
        if operation == "walk":
            result = {}
            prefix = oids[0]
            cursor = prefix
            repetitions = config.get("_walk_repetitions", 10)
            use_next = False
            for _ in range(10001):
                variable = snmp.ObjectType(snmp.ObjectIdentity(cursor))
                try:
                    if config.get("_request_gate"):
                        await config["_request_gate"]()
                    response = (
                        await snmp.next_cmd(*args, variable)
                        if use_next
                        else await snmp.bulk_cmd(*args, 0, repetitions, variable)
                    )
                    values = checked(response, raw)
                except SnmpRequestError as error:
                    if use_next or error.reason not in {"RequestTimedOut", "agent_status_1"}:
                        if result:
                            raise SnmpWalkError(error.reason, result) from None
                        raise
                    if repetitions > 1:
                        repetitions = max(1, repetitions // 2)
                    else:
                        use_next = True
                    snmp_logger.warning(
                        "SNMP walk retry target=%s prefix=%s cursor=%s repetitions=%s getnext=%s reason=%s",
                        config["target"], prefix, cursor, repetitions, use_next, error.reason,
                    )
                    continue
                if not values:
                    return result
                for oid, value in values.items():
                    if value is None or not oid.startswith(prefix + "."):
                        return result
                    current_oid = tuple(map(int, oid.split(".")))
                    previous_oid = tuple(map(int, cursor.split(".")))
                    if current_oid <= previous_oid:
                        raise ValueError("SNMP walk returned a non-increasing OID")
                    result[oid] = value
                    cursor = oid
                    if len(result) >= 10000:
                        raise ValueError("SNMP walk exceeded row limit")
            raise ValueError("SNMP walk exceeded row limit")
        if config.get("_request_gate"):
            await config["_request_gate"]()
        if operation == "bulk":
            return checked(await snmp.bulk_cmd(*args, 0, 25, *variables), raw)
        command = snmp.get_cmd if operation == "get" else snmp.next_cmd
        return checked(await command(*args, *variables), raw)
    except (asyncio.TimeoutError, OSError):
        raise ValueError("SNMP request timed out or transport is unavailable") from None
    finally:
        if shared is None:
            session.close()


async def request(config, oids, operation="get", raw=False):
    try:
        # Discovery's request gate must see retransmissions too. Existing polling
        # keeps PySNMP's transport retry policy; gated jobs retry explicitly.
        retries = config.get("retries", 0) if config.get("_request_gate") else 0
        effective = {**config, "retries": 0} if config.get("_request_gate") else config
        async def execute():
            for attempt in range(retries + 1):
                try:
                    return await _request(effective, oids, operation, raw)
                except SnmpRequestError as error:
                    if error.reason != "RequestTimedOut" or attempt == retries or isinstance(error, SnmpWalkError):
                        raise
        return await asyncio.wait_for(execute(), timeout=60)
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
