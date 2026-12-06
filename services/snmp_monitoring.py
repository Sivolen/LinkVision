"""Selective interface monitoring, transport snapshots and bounded history."""

import asyncio
import time
from datetime import datetime, timedelta, timezone
from models import (
    SnmpInterface,
    SnmpInterfaceMonitor,
    SnmpLinkInterface,
    SnmpInterfaceHistory,
    db,
)
from services.snmp_client import request
from services.snmp_metrics import integer, process_sample
from services import snmp_lag

COUNTERS = dict(
    admin_status="1.3.6.1.2.1.2.2.1.7",
    oper_status="1.3.6.1.2.1.2.2.1.8",
    speed="1.3.6.1.2.1.2.2.1.5",
    high_speed="1.3.6.1.2.1.31.1.1.1.15",
    rx64="1.3.6.1.2.1.31.1.1.1.6",
    tx64="1.3.6.1.2.1.31.1.1.1.10",
    rx32="1.3.6.1.2.1.2.2.1.10",
    tx32="1.3.6.1.2.1.2.2.1.16",
    in_errors="1.3.6.1.2.1.2.2.1.14",
    out_errors="1.3.6.1.2.1.2.2.1.20",
    in_discards="1.3.6.1.2.1.2.2.1.13",
    out_discards="1.3.6.1.2.1.2.2.1.19",
    discontinuity="1.3.6.1.2.1.31.1.1.1.19",
)
UPTIME = "1.3.6.1.2.1.1.3.0"


def active_monitors():
    subscriptions = SnmpLinkInterface.query.filter(
        SnmpLinkInterface.interface_id == SnmpInterfaceMonitor.interface_id,
        SnmpLinkInterface.enabled.is_(True),
    ).exists()
    return SnmpInterfaceMonitor.query.join(SnmpInterface).filter(
        SnmpInterface.active.is_(True),
        db.or_(SnmpInterfaceMonitor.standalone.is_(True), subscriptions),
    )


def enabled(monitor):
    return monitor.standalone or any(
        binding.enabled for binding in monitor.interface.link_bindings
    )


def current(monitor, stale_seconds=180):
    if not monitor:
        return dict(
            state="monitoring_disabled", rx_bps=None, tx_bps=None, utilization=None
        )
    latest = dict(monitor.latest or {})
    if not enabled(monitor):
        latest["state"] = "monitoring_disabled"
    elif not monitor.interface.active:
        latest["state"] = "stale"
    elif not latest:
        latest["state"] = "initializing"
    elif time.time() - latest.get("observed_at", 0) > stale_seconds:
        latest["state"] = "stale"
    if latest["state"] in {
        "monitoring_disabled",
        "stale",
        "snmp_unreachable",
        "unsupported",
    }:
        for field in (
            "rx_bps",
            "tx_bps",
            "rx_percent",
            "tx_percent",
            "utilization",
            "in_errors",
            "out_errors",
            "in_discards",
            "out_discards",
            "admin_status",
            "oper_status",
        ):
            latest[field] = None
        if latest.get("lag"):
            latest["lag"] = {
                **latest["lag"],
                "effective_speed_bps": None,
                "active_members": None,
                "degraded": None,
                "members": [
                    {
                        **member,
                        "state": latest["state"],
                        "forwarding": None,
                        "attached": None,
                        "lacp": None,
                    }
                    for member in latest["lag"].get("members", [])
                ],
            }
    return latest


async def poll(config, interfaces):
    samples = {}
    # Group up to four interfaces in each request, below the client's OID cap.
    for offset in range(0, len(interfaces), 4):
        chunk = interfaces[offset : offset + 4]
        oids = [UPTIME]
        for interface in chunk:
            if interface.get("lag_parent_id"):
                oids.extend(
                    [
                        f"{snmp_lag.ATTACHED}.{interface['if_index']}",
                        f"{snmp_lag.ACTOR_STATE}.{interface['if_index']}",
                    ]
                )
            oids.extend(
                f'{prefix}.{interface["if_index"]}' for prefix in COUNTERS.values()
            )
        values = await request(config, oids, raw=True)
        observed = time.time()
        for interface in chunk:
            index = interface["if_index"]
            sample = {
                key: integer(values.get(f"{prefix}.{index}"))
                for key, prefix in COUNTERS.items()
            }
            sample.update(
                time=observed,
                if_index=index,
                uptime=integer(values.get(UPTIME)),
                speed_override=interface["speed_override"],
            )
            sample["interface_id"] = interface["id"]
            sample["name"] = interface.get("name", "")
            sample["attached_agg_index"] = (
                integer(values.get(f"{snmp_lag.ATTACHED}.{index}"))
                if interface.get("lag_parent_id")
                else None
            )
            sample["lacp_flags"] = (
                snmp_lag.lacp_flags(values.get(f"{snmp_lag.ACTOR_STATE}.{index}"))
                if interface.get("lag_parent_id")
                else None
            )
            sample["speed_bps"] = (
                interface["speed_override"]
                or (sample.pop("high_speed") or 0) * 1000000
                or sample.pop("speed")
                or None
            )
            for direction in ("rx", "tx"):
                hc, legacy = sample.pop(direction + "64"), sample.pop(direction + "32")
                sample[direction + "_counter"] = hc if hc is not None else legacy
                sample[direction + "_bits"] = (
                    64 if hc is not None else 32 if legacy is not None else None
                )
            samples[interface["id"]] = sample
    for interface in interfaces:
        if interface.get("lag_is_aggregate"):
            sample = samples[interface["id"]]
            member_ids = interface.get("lag_member_ids", [])
            sample["lag_members"] = {
                str(iid): samples[iid] for iid in member_ids if iid in samples
            }
            sample["lag_membership_complete"] = interface.get(
                "lag_membership_complete", False
            ) and len(sample["lag_members"]) == len(member_ids)
    return samples


def persist(monitors, samples, interval, error_state=None, *, notify=True, commit=True):
    observed = time.time()
    for monitor in monitors:
        old = monitor.latest or {}
        sample = samples.get(monitor.interface_id)
        if sample:
            metrics = (
                snmp_lag.derive_metrics(sample, monitor.baseline, interval)
                if "lag_members" in sample
                else process_sample(sample, monitor.baseline, interval)
            )
            metrics.setdefault("source", "interface")
            if (
                sample["rx_counter"] is None
                and sample["tx_counter"] is None
                and metrics.get("source") != "members"
                and metrics["state"] in {"up", "initializing", "unknown"}
            ):
                metrics["state"] = "unsupported"
            monitor.baseline = sample
            monitor.failures = 0
            metrics.update(last_success=sample["time"], observed_at=sample["time"])
        else:
            monitor.failures += 1
            metrics = dict(
                state=error_state or "snmp_unreachable",
                last_success=old.get("last_success"),
                observed_at=observed,
                rx_bps=None,
                tx_bps=None,
                utilization=None,
                rx_percent=None,
                tx_percent=None,
            )
        if not sample and old.get("lag"):
            metrics["lag"] = {
                **old["lag"],
                "effective_speed_bps": None,
                "active_members": None,
                "degraded": None,
                "members": [
                    {
                        **member,
                        "state": metrics["state"],
                        "forwarding": None,
                        "attached": None,
                        "lacp": None,
                    }
                    for member in old["lag"].get("members", [])
                ],
            }
            metrics["source"] = old.get("source")
        monitor.latest = metrics
        backoff = min(16, 2 ** min(monitor.failures, 4))
        monitor.next_poll = observed + min(max(3600, interval), interval * backoff)
        db.session.add(
            SnmpInterfaceHistory(
                interface_id=monitor.interface_id,
                timestamp=datetime.fromtimestamp(metrics["observed_at"]),
                metrics=metrics,
            )
        )
    from services import snmp_alerts

    events = snmp_alerts.evaluate(monitors, samples, interval, error_state)
    # One transaction for metrics and the notification state they confirm.
    if commit:
        db.session.commit()
    if notify and commit:
        snmp_alerts.publish(events)
    return events


def history(interface_id, start, end, max_points=500):
    # SQL time buckets bound both the response and Python memory usage.
    from sqlalchemy import func, cast, Integer

    width = max(1, (end - start).total_seconds() / max_points)
    dialect = db.session.get_bind().dialect.name
    epoch = (
        cast(func.strftime("%s", SnmpInterfaceHistory.timestamp), db.Float)
        if dialect == "sqlite"
        else func.extract("epoch", SnmpInterfaceHistory.timestamp)
    )
    start_epoch = (
        cast(func.strftime("%s", start), db.Float)
        if dialect == "sqlite"
        else func.extract("epoch", db.literal(start, type_=db.DateTime))
    )
    bucket = cast((epoch - start_epoch) / width, Integer)
    bucket = db.case((bucket >= max_points, max_points - 1), else_=bucket)
    rows = (
        db.session.query(
            bucket.label("bucket"),
            func.count().label("sample_count"),
            func.min(SnmpInterfaceHistory.timestamp).label("first"),
            func.max(SnmpInterfaceHistory.timestamp).label("last"),
        )
        .filter(
            SnmpInterfaceHistory.interface_id == interface_id,
            SnmpInterfaceHistory.timestamp >= start,
            SnmpInterfaceHistory.timestamp < end,
        )
        .group_by(bucket)
        .order_by(bucket)
        .all()
    )
    # Aggregate JSON numeric fields in SQL, preserving peaks and missing samples.
    columns = []
    fields = (
        "rx_bps",
        "tx_bps",
        "rx_percent",
        "tx_percent",
        "utilization",
        "in_errors",
        "out_errors",
        "in_discards",
        "out_discards",
        "rx_bytes",
        "tx_bytes",
    )
    for field in fields:
        value = SnmpInterfaceHistory.metrics[field].as_float()
        columns.extend(
            [
                func.min(value),
                func.avg(value),
                func.max(value),
                func.sum(value),
                func.count(value),
            ]
        )
    values = (
        db.session.query(bucket, *columns)
        .filter(
            SnmpInterfaceHistory.interface_id == interface_id,
            SnmpInterfaceHistory.timestamp >= start,
            SnmpInterfaceHistory.timestamp < end,
        )
        .group_by(bucket)
        .order_by(bucket)
        .all()
    )
    result = []
    for bounds, aggregates in zip(rows, values):
        point = dict(
            timestamp=bounds.first.astimezone(timezone.utc).isoformat(),
            end=bounds.last.astimezone(timezone.utc).isoformat(),
            samples=bounds.sample_count,
            metrics={},
        )
        for index, field in enumerate(fields):
            low, average, high, total, count = aggregates[1 + index * 5 : 6 + index * 5]
            point["metrics"][field] = dict(
                min=low, avg=average, max=high, total=total, count=count
            )
        result.append(point)
    return result


def state_history(interface_id, start, end, max_points=500, stale_seconds=180):
    """Compress consecutive observations in SQL; bound even a flapping port.

    Missing intervals remain missing. If the run budget is exceeded, return
    labelled observation buckets rather than silently dropping later transitions.
    """
    from sqlalchemy import func, cast, Integer

    table = SnmpInterfaceHistory
    state = func.coalesce(table.metrics["state"].as_string(), "unknown")
    observations = (
        db.session.query(
            table.id.label("id"),
            table.timestamp.label("ts"),
            state.label("state"),
            func.lag(table.timestamp)
            .over(order_by=(table.timestamp, table.id))
            .label("previous_ts"),
            func.lag(state)
            .over(order_by=(table.timestamp, table.id))
            .label("previous_state"),
        )
        .filter(
            table.interface_id == interface_id,
            table.timestamp >= start - timedelta(seconds=stale_seconds),
            table.timestamp < end,
        )
        .subquery()
    )
    dialect = db.session.get_bind().dialect.name

    def epoch(value):
        return (
            cast(func.strftime("%s", value), db.Float)
            if dialect == "sqlite"
            else func.extract("epoch", value)
        )

    changed = db.case(
        (observations.c.previous_state != observations.c.state, 1),
        (observations.c.previous_ts.is_(None), 1),
        (
            epoch(observations.c.ts) - epoch(observations.c.previous_ts)
            > stale_seconds,
            1,
        ),
        else_=0,
    )
    grouped = db.session.query(
        observations.c.ts,
        observations.c.state,
        func.sum(changed)
        .over(order_by=(observations.c.ts, observations.c.id), rows=(None, 0))
        .label("run"),
    ).subquery()
    runs = (
        db.session.query(
            grouped.c.run,
            grouped.c.state,
            func.min(grouped.c.ts).label("first"),
            func.max(grouped.c.ts).label("last"),
            func.count().label("samples"),
        )
        .group_by(grouped.c.run, grouped.c.state)
        .order_by(func.min(grouped.c.ts))
        .limit(max_points + 1)
        .all()
    )
    if len(runs) <= max_points:
        result = []
        cursor = start
        for index, row in enumerate(runs):
            left = max(start, row.first)
            right = min(
                end,
                row.last + timedelta(seconds=stale_seconds),
                runs[index + 1].first if index + 1 < len(runs) else end,
            )
            if right <= left:
                continue
            if left > cursor:
                result.append(
                    dict(
                        start=cursor.timestamp(), end=left.timestamp(), state="no_data"
                    )
                )
            result.append(
                dict(
                    start=left.timestamp(),
                    end=right.timestamp(),
                    state=row.state,
                    samples=row.samples,
                )
            )
            cursor = right
        if cursor < end:
            result.append(
                dict(start=cursor.timestamp(), end=end.timestamp(), state="no_data")
            )
        return dict(segments=result, aggregated=False)
    width = max(1, (end - start).total_seconds() / max_points)
    # Naive DB wall-clock timestamps and request timestamps must use the same
    # epoch expression (not a local/UTC mixture on non-UTC hosts).
    bucket = cast(
        (epoch(table.timestamp) - epoch(db.literal(start, type_=db.DateTime))) / width,
        Integer,
    )
    rows = (
        db.session.query(
            bucket.label("bucket"), state.label("state"), func.count().label("samples")
        )
        .filter(
            table.interface_id == interface_id,
            table.timestamp >= start,
            table.timestamp < end,
        )
        .group_by(bucket, state)
        .order_by(bucket)
        .all()
    )
    buckets = {}
    for row in rows:
        buckets.setdefault(row.bucket, {})[row.state] = row.samples
    return dict(
        aggregated=True,
        segments=[
            dict(
                start=(start + timedelta(seconds=i * width)).timestamp(),
                end=min(end, start + timedelta(seconds=(i + 1) * width)).timestamp(),
                state=(
                    "mixed"
                    if len(buckets.get(i, {})) > 1
                    else next(iter(buckets.get(i, {})), "no_data")
                ),
                observations=buckets.get(i, {}),
            )
            for i in range(max_points)
        ],
    )


def cleanup(retention_days):
    from services import snmp_alerts

    snmp_alerts.cleanup(retention_days)
    cutoff = datetime.now() - timedelta(days=retention_days)
    # Bound cleanup transactions, leaving subsequent passes to finish a large backlog.
    ids = (
        db.session.query(SnmpInterfaceHistory.id)
        .filter(SnmpInterfaceHistory.timestamp < cutoff)
        .limit(10000)
        .subquery()
    )
    SnmpInterfaceHistory.query.filter(
        SnmpInterfaceHistory.id.in_(db.select(ids.c.id))
    ).delete(synchronize_session=False)
    db.session.commit()
