"""Standard LAG inventory and traffic derivation, scoped to one device."""

from services.snmp_metrics import integer, process_sample

AGGREGATE = "1.2.840.10006.300.43.1.1.1.1.5"
ATTACHED = "1.2.840.10006.300.43.1.2.1.1.13"
ACTOR_STATE = "1.2.840.10006.300.43.1.2.1.1.21"
STACK = "1.3.6.1.2.1.31.1.2.1.3"


def column(values, prefix):
    result = {}
    for oid, value in values.items():
        if oid.startswith(prefix + "."):
            index = oid[len(prefix) + 1 :]
            if index.isdigit() and integer(value) is not None:
                result[int(index)] = integer(value)
    return result


def attach_inventory(interfaces, values, complete):
    rows = {row["if_index"]: row for row in interfaces}
    aggregates = {index for index, row in rows.items() if row.get("if_type") == 161}
    aggregate_table = column(values, AGGREGATE)
    aggregates.update(
        index
        for index, value in aggregate_table.items()
        if value == 1 and index in rows
    )
    members = {index: set() for index in aggregates}
    sources = {index: set() for index in aggregates}
    for index in aggregates:
        if aggregate_table.get(index) == 1:
            sources[index].add("IEEE8023-LAG-MIB")
    attached = column(values, ATTACHED)
    for member, parent in attached.items():
        if parent in aggregates and member in rows and member not in aggregates:
            members[parent].add(member)
            sources[parent].add("IEEE8023-LAG-MIB")
    for oid, value in values.items():
        if not oid.startswith(STACK + ".") or integer(value) != 1:
            continue
        index = oid[len(STACK) + 1 :].split(".")
        if len(index) != 2 or not all(part.isdigit() for part in index):
            continue
        parent, member = map(int, index)
        if parent in aggregates and member in rows and rows[member].get("if_type") == 6:
            # IEEE attachment and IF-MIB stack must agree when both identify a parent.
            if attached.get(member, 0) not in (0, parent):
                continue
            members[parent].add(member)
            sources[parent].add("IF-MIB")
    parents = {}
    for parent, indices in members.items():
        for member in indices:
            parents.setdefault(member, set()).add(parent)
    ambiguous = {
        member
        for member, parents_for_member in parents.items()
        if len(parents_for_member) != 1
    }
    for parent, indices in members.items():
        group_ambiguous = bool(indices & ambiguous)
        indices.difference_update(ambiguous)
        rows[parent]["lag"] = dict(
            is_aggregate=True,
            member_if_indices=sorted(indices),
            sources=sorted(sources[parent]),
            membership_complete=complete
            and bool(sources[parent])
            and not group_ambiguous,
        )
    for member, parent_ids in parents.items():
        if member not in ambiguous:
            rows[member]["lag_parent_if_index"] = next(iter(parent_ids))
    for row in interfaces:
        row["lag_discovery_complete"] = complete
    return interfaces


def lacp_flags(value):
    if value is None:
        return None
    if isinstance(value, bytes):
        if len(value) != 1:
            return None
        value = value[0]
    elif isinstance(value, str):
        try:
            value = int(value, 16) if value.startswith("0x") else int(value)
        except ValueError:
            return None
    if not isinstance(value, int) or not 0 <= value <= 255:
        return None
    # SMI BITS numbering starts at the most significant bit of the octet.
    return dict(
        synchronized=bool(value & 0x10),
        collecting=bool(value & 0x08),
        distributing=bool(value & 0x04),
    )


def summarize(sample, previous, interval):
    members = sample.get("lag_members", {})
    previous_members = (previous or {}).get("lag_members", {})
    details = []
    active = []
    known = sample.get("lag_membership_complete", False) and bool(members)
    for member_id, current in members.items():
        metrics = process_sample(current, previous_members.get(member_id), interval)
        parent = current.get("attached_agg_index")
        flags = current.get("lacp_flags")
        attached = parent == sample["if_index"] if parent is not None else None
        forwarding = (
            metrics["oper_status"] == 1
            and metrics["admin_status"] == 1
            and attached is not False
            and (flags is None or (flags["collecting"] and flags["distributing"]))
        )
        unknown = metrics["oper_status"] is None or metrics["admin_status"] is None
        known = known and not unknown
        details.append(
            dict(
                id=int(member_id),
                name=current.get("name", ""),
                if_index=current["if_index"],
                state=metrics["state"],
                attached=attached,
                forwarding=forwarding,
                lacp=flags,
                speed_bps=current.get("speed_bps"),
                observed_at=current["time"],
            )
        )
        if forwarding:
            active.append(current)
    capacity = (
        sum(row["speed_bps"] for row in active)
        if known and all(row.get("speed_bps") for row in active)
        else None
    )
    degraded = any(not row["forwarding"] for row in details) if known else None
    return (
        dict(
            members=details,
            active_members=len(active) if known else None,
            total_members=len(details),
            effective_speed_bps=capacity,
            degraded=degraded,
            membership_known=known,
        ),
        active,
    )


def derive_metrics(sample, previous, interval):
    """Use exactly one source: aggregate counters or complete member measurements."""
    lag, active = summarize(sample, previous, interval)
    current = dict(sample)
    old = dict(previous) if previous else None
    current["speed_bps"] = sample.get("speed_override") or (
        lag["effective_speed_bps"]
        if lag["effective_speed_bps"] is not None
        else sample.get("speed_bps")
    )
    if old:
        old_lag, _ = summarize(old, None, interval)
        old["speed_bps"] = old.get("speed_override") or (
            old_lag["effective_speed_bps"]
            if old_lag["effective_speed_bps"] is not None
            else old.get("speed_bps")
        )
    metrics = process_sample(current, old, interval)
    metrics["source"] = "interface"
    metrics["reported_speed_bps"] = sample.get("speed_bps")
    own_counters = all(
        sample.get(direction + "_counter") is not None
        and (
            sample.get(direction + "_bits") == 64
            or (sample.get("speed_bps") and sample["speed_bps"] * interval / 8 < 2**32)
        )
        for direction in ("rx", "tx")
    )
    if not own_counters:
        old_members = (previous or {}).get("lag_members", {})
        unchanged = previous and set(old_members) == set(sample.get("lag_members", {}))
        # A topology change, reboot or counter discontinuity starts a fresh baseline.
        coherent = (
            unchanged
            and sample.get("discontinuity") == previous.get("discontinuity")
            and sample.get("uptime") is not None
            and previous.get("uptime") is not None
            and sample["uptime"] >= previous["uptime"]
            and sample["if_index"] == previous["if_index"]
        )
        if coherent:
            member_times = [row["time"] for row in sample["lag_members"].values()]
            coherent = bool(member_times) and max(member_times) - min(
                member_times
            ) <= max(1, interval * 0.25)
            for member_id, member in sample["lag_members"].items():
                prior = old_members[member_id]
                if (
                    member.get("attached_agg_index") != prior.get("attached_agg_index")
                    or member.get("lacp_flags") != prior.get("lacp_flags")
                    or member.get("oper_status") != prior.get("oper_status")
                    or member.get("attached_agg_index")
                    not in (None, sample["if_index"])
                ):
                    coherent = False
        member_metrics = (
            [
                process_sample(row, old_members.get(str(row["interface_id"])), interval)
                for row in sample.get("lag_members", {}).values()
            ]
            if coherent
            else []
        )
        metrics["source"] = "members"
        for field in (
            "rx_bps",
            "tx_bps",
            "rx_bytes",
            "tx_bytes",
            "in_errors",
            "out_errors",
            "in_discards",
            "out_discards",
        ):
            values = [row.get(field) for row in member_metrics]
            metrics[field] = (
                sum(values)
                if lag["membership_known"]
                and member_metrics
                and all(value is not None for value in values)
                else None
            )
        speed = current.get("speed_bps")
        for direction in ("rx", "tx"):
            value = metrics[direction + "_bps"]
            metrics[direction + "_percent"] = (
                value / speed * 100 if value is not None and speed else None
            )
        percentages = [
            metrics[key]
            for key in ("rx_percent", "tx_percent")
            if metrics[key] is not None
        ]
        metrics["utilization"] = max(percentages) if percentages else None
        if not lag["membership_known"] and metrics["state"] in {"up", "initializing"}:
            metrics["state"] = "unsupported"
    metrics["lag"] = lag
    if lag["degraded"] and metrics["state"] == "up":
        metrics["state"] = "degraded"
    return metrics
