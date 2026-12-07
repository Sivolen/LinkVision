"""Observed LAG membership compared with an explicitly accepted stable-ID baseline.

No graph mutation, credentials, raw WALK copies, or additional polling.
The caller holds the map/schedule write locks and owns the transaction.
"""

import hashlib
import json
import time
from models import SnmpInterface


def snapshot(device_id):
    rows = SnmpInterface.query.filter_by(device_id=device_id).all()
    names = {row.id: row.name or row.description for row in rows}
    groups, complete = {}, True
    for row in rows:
        if not row.active:
            continue
        details = row.details or {}
        complete = complete and details.get("lag_discovery_complete", False)
        lag = details.get("lag") or {}
        if not lag.get("is_aggregate"):
            continue
        complete = complete and lag.get("membership_complete", False)
        groups[str(row.id)] = dict(
            name=names[row.id],
            members={
                str(mid): names.get(mid, str(mid)) for mid in lag.get("member_ids", [])
            },
            sources=lag.get("sources", []),
        )
    return dict(groups=groups, complete=bool(rows) and complete)


def identity(snapshot):
    return {key: sorted(group["members"]) for key, group in snapshot["groups"].items()}


def fingerprint(snapshot):
    return hashlib.sha256(
        json.dumps(identity(snapshot), sort_keys=True).encode()
    ).hexdigest()


def observe(row, *, now=None):
    current = snapshot(row.device_id)
    memo = dict((row.alert_state or {}).get("lag_inventory") or {})
    if memo.get("baseline", {}).get("groups") and not current["groups"]:
        # Empty/unsupported aggregation tables cannot prove that all previously
        # observed aggregates disappeared. Preserve the accepted baseline.
        current["complete"] = False
    current["observed_at"] = time.time() if now is None else now
    if current["complete"] and current["groups"] and "baseline" not in memo:
        memo["baseline"] = current
    memo["current"] = current
    row.alert_state = {**(row.alert_state or {}), "lag_inventory": memo}
    return describe(row)


def describe(row):
    memo = (row.alert_state or {}).get("lag_inventory", {}) if row else {}
    baseline, current = memo.get("baseline"), memo.get("current")
    if not current or (not current["groups"] and not (baseline or {}).get("groups")):
        # An empty observation is no evidence that a device has no LAGs.
        return dict(status="unknown", changes=[])
    changes = []
    if baseline:
        for key in sorted(set(baseline["groups"]) | set(current["groups"])):
            before, after = baseline["groups"].get(key), current["groups"].get(key)
            old, new = (before or {}).get("members", {}), (after or {}).get(
                "members", {}
            )
            if before is None or after is None or set(old) != set(new):
                changes.append(
                    dict(
                        interface_id=int(key),
                        name=(after or before)["name"],
                        added=[new[mid] for mid in sorted(set(new) - set(old))],
                        removed=[old[mid] for mid in sorted(set(old) - set(new))],
                        created=before is None,
                        missing=after is None,
                    )
                )
    return dict(
        status=(
            "incomplete"
            if not current["complete"]
            else "changed" if changes else "normal"
        ),
        changes=changes if current["complete"] else [],
        observed_at=current["observed_at"],
        fingerprint=fingerprint(current),
        baseline_at=baseline.get("observed_at") if baseline else None,
    )


def acknowledge(row, expected):
    memo = dict((row.alert_state or {}).get("lag_inventory") or {})
    current = memo.get("current")
    if (
        not current
        or not current["complete"]
        or not isinstance(expected, str)
        or expected != fingerprint(current)
    ):
        raise ValueError(
            "LAG inventory changed or is incomplete; refresh before accepting"
        )
    memo["baseline"] = current
    row.alert_state = {**(row.alert_state or {}), "lag_inventory": memo}
    return describe(row)
