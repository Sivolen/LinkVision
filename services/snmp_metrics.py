"""Counter arithmetic is independent of SNMP transport and map geometry."""

import math


def integer(value):
    try:
        parsed = int(value)
        return parsed if parsed >= 0 else None
    except (ValueError, TypeError, OverflowError):
        return None


def delta(current, previous, bits, elapsed, speed):
    if (
        current is None
        or previous is None
        or not 0 <= current < 2**bits
        or not 0 <= previous < 2**bits
    ):
        return None
    possible = speed * elapsed / 8 if speed else None
    # An entire 32-bit wrap may have passed even if the new value is larger.
    if bits == 32 and (possible is None or possible >= 2**32):
        return None
    difference = current - previous
    if difference < 0:
        if possible is None:
            return None
        difference += 2**bits
    if possible is not None and difference > possible * 1.05:
        return None
    return difference


def process_sample(sample, previous, interval):
    speed = sample.get("speed_bps")
    admin, oper = sample.get("admin_status"), sample.get("oper_status")
    state = (
        "administratively_down"
        if admin == 2
        else {
            1: "up",
            2: "down",
            3: "testing",
            4: "unknown",
            5: "dormant",
            6: "not_present",
            7: "lower_layer_down",
        }.get(oper, "unknown")
    )
    metrics = dict(
        state=state,
        speed_bps=speed,
        admin_status=admin,
        oper_status=oper,
        rx_bps=None,
        tx_bps=None,
        rx_percent=None,
        tx_percent=None,
        utilization=None,
        in_errors=None,
        out_errors=None,
        in_discards=None,
        out_discards=None,
        rx_bytes=None,
        tx_bytes=None,
        elapsed_seconds=None,
    )
    if not previous:
        if state == "up":
            metrics["state"] = "initializing"
        return metrics
    elapsed = sample["time"] - previous["time"]
    if not math.isfinite(elapsed) or not 0 < elapsed <= interval * 3:
        return metrics
    reset = (
        sample.get("if_index") != previous.get("if_index")
        or speed != previous.get("speed_bps")
        or sample.get("discontinuity") != previous.get("discontinuity")
        or (
            sample.get("uptime") is not None
            and previous.get("uptime") is not None
            and sample["uptime"] < previous["uptime"]
        )
    )
    if reset:
        return metrics
    metrics["elapsed_seconds"] = elapsed
    for direction in ("rx", "tx"):
        bits = sample.get(direction + "_bits")
        if bits not in (32, 64) or bits != previous.get(direction + "_bits"):
            continue
        difference = delta(
            sample.get(direction + "_counter"),
            previous.get(direction + "_counter"),
            bits,
            elapsed,
            speed,
        )
        if difference is not None:
            metrics[direction + "_bytes"] = difference
            metrics[direction + "_bps"] = difference * 8 / elapsed
            if speed:
                metrics[direction + "_percent"] = (
                    metrics[direction + "_bps"] / speed * 100
                )
    percentages = [
        metrics[key] for key in ("rx_percent", "tx_percent") if metrics[key] is not None
    ]
    metrics["utilization"] = max(percentages) if percentages else None
    for field in ("in_errors", "out_errors", "in_discards", "out_discards"):
        current, old = sample.get(field), previous.get(field)
        # Error/discard counters may reset independently; avoid fabricated wrap spikes.
        if current is not None and old is not None and current >= old:
            metrics[field] = current - old
    return metrics
