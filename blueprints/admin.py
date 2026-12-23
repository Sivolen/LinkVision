import os
import shutil
import tempfile
from datetime import datetime
from flask import (
    Blueprint,
    render_template,
    request,
    redirect,
    url_for,
    flash,
    current_app,
    abort,
    send_file,
    jsonify,
)
from flask_babel import gettext as _
from flask_login import login_required, current_user
from models import Map, db
from services import (
    user_service,
    device_type_service,
    settings_service,
    map_service,
    quality_service,
)
from services.db.schema_service import validate_sqlite_database
from services.monitor import get_monitor_health
from services.security_service import rate_limiter
from services.snmp_messages import localize_error
from services.device_type_service import invalidate_types_cache
from utils.logger import admin_logger

admin_bp = Blueprint("admin", __name__, url_prefix="/admin")


@admin_bp.before_request
def check_admin():
    """Защитить весь /admin namespace без redirect-loop.

    Неавторизованный пользователь отправляется на login с исходным URL в
    параметре next. Авторизованный пользователь без admin-прав получает
    HTTP 403 вместо возврата на dashboard, который сам может перенаправить
    обратно в /admin/maps.
    """
    if not current_user.is_authenticated:
        next_url = request.full_path.rstrip("?")
        return redirect(url_for("auth.login", next=next_url))

    if not current_user.is_admin:
        abort(403)

    return None


@admin_bp.route("/monitor-health")
def monitor_health():
    health = get_monitor_health()
    current_interval = settings_service.get_monitor_settings()[1]
    if health["interval"] != current_interval:
        health["consecutive_overruns"] = 0
    response = jsonify(health)
    response.headers["Cache-Control"] = "no-store"
    return response


# ============================================================================
# Управление пользователями
# ============================================================================


@admin_bp.route("/users")
def users():
    all_users = user_service.get_all_users()
    return render_template("admin/users.html", users=all_users)


@admin_bp.route("/users/create", methods=["POST"])
def create_user():
    username = request.form.get("username")
    password = request.form.get("password")
    role = request.form.get("role")  # 'user', 'operator', 'admin'

    if not username or not password:
        flash(_("Имя пользователя и пароль обязательны"))
        return redirect(url_for("admin.users"))

    if user_service.get_user_by_username(username):
        flash(_("Пользователь с таким именем уже существует"))
        return redirect(url_for("admin.users"))

    try:
        user_service.create_user(username, password, role)
        flash(_("Пользователь создан"))
    except Exception as e:
        admin_logger.error(f"Error creating user: {e}")
        flash(_("Ошибка при создании пользователя"))
    return redirect(url_for("admin.users"))


@admin_bp.route("/users/delete/<int:id>", methods=["POST"])
def delete_user(id):
    user = user_service.get_user_by_id(id)
    if not user:
        flash(_("Пользователь не найден"))
        return redirect(url_for("admin.users"))

    if user.id == current_user.id:
        flash(_("Нельзя удалить самого себя"))
        return redirect(url_for("admin.users"))

    try:
        user_service.delete_user(id)
        flash(_("Пользователь удалён"))
    except Exception as e:
        admin_logger.error(f"Error deleting user: {e}")
        flash(_("Ошибка при удалении пользователя"))
    return redirect(url_for("admin.users"))


@admin_bp.route("/users/edit/<int:id>", methods=["GET", "POST"])
def edit_user(id):
    user = user_service.get_user_by_id(id)
    if not user:
        abort(404)

    if request.method == "POST":
        username = request.form.get("username")
        password = request.form.get("password")
        role = request.form.get("role")

        if not username:
            flash(_("Имя пользователя обязательно"))
            return redirect(url_for("admin.edit_user", id=id))

        # Проверка уникальности имени
        existing = user_service.get_user_by_username(username)
        if existing and existing.id != id:
            flash(_("Пользователь с таким именем уже существует"))
            return redirect(url_for("admin.edit_user", id=id))

        try:
            user_service.update_user(
                id, username=username, password=password, role=role
            )
            flash(_("Пользователь обновлён"))
            return redirect(url_for("admin.users"))
        except Exception as e:
            admin_logger.error(f"Error updating user: {e}")
            flash(_("Ошибка при обновлении пользователя"))

    # GET: показываем форму редактирования
    return render_template(
        "admin/users.html", edit_user=user, users=user_service.get_all_users()
    )


# ============================================================================
# Управление типами устройств
# ============================================================================


@admin_bp.route("/types")
def types():
    all_types = device_type_service.get_all_device_types()
    return render_template("admin/types.html", types=all_types)


@admin_bp.route("/types/create", methods=["POST"])
def create_type():
    name = request.form.get("name")
    width = request.form.get("width")
    height = request.form.get("height")
    icon = request.files.get("icon")

    if not name:
        flash(_("Название типа обязательно"))
        return redirect(url_for("admin.types"))

    try:
        device_type_service.create_device_type(name, width, height, icon)
        invalidate_types_cache()
        flash(_("Тип устройства создан"))
    except Exception as e:
        admin_logger.error(f"Error creating device type: {e}")
        flash(_("Ошибка при создании типа"))
    return redirect(url_for("admin.types"))


@admin_bp.route("/types/<int:id>/edit", methods=["GET", "POST"])
def edit_type(id):
    dtype = device_type_service.get_device_type_by_id(id)
    if not dtype:
        abort(404)

    if request.method == "POST":
        name = request.form.get("name")
        width = request.form.get("width")
        height = request.form.get("height")
        icon = request.files.get("icon")

        try:
            device_type_service.update_device_type(id, name, width, height, icon)
            invalidate_types_cache()
            flash(_("Тип устройства обновлён"))
            return redirect(url_for("admin.types"))
        except Exception as e:
            admin_logger.error(f"Error updating device type: {e}")
            flash(_("Ошибка при обновлении типа"))

    all_types = device_type_service.get_all_device_types()
    return render_template("admin/types.html", types=all_types, edit_type=dtype)


@admin_bp.route("/types/<int:id>/delete", methods=["POST"])
def delete_type(id):
    try:
        device_type_service.delete_device_type(id)
        invalidate_types_cache()
        flash(_("Тип устройства удалён"))
    except Exception as e:
        admin_logger.error(f"Error deleting device type: {e}")
        flash(_("Ошибка при удалении типа"))
    return redirect(url_for("admin.types"))


# ============================================================================
# Настройки
# ============================================================================


@admin_bp.get("/monitoring/snmp")
def snmp_settings():
    # Administrator access is enforced by the existing blueprint guard.
    return render_template("admin/snmp_settings.html")


@admin_bp.route("/monitoring/settings", methods=["GET", "POST"])
def monitoring_settings():
    if request.method == "POST":
        ping_count = request.form.get("ping_count")
        ping_interval = request.form.get("ping_interval")
        ping_timeout = request.form.get("ping_timeout")
        history_retention_days = request.form.get("history_retention_days")
        monitor_max_workers = request.form.get("monitor_max_workers")
        try:
            settings_service.update_ping_settings(
                ping_count,
                ping_interval,
                ping_timeout,
                history_retention_days,
                monitor_max_workers,
            )
            flash(_("Настройки сохранены"), "success")
        except Exception as e:
            admin_logger.error(f"Error updating monitoring settings: {e}")
            flash(_("Ошибка при сохранении настроек"), "error")
        return redirect(url_for("admin.monitoring_settings"))

    values = settings_service.get_monitor_settings()
    return render_template(
        "admin/monitoring_settings.html",
        count=values[0],
        interval=values[1],
        timeout=values[2],
        history_retention_days=values[3],
        monitor_max_workers=values[4],
        probe=get_monitor_health()["probe"],
    )


@admin_bp.route("/monitoring/quality-profiles")
def quality_profiles():
    return render_template(
        "admin/quality_profiles.html",
        quality_profiles=quality_service.get_all_quality_profiles(),
    )


@admin_bp.route("/settings", methods=["GET", "POST"])
def settings():
    # Информация о БД
    db_path = current_app.config["SQLALCHEMY_DATABASE_URI"].replace("sqlite:///", "")
    if not db_path.startswith("/"):
        db_path = os.path.join(current_app.root_path, db_path)

    if os.path.exists(db_path):
        db_size = os.path.getsize(db_path)
        db_mtime = datetime.fromtimestamp(os.path.getmtime(db_path))
    else:
        db_size = 0
        db_mtime = None

    if request.method == "POST":
        if "restore_backup" in request.form:
            return restore_backup_action()
        if "reset_rate_limit" in request.form:
            rate_limiter.reset_all()
            flash(_("Счётчики rate limit успешно сброшены"), "success")
            return redirect(url_for("admin.settings"))

    return render_template(
        "admin/settings.html",
        db_size=db_size,
        db_mtime=db_mtime,
    )


# ============================================================================
# Профили качества (пороги ICMP-мониторинга)
# ============================================================================

_QUALITY_THRESHOLD_FIELDS = (
    "loss_degraded_percent",
    "loss_bad_percent",
    "latency_degraded_ms",
    "latency_bad_ms",
    "jitter_degraded_ms",
    "jitter_bad_ms",
)


def _parse_threshold_fields(form) -> dict:
    """
    Разобрать 6 полей порогов из формы в float. Бросает ValueError с понятным
    сообщением, если что-то не число — чтобы не падать с трассировкой на
    простой опечатке в поле формы.
    """
    result = {}
    for field in _QUALITY_THRESHOLD_FIELDS:
        raw = form.get(field)
        try:
            result[field] = float(raw)
        except (TypeError, ValueError):
            raise ValueError(f"Поле «{field}» должно быть числом")
    return result


@admin_bp.route("/quality-profiles", methods=["POST"])
def create_quality_profile():
    try:
        thresholds = _parse_threshold_fields(request.form)
        quality_service.create_quality_profile(request.form.get("name", ""), thresholds)
        flash(_("Профиль качества создан"), "success")
    except ValueError as e:
        flash(localize_error(str(e)), "error")
    return redirect(url_for("admin.quality_profiles"))


@admin_bp.route("/quality-profiles/<int:profile_id>", methods=["POST"])
def update_quality_profile(profile_id):
    try:
        thresholds = _parse_threshold_fields(request.form)
        quality_service.update_quality_profile(
            profile_id, request.form.get("name"), thresholds
        )
        flash(_("Профиль качества сохранён"), "success")
    except ValueError as e:
        flash(localize_error(str(e)), "error")
    return redirect(url_for("admin.quality_profiles"))


@admin_bp.route("/quality-profiles/<int:profile_id>/default", methods=["POST"])
def set_default_quality_profile(profile_id):
    try:
        quality_service.set_default_quality_profile(profile_id)
        flash(_("Профиль назначен профилем по умолчанию"), "success")
    except ValueError as e:
        flash(localize_error(str(e)), "error")
    return redirect(url_for("admin.quality_profiles"))


@admin_bp.route("/quality-profiles/<int:profile_id>/delete", methods=["POST"])
def delete_quality_profile(profile_id):
    try:
        quality_service.delete_quality_profile(profile_id)
        flash(
            _(
                "Профиль удалён, затронутые устройства переведены на профиль по умолчанию"
            ),
            "success",
        )
    except ValueError as e:
        flash(localize_error(str(e)), "error")
    return redirect(url_for("admin.quality_profiles"))


# ============================================================================
# Управление картами
# ============================================================================


@admin_bp.route("/maps")
def maps_list():
    all_maps = Map.query.order_by(Map.id.asc()).all()
    has_unowned_maps = any(map_obj.owner is None for map_obj in all_maps)
    owners_by_id = {
        map_obj.owner_id: map_obj.owner
        for map_obj in all_maps
        if map_obj.owner is not None
    }
    owners = sorted(owners_by_id.values(), key=lambda owner: owner.username.lower())
    return render_template(
        "admin/maps.html",
        maps=all_maps,
        owners=owners,
        has_unowned_maps=has_unowned_maps,
    )


@admin_bp.route("/maps/rename/<int:id>", methods=["POST"])
def rename_map(id):
    map_obj = Map.query.get_or_404(id)
    name = (request.form.get("name") or "").strip()
    if not name:
        flash(_("Название карты обязательно"))
        return redirect(url_for("admin.maps_list"))
    if len(name) > 128:
        flash(_("Название карты не должно превышать 128 символов"))
        return redirect(url_for("admin.maps_list"))
    try:
        map_obj.name = name
        db.session.commit()
        map_service.invalidate_all_sidebar_caches()
        admin_logger.info(f"Map renamed: ID={map_obj.id}, name={name}")
        flash(_("Название карты обновлено"))
    except Exception as e:
        db.session.rollback()
        admin_logger.error(f"Error renaming map: {e}")
        flash(_("Ошибка при переименовании карты"))
    return redirect(url_for("admin.maps_list"))


@admin_bp.route("/maps/delete/<int:id>", methods=["POST"])
def delete_map(id):
    try:
        map_service.delete_map_and_cleanup(id, current_app)
        admin_logger.info(f"Map deleted: ID={id}")
        flash(_("Карта удалена"))
    except Exception as e:
        admin_logger.error(f"Error deleting map: {e}")
        flash(_("Ошибка при удалении карты"))
    return redirect(url_for("admin.maps_list"))


# ============================================================================
# Вспомогательная функция для восстановления БД
# ============================================================================
def _validate_sqlite_backup(backup_path):
    """Validate an uploaded SQLite backup without changing the live database."""
    result = validate_sqlite_database(
        backup_path,
        db.metadata,
        expected_version=current_app.config.get("DB_SCHEMA_VERSION"),
    )
    if result.valid:
        return True, None

    details = localize_error(result.message) or _(
        "Структура базы данных несовместима с текущей версией."
    )
    return False, _(
        "Резервная копия отклонена. {details} Текущая база данных не изменена."
    ).format(details=details)


def restore_backup_action():
    if "backup_file" not in request.files:
        flash(_("Файл не выбран"))
        return redirect(url_for("admin.settings"))

    file = request.files["backup_file"]
    if file.filename == "":
        flash(_("Пустой файл"))
        return redirect(url_for("admin.settings"))

    if not file.filename.lower().endswith(".db"):
        flash(_("Допустимы только файлы .db"))
        return redirect(url_for("admin.settings"))

    db_uri = current_app.config["SQLALCHEMY_DATABASE_URI"]
    if not db_uri.startswith("sqlite:///"):
        flash(_("Восстановление файла .db доступно только для SQLite."))
        return redirect(url_for("admin.settings"))

    db_path = db_uri.replace("sqlite:///", "", 1)
    if not os.path.isabs(db_path):
        db_path = os.path.join(current_app.root_path, db_path)
    os.makedirs(os.path.dirname(db_path), exist_ok=True)

    temp_path = None
    try:
        # Сначала сохраняем загруженный файл во временный путь. Рабочая БД
        # вообще не трогается, пока файл не прошёл все проверки.
        fd, temp_path = tempfile.mkstemp(
            prefix="linkvision_restore_", suffix=".db", dir=os.path.dirname(db_path)
        )
        os.close(fd)
        file.save(temp_path)

        valid, error_message = _validate_sqlite_backup(temp_path)
        if not valid:
            admin_logger.warning(
                f"Rejected incompatible database backup: {file.filename}"
            )
            flash(error_message, "error")
            return redirect(url_for("admin.settings"))

        backup_path = db_path + ".bak"
        if os.path.exists(db_path):
            shutil.copy2(db_path, backup_path)

        # Закрываем старые SQLite-соединения до замены файла. После os.replace
        # SQLAlchemy получит новое соединение уже к восстановленной БД.
        db.session.remove()
        db.engine.dispose()
        os.replace(temp_path, db_path)
        temp_path = None
        db.engine.dispose()

        # Последняя проверка уже установленной БД. Если файл оказался
        # непригоден после замены, немедленно откатываемся к .bak.
        installed = validate_sqlite_database(
            db_path,
            db.metadata,
            expected_version=current_app.config.get("DB_SCHEMA_VERSION"),
        )
        if not installed.valid:
            db.session.remove()
            db.engine.dispose()
            if os.path.exists(backup_path):
                os.replace(backup_path, db_path)
                backup_path = None
            raise RuntimeError(
                f"Installed database failed validation: {installed.message}"
            )

        admin_logger.info(
            "Database restored from uploaded file after schema validation"
        )
        flash(
            _(
                "База данных успешно восстановлена. Резервная копия предыдущей БД сохранена как .bak."
            ),
            "success",
        )
    except Exception as e:
        admin_logger.error(f"Error restoring database: {e}", exc_info=True)
        flash(
            _(
                "Ошибка при восстановлении базы данных. Текущая база данных не изменена."
            ),
            "error",
        )
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass

    return redirect(url_for("admin.settings"))


@admin_bp.route("/backups/download")
@login_required
def download_backup():
    db_path = current_app.config["SQLALCHEMY_DATABASE_URI"].replace("sqlite:///", "")
    if not db_path.startswith("/"):
        db_path = os.path.join(current_app.root_path, db_path)

    if not os.path.exists(db_path):
        abort(404)

    admin_logger.info("Backup downloaded")
    return send_file(db_path, as_attachment=True, download_name="webnetmap_backup.db")
