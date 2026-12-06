"""Port reconciliation inside the existing reviewed topology transaction."""

import time
from models import SnmpInterfaceMonitor, SnmpLinkInterface, db
from services import link_service, snmp_configuration


def matching_interface(device_id, port, interfaces):
    candidates = [
        i for i in interfaces.values() if i.device_id == device_id and i.active
    ]
    names = [i for i in candidates if i.name == port]
    if names:
        return names[0] if len(names) == 1 else None
    descriptions = [i for i in candidates if i.description == port]
    return descriptions[0] if len(descriptions) == 1 else None


def prepare(
    source, target_id, observation, link, rebind, interfaces, bindings, checked
):
    if {link.source_device_id, link.target_device_id} != {source.id, target_id}:
        raise ValueError("Selected connection does not join these devices")
    local, remote = observation.get("local_port"), observation.get("remote_port")
    if not local or not remote or max(len(local), len(remote)) > 32:
        raise ValueError("Ports are missing or exceed the current link port length")
    ports = (local, remote) if link.source_device_id == source.id else (remote, local)
    planned = []
    for side, did, port in [
        ("source", link.source_device_id, ports[0]),
        ("target", link.target_device_id, ports[1]),
    ]:
        binding = bindings.get((link.id, side))
        if binding is None:
            continue
        old = interfaces.get(binding.interface_id)
        found = matching_interface(did, port, interfaces)
        if found and found.id == binding.interface_id:
            action = "keep"
        elif rebind:
            if found is None:
                raise ValueError(
                    "A detected interface is ambiguous or missing; refresh inventory or disable SNMP rebinding"
                )
            if binding.enabled and did not in checked:
                snmp_configuration.resolve(found.device)
                checked.add(did)
            action = "rebind"
        else:
            action = "detach"
        planned.append(
            dict(
                side=side,
                old_interface_id=binding.interface_id,
                old_name=old.name if old else "",
                enabled=binding.enabled,
                new_interface_id=found.id if found else None,
                new_name=found.name if found else None,
                action=action,
            )
        )
    before = dict(
        source_interface=link.source_interface,
        target_interface=link.target_interface,
        source_device_id=link.source_device_id,
        target_device_id=link.target_device_id,
    )
    after = dict(source_interface=ports[0], target_interface=ports[1])
    changed = (link.source_interface, link.target_interface) != ports or any(
        p["action"] != "keep" for p in planned
    )
    return dict(
        id=link.id, before=before, after=after, bindings=planned, changed=changed
    )


def apply(plan):
    if not plan["changed"]:
        return None
    link = link_service.update_link(plan["id"], commit=False, **plan["after"])
    for item in plan["bindings"]:
        if item["action"] == "keep":
            continue
        binding = db.session.get(SnmpLinkInterface, (link.id, item["side"]))
        if item["action"] == "detach":
            db.session.delete(binding)
        else:
            binding.interface_id = item["new_interface_id"]
            # Keep the user's enabled/disabled choice; no new consumers are invented.
            if db.session.get(SnmpInterfaceMonitor, binding.interface_id) is None:
                db.session.add(
                    SnmpInterfaceMonitor(
                        interface_id=binding.interface_id,
                        standalone=False,
                        next_poll=time.time(),
                    )
                )
    return link
