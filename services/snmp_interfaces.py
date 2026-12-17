"""IF-MIB inventory with conservative interface identity matching."""

from datetime import datetime

from models import SnmpInterface, db
from services import snmp_lag, snmp_monitoring
from services.snmp_client import request

COLUMNS = dict(
    if_index="1.3.6.1.2.1.2.2.1.1",
    description="1.3.6.1.2.1.2.2.1.2",
    if_type="1.3.6.1.2.1.2.2.1.3",
    mtu="1.3.6.1.2.1.2.2.1.4",
    speed="1.3.6.1.2.1.2.2.1.5",
    mac="1.3.6.1.2.1.2.2.1.6",
    admin_status="1.3.6.1.2.1.2.2.1.7",
    oper_status="1.3.6.1.2.1.2.2.1.8",
    name="1.3.6.1.2.1.31.1.1.1.1",
    high_speed="1.3.6.1.2.1.31.1.1.1.15",
    connector_present="1.3.6.1.2.1.31.1.1.1.17",
    alias="1.3.6.1.2.1.31.1.1.1.18",
)
NUMERIC = {
    "if_index",
    "if_type",
    "mtu",
    "speed",
    "admin_status",
    "oper_status",
    "high_speed",
    "connector_present",
}


def parse_inventory(values, *, require_if_index=True):
    rows = {}
    for key, prefix in COLUMNS.items():
        for oid, value in values.items():
            if not oid.startswith(prefix + ".") or value is None:
                continue
            suffix = oid[len(prefix) + 1 :]
            if not suffix.isdigit():
                continue
            if key in NUMERIC:
                try:
                    value = int(value)
                except (TypeError, ValueError):
                    continue
            rows.setdefault(int(suffix), {})[key] = value
    result = []
    for index, row in rows.items():
        if row.get("if_index", None if require_if_index else index) != index:
            continue
        row.setdefault("if_index", index)
        row["speed_bps"] = (
            row.get("high_speed", 0) * 1000000 or row.get("speed") or None
        )
        result.append(row)
    return result


async def discover(config):
    # Walk each table once, never once per interface.
    values = await request(config, ["1.3.6.1.2.1.2.2.1"], operation="walk")
    values.update(await request(config, ["1.3.6.1.2.1.31.1.1.1"], operation="walk"))

    lag_values = {}
    complete = True
    for prefix in (snmp_lag.AGGREGATE, snmp_lag.ATTACHED, snmp_lag.STACK):
        try:
            lag_values.update(await request(config, [prefix], operation="walk"))
        except ValueError:
            complete = False
    return snmp_lag.attach_inventory(parse_inventory(values), lag_values, complete)


def reconcile_inventory(device_id, discovered, *, commit=True):
    existing = SnmpInterface.query.filter_by(device_id=device_id).all()
    matches = []
    claimed = set()
    for item in discovered:
        name, mac, description = (
            item.get(k, "") for k in ("name", "mac", "description")
        )
        candidates = [row for row in existing if name and row.name == name]
        if not candidates and mac:
            candidates = [
                row
                for row in existing
                if row.mac == mac and description and row.description == description
            ]
        if not candidates and description:
            candidates = [row for row in existing if row.description == description]
        # Never reuse the same stable identity twice or choose among ambiguous matches.
        duplicate_name = name and sum(r.get("name") == name for r in discovered) > 1
        if (
            len(candidates) > 1
            or duplicate_name
            or (candidates and candidates[0].id in claimed)
        ):
            raise ValueError("Ambiguous interface identity; inventory preserved")
        row = (
            candidates[0]
            if len(candidates) == 1
            and candidates[0].id not in claimed
            and not duplicate_name
            else None
        )
        if row:
            claimed.add(row.id)
        else:
            row = SnmpInterface(device_id=device_id)
            db.session.add(row)
        row.if_index, row.name, row.mac, row.description = (
            item["if_index"],
            name,
            mac,
            description,
        )
        item = dict(item)
        if not item.get("lag_discovery_complete", True):
            previous = row.details or {}
            for key in ("lag", "lag_parent_if_index", "lag_parent_id"):
                if key in previous:
                    item[key] = previous[key]
            if item.get("lag"):
                item["lag"] = {**item["lag"], "membership_complete": False}
        row.details, row.active, row.last_discovered = item, True, datetime.now()
        matches.append(row)
    for row in existing:
        if row.id not in claimed:
            row.active = False
    db.session.flush()
    by_index = {row.if_index: row for row in matches}
    by_id = {interface.id: interface for interface in matches}
    for row in matches:
        details = dict(row.details)
        if details.get("lag"):
            lag = dict(details["lag"])
            if details.get("lag_discovery_complete", True):
                lag["member_ids"] = [
                    by_index[index].id
                    for index in lag.get("member_if_indices", [])
                    if index in by_index
                ]
            details["lag"] = lag
        parent = by_id.get(details.get("lag_parent_id")) or by_index.get(
            details.get("lag_parent_if_index")
        )
        if parent:
            details["lag_parent_id"] = parent.id
            details["lag_parent_if_index"] = parent.if_index
        row.details = details
    if commit:
        db.session.commit()
    return matches


def serialize(row, stale_seconds=180):
    monitor = row.monitor
    return dict(
        monitoring_enabled=bool(monitor and monitor.standalone),
        speed_override=monitor.speed_override if monitor else None,
        metrics=snmp_monitoring.current(monitor, stale_seconds),
        id=row.id,
        device_id=row.device_id,
        if_index=row.if_index,
        name=row.name,
        description=row.description,
        mac=row.mac,
        active=row.active,
        details=row.details,
        last_discovered=row.last_discovered.isoformat(),
    )
