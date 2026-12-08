"""Confirmed SNMP transitions, persisted with the metrics they describe."""

import hashlib
import math
import time
from collections import defaultdict

from flask import current_app

from models import Device, SnmpConfiguration, SnmpDeviceSchedule, SnmpEvent, db
from services import snmp_configuration as settings
from services.notifications import _notify
from services.snmp_discovery import result_key
from utils.logger import snmp_logger


def advance(record, value, now, options, *, normal="normal", interval=60, delay=None):
    """Advance only consecutive fresh observations; never recover from missing data."""
    row = dict(record or {})
    active = row.get("active", normal)
    last = row.get("last")
    if last is not None and now <= last:
        return row, None
    continuous = last is None or now - last <= max(
        interval * 3, options["stale_seconds"]
    )
    row["last"] = now
    if value is None or value == active:
        row.pop("candidate", None)
        row.pop("since", None)
        row.pop("count", None)
        return row, None
    if not continuous or row.get("candidate") != value:
        row.update(candidate=value, since=now, count=1)
    else:
        row["count"] = row.get("count", 0) + 1
    duration = options["alert_min_seconds"] if delay is None else delay
    if row["count"] < options["alert_samples"] or now - row["since"] < duration:
        return row, None
    row = dict(active=value, last=now)
    return row, (active, value)


def utilization_level(value, active, options):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        return None
    warning, critical, margin = (
        options[k] for k in ("warning_percent", "critical_percent", "alert_hysteresis")
    )
    margin = min(margin, max(0, warning - 1))
    if value >= critical or (active == "critical" and value >= critical - margin):
        return "critical"
    if value >= warning or (
        active in {"warning", "critical"} and value >= warning - margin
    ):
        return "warning"
    return "normal"


def event(device_id, interface_id, kind, transition, now, details=None):
    before, state = transition
    severity = (
        "success"
        if state in {"up", "normal", "available"}
        else (
            "critical"
            if state in {"down", "lower_layer_down", "critical", "unreachable"}
            else (
                "info"
                if state in {"administratively_down", "dormant", "changed"}
                else "warning"
            )
        )
    )
    row = SnmpEvent(
        device_id=device_id,
        interface_id=interface_id,
        kind=kind,
        previous=before,
        state=state,
        severity=severity,
        created_at=now,
        details=details or {},
    )
    db.session.add(row)
    return row


def evaluate(monitors, samples, interval, error_state=None, options=None):
    """No commits here: state, events and samples succeed or roll back together."""
    global_row = settings.profile()
    options = options or {
        **settings.DEFAULTS,
        **(global_row.options if global_row else {}),
    }
    groups = defaultdict(list)
    for monitor in monitors:
        groups[monitor.interface.device_id].append(monitor)
    schedules = (
        {
            r.device_id: r
            for r in SnmpDeviceSchedule.query.filter(
                SnmpDeviceSchedule.device_id.in_(groups)
            )
            .populate_existing()
            .with_for_update()
            .all()
        }
        if groups
        else {}
    )
    profiles = (
        {
            r.device_id: r
            for r in SnmpConfiguration.query.filter(
                SnmpConfiguration.device_id.in_(groups)
            ).all()
        }
        if groups
        else {}
    )
    emitted = []
    for did, rows in groups.items():
        policy = dict(options)
        individual = profiles.get(did)
        if individual and individual.mode == "individual":
            for key in ("warning_percent", "critical_percent"):
                policy[key] = individual.options.get(key, policy[key])
        schedule = schedules.get(did)
        if schedule is None:
            schedule = SnmpDeviceSchedule(device_id=did)
            db.session.add(schedule)
        device_state = dict(schedule.alert_state or {})
        if not policy["notifications_enabled"] or error_state == "monitoring_disabled":
            for monitor in rows:
                monitor.alert_state = None
            device_state.pop("availability", None)
            schedule.alert_state = device_state
            continue
        observed = max((r.latest or {}).get("observed_at", 0) for r in rows)
        available = (
            "available"
            if any(r.interface_id in samples for r in rows)
            else "unreachable" if error_state == "snmp_unreachable" else None
        )
        # Unreachable devices already use exponential polling backoff. Those
        # expected retry intervals must not look like missing observations.
        retries = min(16, 2 ** min(max((r.failures or 0) for r in rows), 4))
        availability_interval = min(max(3600, interval), interval * retries)
        device_state["availability"], changed = advance(
            device_state.get("availability"),
            available,
            observed,
            policy,
            normal="available",
            interval=availability_interval,
            delay=(
                policy["alert_unreachable_seconds"]
                if available == "unreachable"
                else policy["alert_min_seconds"]
            ),
        )
        if changed:
            emitted.append(event(did, None, "availability", changed, observed))
        schedule.alert_state = device_state
        for monitor in rows:
            metrics = monitor.latest or {}
            now = metrics.get("observed_at", time.time())
            state = metrics.get("state")
            memo = dict(monitor.alert_state or {})
            lag = metrics.get("lag") or {}
            valid = state not in {
                "monitoring_disabled",
                "stale",
                "snmp_unreachable",
                "unsupported",
                "initializing",
                "unknown",
            }
            for kind, normal, value in [
                (
                    "state",
                    "up",
                    "up" if state == "degraded" else state if valid else None,
                ),
                (
                    "utilization",
                    "normal",
                    (
                        utilization_level(
                            metrics.get("utilization"),
                            (memo.get("utilization") or {}).get("active"),
                            policy,
                        )
                        if valid and state in {"up", "degraded"}
                        else None
                    ),
                ),
                (
                    "lag",
                    "normal",
                    (
                        ("degraded" if lag["degraded"] else "normal")
                        if valid and type(lag.get("degraded")) is bool
                        else None
                    ),
                ),
            ]:
                memo[kind], changed = advance(
                    memo.get(kind), value, now, policy, normal=normal, interval=interval
                )
                if changed:
                    details = (
                        {"utilization": metrics.get("utilization")}
                        if kind == "utilization"
                        else {}
                    )
                    emitted.append(
                        event(did, monitor.interface_id, kind, changed, now, details)
                    )
            monitor.alert_state = memo
    return emitted


def publish(events):
    """After commit, send bounded signals to authorized map rooms, not event bodies."""
    if not events:
        return

    for event in events:
        snmp_logger.info(
            "SNMP event id=%s device_id=%s interface_id=%s kind=%s previous=%s state=%s severity=%s",
            event.id,
            event.device_id,
            event.interface_id,
            event.kind,
            event.previous,
            event.state,
            event.severity,
        )

    maps = dict(
        db.session.query(Device.id, Device.map_id)
        .filter(Device.id.in_({e.device_id for e in events}))
        .all()
    )
    grouped = defaultdict(list)
    for row in events:
        if row.device_id in maps:
            grouped[maps[row.device_id]].append(row)
    for mid, rows in grouped.items():
        try:
            _notify(
                mid,
                "snmp_events_updated",
                {"latest_id": max(r.id for r in rows), "count": len(rows)},
            )
        except Exception:
            current_app.logger.warning("SNMP event notification delivery failed")


def discovery(device_id, results, now=None):
    """Confirm persistent observation changes; never infer or modify topology."""

    options_row = settings.profile()
    policy = {**settings.DEFAULTS, **(options_row.options if options_row else {})}
    row = (
        SnmpDeviceSchedule.query.filter_by(device_id=device_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if row is None:
        row = SnmpDeviceSchedule(device_id=device_id)
        db.session.add(row)
    state = dict(row.alert_state or {})
    if not policy["notifications_enabled"]:
        state.pop("discovery", None)
        row.alert_state = state
        return []
    previous = state.get("discovery") or {}
    if not results.get("protocols"):
        return []
    ignored = set(results.get("ignored_keys", []))
    observations = {
        result_key(item): item.get("protocols", results["protocols"])
        for item in results.get("neighbors", [])
        if result_key(item) not in ignored
    }
    unavailable = set(results.get("unavailable_protocols", []))
    sources = previous.get("sources", {})
    baseline = set(previous.get("baseline", [])) - ignored
    current = set(observations)
    # Retain absent observations whose owning protocol could not be read.
    # Older baselines have no provenance, so retain them during partial scans.
    current.update(
        key for key in baseline - current
        if unavailable and (
            key not in sources or unavailable.intersection(sources[key])
        )
    )
    keys = sorted(current)
    sources = {
        key: sorted(set(observations.get(key, [])) | set(sources.get(key, [])))
        for key in current | baseline
    }
    now = time.time() if now is None else now
    if "baseline" not in previous:
        state["discovery"] = {"baseline": keys, "sources": sources}
        row.alert_state = state
        return []
    # Hash only topology identities, never names, credentials or full WALK replies.

    signature = hashlib.sha256("\n".join(keys).encode()).hexdigest()
    memo, changed = advance(
        previous.get("confirmation"),
        "normal" if baseline == current else signature,
        now,
        policy,
        interval=policy["reconciliation_interval"],
    )
    state["discovery"] = dict(baseline=sorted(baseline), confirmation=memo, sources=sources)
    events = []
    if changed:
        events.append(
            event(
                device_id,
                None,
                "topology",
                ("normal", "changed"),
                now,
                {"added": len(current - baseline), "missing": len(baseline - current)},
            )
        )
        state["discovery"] = {"baseline": keys, "sources": sources}
    row.alert_state = state
    return events


def cleanup(retention_days):
    cutoff = time.time() - retention_days * 86400
    ids = db.select(SnmpEvent.id).where(SnmpEvent.created_at < cutoff).limit(10000)
    SnmpEvent.query.filter(SnmpEvent.id.in_(ids)).delete(synchronize_session=False)
