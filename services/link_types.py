"""Link appearance presets shared by map editing and automatic discovery."""

LINK_TYPE_PRESETS = {
    "10m": dict(speed_bps=10_000_000, line_color="#9ca3af", line_width=2, line_style="solid"),
    "100m": dict(speed_bps=100_000_000, line_color="#d1d5db", line_width=2, line_style="solid"),
    "1G": dict(speed_bps=1_000_000_000, line_color="#3b82f6", line_width=3, line_style="solid"),
    "2.5G": dict(speed_bps=2_500_000_000, line_color="#0ea5e9", line_width=3, line_style="solid"),
    "5G": dict(speed_bps=5_000_000_000, line_color="#0284c7", line_width=4, line_style="solid"),
    "10G": dict(speed_bps=10_000_000_000, line_color="#2563eb", line_width=4, line_style="solid"),
    "25G": dict(speed_bps=25_000_000_000, line_color="#4f46e5", line_width=5, line_style="solid"),
    "40G": dict(speed_bps=40_000_000_000, line_color="#6366f1", line_width=5, line_style="solid"),
    "50G": dict(speed_bps=50_000_000_000, line_color="#0d9488", line_width=6, line_style="solid"),
    "100G": dict(speed_bps=100_000_000_000, line_color="#6b7280", line_width=6, line_style="solid"),
    "200G": dict(speed_bps=200_000_000_000, line_color="#7c3aed", line_width=7, line_style="solid"),
    "400G": dict(speed_bps=400_000_000_000, line_color="#8b5cf6", line_width=8, line_style="solid"),
    "800G": dict(speed_bps=800_000_000_000, line_color="#be185d", line_width=9, line_style="solid"),
    "vlan": dict(line_color="#94a3b8", line_width=2, line_style="dashed"),
    "radio": dict(line_color="#84cc16", line_width=2, line_style="dotted"),
    "tunnel": dict(line_color="#06b6d4", line_width=2, line_style="dashed"),
}

SPEED_LINK_TYPES = {
    preset["speed_bps"]: name
    for name, preset in LINK_TYPE_PRESETS.items()
    if "speed_bps" in preset
}


def link_preset_for_speed(speed_bps):
    """Use only an exact capacity preset; never round to another link type."""
    link_type = SPEED_LINK_TYPES.get(speed_bps)
    if not link_type:
        return {}
    return {
        "link_type": link_type,
        **{key: value for key, value in LINK_TYPE_PRESETS[link_type].items()
           if key != "speed_bps"},
    }
