import hashlib
import os
from datetime import timedelta

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
INSTANCE_DIR = os.path.join(BASE_DIR, "instance")


_BUILD_ID_FILES = (
    "static/js/bootstrap.bundle.min.js",
    "static/js/cytoscape.min.js",
    "static/js/socket.io.js",
    "static/js/dist/common.min.js",
    "static/js/dist/base.min.js",
    "static/js/dist/map.min.js",
    "static/js/dist/layout-worker.min.js",
    "static/js/dist/layout-elk.min.js",
    "static/js/dist/modal.min.js",
    "static/js/dist/snmp.min.js",
    "static/js/dist/network-discovery.min.js",
    "static/css/bootstrap.min.css",
    "static/css/all.min.css",
    "static/css/style.css",
)


def _compute_build_id():
    """Короткий хеш содержимого собранных JS/CSS (8 hex-символов)."""
    digest = hashlib.sha1()
    for rel in _BUILD_ID_FILES:
        try:
            with open(os.path.join(BASE_DIR, *rel.split("/")), "rb") as fh:
                digest.update(fh.read())
        except OSError:
            digest.update(b"-")
    return digest.hexdigest()[:8]


class Config:
    BASE_DIR = BASE_DIR

    SECRET_KEY = os.environ.get("SECRET_KEY") or "dev-secret-key-change-me"

    SESSION_REFRESH_EACH_REQUEST = True
    PERMANENT_SESSION_LIFETIME = timedelta(days=30)
    REMEMBER_COOKIE_DURATION = timedelta(days=30)
    REMEMBER_COOKIE_HTTPONLY = True
    REMEMBER_COOKIE_SAMESITE = "Lax"
    SESSION_COOKIE_SAMESITE = "Lax"
    SESSION_COOKIE_HTTPONLY = True
    WTF_CSRF_TIME_LIMIT = None

    # Поддержка PostgreSQL через DATABASE_URL
    if os.environ.get("DATABASE_URL"):
        SQLALCHEMY_DATABASE_URI = os.environ.get("DATABASE_URL")
    else:
        SQLALCHEMY_DATABASE_URI = f'sqlite:///{os.path.join(BASE_DIR, "webnetmap.db")}'

    SQLALCHEMY_TRACK_MODIFICATIONS = False
    REDIS_URL = os.environ.get("REDIS_URL")
    SQLALCHEMY_TIMEZONE = True
    SESSION_COOKIE_SECURE = os.environ.get("SESSION_COOKIE_SECURE", "False") == "True"
    REMEMBER_COOKIE_SECURE = SESSION_COOKIE_SECURE
    DEBUG = os.environ.get("FLASK_DEBUG", "False") == "True"

    if os.environ.get("BEHIND_PROXY") == "True":
        USE_X_FORWARDED_HOST = True
        USE_X_FORWARDED_PORT = True

    UPLOAD_FOLDER = os.path.join(BASE_DIR, "static", "uploads", "icons")
    MAX_CONTENT_LENGTH = 16 * 1024 * 1024

    # ─── i18n (Flask-Babel) ──────────────────────────────────────────────────
    # msgid'ы в коде — на русском, поэтому отдельный каталог для ru не заводим:
    # при отсутствии перевода Babel показывает сам msgid, т.е. русский текст.
    # Переводим только в en. Каталоги лежат в translations/<lang>/LC_MESSAGES/.
    LANGUAGES = {
        "ru": "Русский",
        "en": "English",
    }
    BABEL_DEFAULT_LOCALE = "ru"
    BABEL_TRANSLATION_DIRECTORIES = "translations"

    VERSION = "2.14.3-dev"
    NI_SSH_NETWORKS = os.getenv("NI_SSH_NETWORKS", "")
    SNMP_ENCRYPTION_KEY = os.getenv("SNMP_ENCRYPTION_KEY")
    # Хеш собранных фронтенд-файлов. Позволяет клиентам заметить обновление
    # (и обойти кэш браузера), даже если VERSION забыли поднять. Считается один
    # раз при старте процесса — после `npm run build` нужен рестарт сервиса.
    BUILD_ID = _compute_build_id()
    # Параметры heartbeat Socket.IO: клиент замечает «тихо упавший» сервер не
    # позже чем через ping_interval + ping_timeout. proxy_read_timeout в nginx
    # для /socket.io/ должен быть БОЛЬШЕ этой суммы.
    SOCKETIO_PING_INTERVAL = int(os.environ.get("SOCKETIO_PING_INTERVAL", "25"))
    SOCKETIO_PING_TIMEOUT = int(os.environ.get("SOCKETIO_PING_TIMEOUT", "30"))
    # Версия схемы меняется только при миграции БД. Она отделена от VERSION,
    # чтобы выпуск исправления без изменения таблиц не блокировал запуск уже
    # существующей SQLite-базы.
    DB_SCHEMA_VERSION = "2.13.2"
    LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO")
    LOG_FOLDER = os.path.join(BASE_DIR, "logs")
    LOG_MAX_BYTES = 10 * 1024 * 1024
    LOG_BACKUP_COUNT = 5

    # Настройки пула соединений (только для PostgreSQL)
    # Устанавливаем в __init__ чтобы можно было переопределить в тестах
    def __init__(self):
        if os.environ.get("DATABASE_URL"):
            self.SQLALCHEMY_ENGINE_OPTIONS = {
                "pool_size": 30,
                "max_overflow": 50,
                "pool_recycle": 3600,
                "pool_pre_ping": True,
            }
        else:
            self.SQLALCHEMY_ENGINE_OPTIONS = {
                "pool_pre_ping": True,
            }
