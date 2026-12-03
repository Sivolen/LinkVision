"""Saved display bookmarks. Never mutate topology or personal layer preferences."""
import math
from datetime import datetime
from flask import Blueprint, jsonify, request
from flask_login import login_required, current_user
from sqlalchemy import or_
from models import db, Map, MapView, UserMapViewDefault, MapLayer
from services.permissions import can_view_map, can_edit_map
from services.notifications import notify_views_updated

views_bp = Blueprint('views', __name__)


def readable(view):
    return view and (view.is_shared or view.owner_id == current_user.id)


def writable(view, map_editable=None):
    if not view.is_shared:
        return view.owner_id == current_user.id
    return can_edit_map(view.map_id) if map_editable is None else map_editable


def payload(view, map_editable=None):
    if map_editable is None:
        map_editable = can_edit_map(view.map_id)
    return {**{key: getattr(view, key) for key in ('id', 'map_id', 'owner_id', 'name', 'zoom', 'pan_x', 'pan_y', 'visible_layer_ids', 'is_shared')},
            'created_at': view.created_at.isoformat(), 'updated_at': view.updated_at.isoformat(),
            'can_edit': writable(view, map_editable), 'can_share': map_editable and (view.owner_id == current_user.id or view.is_shared)}


def layer_ids(map_id):
    return {row.id for row in db.session.query(MapLayer.id).filter_by(map_id=map_id)}


def accessible_map(map_id):
    return db.session.get(Map, map_id) is not None and can_view_map(map_id)


def validated(data, map_id, existing=None):
    if not isinstance(data, dict):
        raise ValueError('Expected JSON object')
    allowed = {'name', 'zoom', 'pan_x', 'pan_y', 'visible_layer_ids', 'is_shared'}
    if set(data) - allowed:
        raise ValueError('Unknown view parameter')
    values = {}
    for key in allowed:
        if key in data:
            value = data[key]
        elif existing:
            value = getattr(existing, key)
        elif key == 'is_shared':
            value = False
        else:
            raise ValueError('Missing view parameter')
        if key == 'name':
            if not isinstance(value, str) or not value.strip() or len(value.strip()) > 80:
                raise ValueError('Invalid view name')
            value = value.strip()
        elif key == 'is_shared':
            if type(value) is not bool:
                raise ValueError('Invalid access type')
        elif key == 'visible_layer_ids':
            known = layer_ids(map_id)
            if not isinstance(value, list) or len(value) > 10000 or any(type(i) is not int or i <= 0 for i in value):
                raise ValueError('Invalid layer IDs')
            if key in data and not set(value) <= known:
                raise ValueError('Layer belongs to another map or no longer exists')
            value = sorted(set(value) & known)
        else:
            if type(value) not in (int, float) or abs(value) > 1e9 or not math.isfinite(value) or (key == 'zoom' and not .1 <= value <= 5):
                raise ValueError('Invalid viewport')
        values[key] = value
    return values


@views_bp.route('/map/<int:map_id>/views', methods=['GET', 'POST'])
@login_required
def collection(map_id):
    if not accessible_map(map_id):
        return jsonify(error='Access denied'), 403
    if request.method == 'GET':
        views = MapView.query.filter(MapView.map_id == map_id, or_(MapView.is_shared.is_(True), MapView.owner_id == current_user.id)).order_by(MapView.name, MapView.id).all()
        default = db.session.get(UserMapViewDefault, (current_user.id, map_id))
        default_id = default.view_id if default and any(v.id == default.view_id for v in views) else None
        map_editable = can_edit_map(map_id)
        return jsonify(views=[payload(v, map_editable) for v in views], default_view_id=default_id, can_share=map_editable)
    try:
        values = validated(request.get_json(silent=True), map_id)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    if values['is_shared'] and not can_edit_map(map_id):
        return jsonify(error='Access denied'), 403
    view = MapView(map_id=map_id, owner_id=current_user.id, **values)
    db.session.add(view)
    db.session.commit()
    if view.is_shared:
        notify_views_updated(map_id, view.id)
    return jsonify(payload(view)), 201


@views_bp.route('/map/<int:map_id>/views/<int:view_id>', methods=['GET', 'PUT', 'DELETE'])
@login_required
def item(map_id, view_id):
    if not accessible_map(map_id):
        return jsonify(error='Access denied'), 403
    view = MapView.query.filter_by(id=view_id, map_id=map_id).first()
    if not readable(view):
        return jsonify(error='View not found'), 404
    if request.method == 'GET':
        return jsonify(payload(view))
    if not writable(view):
        return jsonify(error='Access denied'), 403
    was_shared = view.is_shared
    if request.method == 'DELETE':
        db.session.delete(view)
        db.session.commit()
        if was_shared:
            notify_views_updated(map_id, view_id)
        return jsonify(ok=True)
    try:
        values = validated(request.get_json(silent=True), map_id, view)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    if values['is_shared'] != view.is_shared and not can_edit_map(map_id):
        return jsonify(error='Access denied'), 403
    for key, value in values.items():
        setattr(view, key, value)
    view.updated_at = datetime.now()
    if was_shared and not view.is_shared:
        UserMapViewDefault.query.filter(UserMapViewDefault.view_id == view_id, UserMapViewDefault.user_id != view.owner_id).delete(synchronize_session=False)
    db.session.commit()
    if was_shared or view.is_shared:
        notify_views_updated(map_id, view_id)
    return jsonify(payload(view))


@views_bp.route('/map/<int:map_id>/views/default', methods=['PUT', 'DELETE'])
@login_required
def default_view(map_id):
    if not accessible_map(map_id):
        return jsonify(error='Access denied'), 403
    default = db.session.get(UserMapViewDefault, (current_user.id, map_id))
    if request.method == 'DELETE':
        if default:
            db.session.delete(default)
    else:
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or type(data.get('view_id')) is not int:
            return jsonify(error='Invalid view ID'), 400
        view = MapView.query.filter_by(id=data['view_id'], map_id=map_id).first()
        if not readable(view):
            return jsonify(error='View not found'), 404
        if not default:
            default = UserMapViewDefault(user_id=current_user.id, map_id=map_id)
            db.session.add(default)
        default.view_id = view.id
    db.session.commit()
    return jsonify(ok=True)
