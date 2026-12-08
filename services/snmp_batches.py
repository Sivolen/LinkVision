"""Map-level progress over the existing durable, selective discovery queue."""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import tuple_
from sqlalchemy.orm import selectinload

from models import (
    Device,
    Map,
    SnmpConfiguration,
    SnmpDiscovery,
    SnmpDiscoveryBatch,
    SnmpDiscoveryBatchItem,
    db,
)
from services import snmp_configuration, snmp_discovery, snmp_jobs
from services.notifications import notify_snmp_discovery_batch_updated
from services.snmp_messages import MESSAGES

ACTIVE = {"queued", "running"}


def entries(batch, migrate=False):
    rows = {
        row.device_id: row
        for row in SnmpDiscoveryBatchItem.query.filter_by(batch_id=batch.id).all()
    }
    if migrate and batch.device_tokens:
        for key, token in batch.device_tokens.items():
            did = int(key)
            if did not in rows:
                row = SnmpDiscoveryBatchItem(
                    batch=batch,
                    device_id=did,
                    token=token,
                    result=(batch.outcomes or {}).get(key),
                )
                db.session.add(row)
                rows[did] = row
        batch.device_tokens = {}
        batch.outcomes = {}
        db.session.flush()
    return rows


def freeze_finished(batch, value):
    if value["status"] in ACTIVE:
        return
    batch.status = value["status"]
    rows = entries(batch, migrate=True)
    for row in value["items"]:
        if rows[row["device_id"]].result is None:
            result = {
                key: row.get(key, 0)
                for key in (
                    "status",
                    "neighbors",
                    "new_links",
                    "new_devices",
                    "discrepancies",
                    "unconfirmed",
                )
            }
            if row.get("error"):
                result["error"] = row["error"]
            rows[row["device_id"]].result = result
    batch.updated_at = datetime.now()


def outcome(job, source=None):
    state = job.status if job else "deleted"
    result = dict(
        status=state, neighbors=0, new_links=0, new_devices=0, discrepancies=0
    )
    if job and state == "failed":
        result["error"] = (
            job.error if job.error in MESSAGES
            else "Discovery failed; check SNMP access and protocol support"
        )
    if job and state == "complete" and source:
        neighbors = snmp_discovery.match_topology(
            source,
            (job.results or {}).get("neighbors", []),
            (job.results or {}).get("ignored_keys", []),
            (job.results or {}).get("created_devices", {}),
        )
        visible = [row for row in neighbors if not row["ignored"]]
        related = {lid for neighbor in neighbors for lid in neighbor["related_link_ids"]}
        result.update(
            neighbors=len(visible),
            new_links=sum(
                row["status"] == "new_link" and not row["related_link_ids"]
                for row in visible
            ),
            new_devices=sum(row["status"] == "new_device" for row in visible),
            discrepancies=sum(
                bool(row["related_link_ids"]) and not row["link_ids"] for row in visible
            ),
            unconfirmed=sum(
                link["id"] not in related
                for link in snmp_discovery.unconfirmed_links(source, neighbors)
            ),
        )
    return result


def snapshot(batch):
    rows = entries(batch)
    tokens = {
        **(batch.device_tokens or {}),
        **{str(did): row.token for did, row in rows.items()},
    }
    saved_results = {
        **(batch.outcomes or {}),
        **{str(did): row.result for did, row in rows.items() if row.result is not None},
    }
    ids = [int(i) for i in tokens]
    jobs = {
        row.device_id: row
        for row in SnmpDiscovery.query.filter(SnmpDiscovery.device_id.in_(ids)).all()
    }
    devices = {
        row.id: row
        for row in Device.query.filter(
            Device.map_id == batch.map_id, Device.id.in_(ids)
        ).all()
    }
    items = []
    for key, token in tokens.items():
        did = int(key)
        saved = saved_results.get(key)
        job = jobs.get(did)
        if saved:
            value = dict(saved)
        elif did not in devices or not job:
            value = outcome(None)
        elif job.token != token:
            value = dict(
                status="superseded",
                neighbors=0,
                new_links=0,
                new_devices=0,
                discrepancies=0,
            )
        else:
            # Finished results normally come from the worker's saved outcome. If it
            # stopped between commits, recover counts when the user requests progress.
            value = (
                outcome(job, devices[did])
                if job.status not in ACTIVE
                else dict(status=job.status)
            )
        items.append(
            dict(
                value,
                device_id=did,
                name=devices[did].name if did in devices else "",
                available=did in devices,
            )
        )
    pending = sum(item["status"] in ACTIVE for item in items)
    status = (
        "cancelled"
        if batch.status == "cancelled"
        or (items and all(item["status"] == "cancelled" for item in items))
        else (
            (
                "running"
                if any(item["status"] == "running" for item in items) or saved_results
                else "queued"
            )
            if pending
            else "complete"
        )
    )
    return dict(
        id=batch.id,
        map_id=batch.map_id,
        status=status,
        total=len(items),
        processed=sum(item["status"] not in ACTIVE | {"cancelled"} for item in items),
        success=sum(item["status"] == "complete" for item in items),
        failed=sum(item["status"] == "failed" for item in items),
        cancelled=sum(item["status"] == "cancelled" for item in items),
        pending=pending,
        neighbors=sum(item.get("neighbors", 0) for item in items),
        new_links=sum(item.get("new_links", 0) for item in items),
        new_devices=sum(item.get("new_devices", 0) for item in items),
        discrepancies=sum(item.get("discrepancies", 0) for item in items),
        unconfirmed=sum(item.get("unconfirmed", 0) for item in items),
        skipped=batch.skipped or [],
        items=items,
        created_at=batch.created_at.isoformat(),
    )


def start(map_id, owner_id, device_ids=None):
    """Reserve a finite set of map devices, never follow neighbors recursively."""
    try:
        Map.query.filter_by(id=map_id).update(
            {Map.id: Map.id}, synchronize_session=False
        )
        db.session.expire_all()
        map_obj = db.session.get(Map, map_id)
        if not map_obj or map_obj.is_locked:
            raise ValueError("Map is locked")
        for existing in SnmpDiscoveryBatch.query.filter(
            SnmpDiscoveryBatch.map_id == map_id, SnmpDiscoveryBatch.status.in_(ACTIVE)
        ).all():
            value = snapshot(existing)
            if value["status"] in ACTIVE:
                raise ValueError("A discovery batch is already running on this map")
            freeze_finished(existing, value)
        query = Device.query.filter_by(map_id=map_id).options(selectinload(Device.ips))
        if device_ids is not None:
            query = query.filter(Device.id.in_(device_ids))
        devices = query.order_by(Device.id).limit(2001).all()
        if len(devices) > 2000 or not devices:
            raise ValueError("Choose between 1 and 2000 map devices")
        if device_ids is not None and {row.id for row in devices} != set(device_ids):
            raise ValueError("A selected device belongs to another map")
        global_profile = snmp_configuration.profile()
        profiles = {
            row.device_id: row
            for row in SnmpConfiguration.query.filter(
                SnmpConfiguration.device_id.in_([d.id for d in devices])
            ).all()
        }
        existing_jobs = {
            row.device_id: row
            for row in SnmpDiscovery.query.filter(
                SnmpDiscovery.device_id.in_([d.id for d in devices])
            ).all()
        }
        tokens, skipped = {}, []
        for device in devices:
            try:
                snmp_configuration.resolve(
                    device,
                    global_row=global_profile,
                    individual_row=profiles.get(device.id),
                )
                tokens[str(device.id)] = snmp_jobs.reserve(
                    device.id,
                    priority=0,
                    map_id=map_id,
                    existing_row=existing_jobs.get(device.id),
                )
            except ValueError as exc:
                # Only expose known public diagnostics, never exception details.
                message = str(exc)
                skipped.append(
                    dict(
                        device_id=device.id,
                        name=device.name,
                        reason="disabled_unconfigured_or_busy",
                        error=message if message in MESSAGES else "Invalid SNMP configuration",
                    )
                )
        batch = SnmpDiscoveryBatch(
            id=str(uuid4()),
            map_id=map_id,
            owner_id=owner_id,
            status="queued" if tokens else "complete",
            device_tokens={},
            outcomes={},
            skipped=skipped,
        )
        db.session.add(batch)
        db.session.add_all(
            [
                SnmpDiscoveryBatchItem(
                    batch_id=batch.id, device_id=int(key), token=token, result=None
                )
                for key, token in tokens.items()
            ]
        )
        db.session.commit()
        return batch
    except Exception:
        db.session.rollback()
        raise


def record_outcome(device_id, token, map_id):
    if map_id is None:
        device = db.session.get(Device, device_id)
        map_id = device.map_id if device else None
    if map_id is None:
        return
    Map.query.filter_by(id=map_id).update({Map.id: Map.id}, synchronize_session=False)
    db.session.expire_all()
    for batch in SnmpDiscoveryBatch.query.filter(
        SnmpDiscoveryBatch.map_id == map_id, SnmpDiscoveryBatch.status.in_(ACTIVE)
    ).all():
        if batch.device_tokens:
            entries(batch, migrate=True)
        item = db.session.get(SnmpDiscoveryBatchItem, (batch.id, device_id))
        if not item or item.token != token:
            continue
        job = db.session.get(SnmpDiscovery, device_id)
        if job and (job.token != token or job.status in ACTIVE):
            continue
        source = db.session.get(Device, device_id)
        if source and source.map_id != map_id:
            source = None
        if item.result is None:
            item.result = outcome(job, source)
        db.session.flush()
        batch.updated_at = datetime.now()
        batch.status = (
            "complete"
            if SnmpDiscoveryBatchItem.query.filter_by(batch_id=batch.id)
            .filter(SnmpDiscoveryBatchItem.result.is_(None))
            .count()
            == 0
            else "running"
        )

        batch_id = batch.id
        final = batch.status == "complete"
        db.session.commit()
        notify_snmp_discovery_batch_updated(map_id, batch_id, force=final)
        return
    db.session.commit()


def cancel(batch):
    Map.query.filter_by(id=batch.map_id).update(
        {Map.id: Map.id}, synchronize_session=False
    )
    db.session.expire_all()
    batch = db.session.get(SnmpDiscoveryBatch, batch.id)
    if snapshot(batch)["status"] not in ACTIVE:
        db.session.commit()
        return batch
    pairs = [
        (row.device_id, row.token) for row in entries(batch, migrate=True).values()
    ]
    for offset in range(0, len(pairs), 400):
        SnmpDiscovery.query.filter(
            tuple_(SnmpDiscovery.device_id, SnmpDiscovery.token).in_(
                pairs[offset : offset + 400]
            ),
            SnmpDiscovery.status.in_(ACTIVE),
        ).update(
            dict(status="cancelled", updated_at=datetime.now()),
            synchronize_session=False,
        )
    batch.status, batch.updated_at = "cancelled", datetime.now()
    db.session.flush()
    db.session.expire_all()
    freeze_finished(batch, snapshot(batch))
    db.session.commit()
    return batch
