"""Validate persisted, endpoint-relative control points without changing callers' data."""
import math


def validate_link_routing(data):
    if "enabled" in data and type(data["enabled"]) is not bool:
        raise ValueError("enabled must be a boolean")
    route = data.get("manual_route")
    if route is None:
        return
    if not isinstance(route, dict) or route.get("mode") not in ("bezier", "segments"):
        raise ValueError("Invalid route mode")
    points = route.get("points")
    if not isinstance(points, list) or not 1 <= len(points) <= 16:
        raise ValueError("A route needs 1 to 16 control points")
    for point in points:
        if not isinstance(point, dict):
            raise ValueError("Invalid control point")
        for key, limit in (("weight", 5), ("distance", 100000)):
            value = point.get(key)
            if type(value) not in (float, int) or not math.isfinite(value) or abs(value) > limit:
                raise ValueError("Invalid control point coordinate")
