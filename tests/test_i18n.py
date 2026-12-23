"""
Регресс-тесты мультиязычности (i18n).

Фаза 1 (бэкенд + пилот login.html):
- по умолчанию интерфейс на русском (msgid = русский текст);
- ?lang=en реально переключает рендер на английские переводы из каталога Babel;
- выбор языка сохраняется в сессии, а для авторизованного — в User.locale;
- невалидный код языка откатывается на дефолт.

Фаза 2 (JS-контур):
- сервер синхронно инъектирует словарь фронтенда в window.__I18N__ по текущей
  локали + ru как fallback (никакого fetch на клиенте).
"""


def _login(client, app, username):
    """Логиним пользователя через сессию (без формы)."""
    from models import User

    with app.app_context():
        user = User.query.filter_by(username=username).first()
        uid = user.id
        session_id = user.get_id()
    with client.session_transaction() as sess:
        sess["_user_id"] = session_id
        sess["_fresh"] = True
    return uid


class TestLocaleSelection:
    def test_default_locale_is_russian(self, client):
        resp = client.get("/auth/login")
        html = resp.get_data(as_text=True)
        assert resp.status_code == 200
        assert 'lang="ru"' in html
        assert 'data-locale="ru"' in html  # для фронтенда (Фаза 2)
        assert "Вход в систему" in html  # русский msgid показывается как есть

    def test_lang_query_param_switches_to_english(self, client):
        resp = client.get("/auth/login?lang=en")
        html = resp.get_data(as_text=True)
        assert resp.status_code == 200
        assert 'lang="en"' in html
        assert 'data-locale="en"' in html
        # Переводы из translations/en/LC_MESSAGES/messages.mo
        assert "Sign in" in html
        assert "Enter username" in html
        assert "Вход в систему" not in html


class TestSetLanguageRoute:
    def test_set_language_persists_in_session(self, client):
        client.post("/set-language/en", data={}, follow_redirects=False)
        with client.session_transaction() as sess:
            assert sess["locale"] == "en"
        # и последующий рендер уже английский
        assert "Sign in" in client.get("/auth/login").get_data(as_text=True)

    def test_invalid_lang_falls_back_to_default(self, client):
        client.post("/set-language/xx", data={})
        with client.session_transaction() as sess:
            assert sess["locale"] == "ru"

    def test_switch_back_to_russian(self, client):
        client.post("/set-language/en", data={})
        client.post("/set-language/ru", data={})
        assert "Вход в систему" in client.get("/auth/login").get_data(as_text=True)

    def test_next_redirect_is_local_only(self, client):
        # next на внешний хост игнорируется — редирект на дашборд
        resp = client.post(
            "/set-language/en",
            data={"next": "https://evil.example/phish"},
            follow_redirects=False,
        )
        assert resp.status_code in (301, 302)
        assert "evil.example" not in resp.headers.get("Location", "")


class TestUserLocalePersistence:
    def test_authenticated_user_locale_saved_to_db(self, client, app):
        _login(client, app, "testuser")
        client.post("/set-language/en", data={})

        from models import User

        with app.app_context():
            user = User.query.filter_by(username="testuser").first()
            assert user.locale == "en"

    def test_db_locale_used_when_no_session_override(self, client, app):
        # Пользователю с locale='en' в БД отдаём английский без ?lang и без session.
        # Авторизованного /auth/login редиректит на дашборд — идём по редиректу.
        from extensions import db
        from models import User

        _login(client, app, "testuser")
        with app.app_context():
            user = User.query.filter_by(username="testuser").first()
            user.locale = "en"
            db.session.commit()

        html = client.get("/", follow_redirects=True).get_data(as_text=True)
        assert 'lang="en"' in html


def _extract_i18n(html):
    """Достаёт объект из строки `window.__I18N__ = {...};</script>` и парсит JSON.
    tojson эскейпит кириллицу в \\uXXXX — json.loads возвращает её обратно."""
    import json
    import re

    m = re.search(r"window\.__I18N__ = (.+?);</script>", html, re.S)
    assert m, "window.__I18N__ не инъектирован"
    return json.loads(m.group(1))


class TestJsI18nInjection:
    """Фаза 2: словарь фронтенда инъектируется в window.__I18N__ синхронно."""

    def test_js_dict_injected_default_ru(self, client):
        data = _extract_i18n(client.get("/auth/login").get_data(as_text=True))
        assert data["locale"] == "ru"
        assert data["messages"]["connection"]["serverUp"] == "Сервер доступен"
        assert "fallback" not in data  # для ru fallback не нужен

    def test_js_dict_injected_en_with_ru_fallback(self, client):
        data = _extract_i18n(client.get("/auth/login?lang=en").get_data(as_text=True))
        assert data["locale"] == "en"
        assert data["messages"]["connection"]["serverUp"] == "Server is available"
        # ru как fallback — для ключей, которых нет в en
        assert data["fallback"]["connection"]["serverUp"] == "Сервер доступен"

    def test_device_modal_keys_present_in_payload(self):
        # Ключи, которые рендерятся СРАЗУ при открытии модалки устройства
        # (тип/группа/IP). Если их нет в инъекции — t() покажет сырой ключ.
        from services.js_i18n import js_i18n_payload

        for loc in ("ru", "en"):
            msg = js_i18n_payload(loc)["messages"]
            assert msg["modal"]["device"]["selectTypeOpt"]
            assert msg["modal"]["device"]["noGroupOpt"]
            assert msg["modal"]["ip"]["placeholder"]

    def test_js_dict_cache_invalidates_on_file_change(self, tmp_path, monkeypatch):
        # Кэш словаря должен инвалидироваться по mtime: после деплоя/правки JSON
        # долгоживущий процесс обязан перечитать файл без рестарта (иначе на
        # клиенте — сырые ключи).
        import json as _json
        import os
        from services import js_i18n

        d = tmp_path / "static" / "js" / "src" / "i18n"
        d.mkdir(parents=True)
        f = d / "en.json"
        f.write_text(_json.dumps({"a": "1"}), encoding="utf-8")
        monkeypatch.setattr(js_i18n, "BASE_DIR", str(tmp_path))
        js_i18n._CACHE.clear()

        assert js_i18n.load_js_dict("en") == {"a": "1"}
        # меняем файл + двигаем mtime вперёд
        f.write_text(_json.dumps({"a": "2", "b": "3"}), encoding="utf-8")
        os.utime(f, (f.stat().st_mtime + 5, f.stat().st_mtime + 5))
        assert js_i18n.load_js_dict("en") == {"a": "2", "b": "3"}
        js_i18n._CACHE.clear()

    def test_js_dict_keys_match_between_locales(self, app):
        # ru и en должны иметь одинаковый набор ключей (иначе часть UI не
        # переведётся). Читаем словари напрямую — без HTTP (кэш локали в
        # держащемся app_context мешал бы двум запросам в одном тесте).
        from services.js_i18n import load_js_dict

        def flat(d, p=""):
            out = set()
            for k, v in d.items():
                out |= flat(v, p + k + ".") if isinstance(v, dict) else {p + k}
            return out

        with app.app_context():
            assert flat(load_js_dict("ru")) == flat(load_js_dict("en"))


class TestBatch3Templates:
    """Батч 3: каркас base.html + входные страницы переведены через Babel."""

    def test_register_page_translated_en(self, client):
        html = client.get("/auth/register?lang=en").get_data(as_text=True)
        assert "Sign up" in html  # заголовок «Регистрация»
        assert "Already have an account? Sign in" in html
        assert "Регистрация" not in html

    def test_register_page_default_ru(self, client):
        html = client.get("/auth/register").get_data(as_text=True)
        assert "Регистрация" in html
        assert "Уже есть аккаунт? Войти" in html

    def test_dashboard_template_translated_en(self, app):
        # Дашборд «/» для юзера с картами редиректит, поэтому рендерим шаблон
        # напрямую с принудительной локалью (force_locale обходит и редирект,
        # и кэш локали в держащемся app_context).
        from flask import render_template
        from flask_babel import force_locale

        with app.test_request_context("/"):
            with force_locale("en"):
                html = render_template("dashboard.html", maps=[])
        assert 'lang="en"' in html
        assert "My maps" in html  # заголовок
        assert "You don't have any maps yet" in html  # пустое состояние
        assert "Мои карты" not in html


class TestBatch4MapView:
    """Батч 4: редактор карты map_view.html переведён."""

    def test_map_view_translated_en(self, client, app):
        from models import Map

        _login(client, app, "testuser")  # владелец Own Map → can_edit
        with app.app_context():
            mid = Map.query.filter_by(name="Own Map").first().id
        html = client.get(f"/map/{mid}?lang=en").get_data(as_text=True)
        assert 'lang="en"' in html
        # В переработанной панели это меню «Add» с отдельным пунктом «Device».
        assert "Add" in html and "Device" in html
        assert "Device groups" in html  # модалка групп
        assert "Добавить устройство" not in html


class TestBatch5Admin:
    """Батч 5: админ-страницы переведены через Babel."""

    def test_admin_users_translated_en(self, app):
        from flask import render_template
        from flask_babel import force_locale

        with app.test_request_context("/admin/users"):
            with force_locale("en"):
                html = render_template("admin/users.html", users=[])
        assert 'lang="en"' in html
        assert "User management" in html  # заголовок
        assert "Add user" in html  # кнопка «Добавить пользователя»
        assert "Registration date" in html  # шапка таблицы
        assert "Управление пользователями" not in html

    def test_admin_settings_translated_en(self, app):
        # /admin/settings — только обслуживание БД и сброс rate limit: поля
        # мониторинга и профили качества вынесены на отдельные страницы.
        from flask import render_template
        from flask_babel import force_locale

        with app.test_request_context("/admin/settings"):
            with force_locale("en"):
                html = render_template("admin/settings.html", db_size=0, db_mtime=None)
        assert "System settings" in html  # заголовок
        assert "Backup" in html  # секция резервного копирования
        assert "Unknown" in html  # db_mtime=None → «Неизвестно»
        assert "Reset limits" in html
        assert "Системные настройки" not in html

    def test_admin_monitoring_settings_translated_en(self, app):
        # Реальный роут (blueprints/admin.py::monitoring_settings) передаёт ровно
        # этот контекст — тест должен рендерить с тем же контрактом.
        from flask import render_template
        from flask_babel import force_locale

        with app.test_request_context("/admin/monitoring/settings"):
            with force_locale("en"):
                html = render_template(
                    "admin/monitoring_settings.html",
                    count=4,
                    interval=10,
                    timeout=1.0,
                    history_retention_days=7,
                    monitor_max_workers=150,
                )
        assert "Monitoring settings" in html  # заголовок
        assert "ICMP timeout" in html  # поле ping_timeout
        assert "Keep monitoring history" in html  # поле history_retention_days
        assert "Monitoring threads" in html  # поле monitor_max_workers

    def test_admin_quality_profiles_translated_en(self, app):
        # Реальный роут (blueprints/admin.py::quality_profiles) — см. контракт контекста.
        from flask import render_template
        from flask_babel import force_locale

        with app.test_request_context("/admin/monitoring/quality-profiles"):
            with force_locale("en"):
                html = render_template(
                    "admin/quality_profiles.html", quality_profiles=[]
                )
        assert "Quality profiles" in html  # заголовок
        assert "Add profile" in html
        assert "Profile name" in html
        assert "Degraded" in html  # легенда порогов
        assert "Профили качества" not in html


class TestCatalogIntegrity:
    """Целостность каталога переводов — ловит два класса багов, реально бывших в
    Фазах 3–5:
    1. fuzzy-переводы (pybabel угадал неверно) — gettext их игнорирует в рантайме;
    2. многострочные msgid с пустым msgstr — прежний однострочный чек их пропускал,
       и длинные строки (429, no_maps, восстановление БД) молча оставались русскими.
    Парсер конкатенирует многострочные msgid/msgstr, поэтому ловит и их."""

    def _entries(self):
        import re

        po = "translations/en/LC_MESSAGES/messages.po"
        blocks = open(po, encoding="utf-8").read().split("\n\n")

        def collect(block, keyword):
            # msgid/msgstr может занимать несколько строк ("" + продолжения)
            m = re.search(r"^" + keyword + r' ((?:"(?:[^"\\]|\\.)*"\n?)+)', block, re.M)
            if not m:
                return None
            return "".join(re.findall(r'"((?:[^"\\]|\\.)*)"', m.group(1)))

        out = []
        for b in blocks:
            mid = collect(b, "msgid")
            if not mid:  # пропускаем заголовок (msgid "") и блоки без msgid
                continue
            out.append((mid, collect(b, "msgstr") or "", "fuzzy" in b))
        return out

    def test_no_untranslated_strings(self):
        empty = [mid for mid, msgstr, _ in self._entries() if msgstr == ""]
        assert not empty, f"Непереведённые строки в en: {empty}"

    def test_no_fuzzy_translations(self):
        fuzzy = [mid for mid, _, is_fuzzy in self._entries() if is_fuzzy]
        assert not fuzzy, f"Fuzzy-переводы (игнорируются в рантайме): {fuzzy}"

    def test_extracted_messages_exist_in_po_and_compiled_mo(self):
        from pathlib import Path
        from babel.messages.extract import extract_from_file
        from babel.messages.mofile import read_mo
        from babel.messages.pofile import read_po

        root = Path(__file__).resolve().parents[1]
        catalog_path = root / "translations/en/LC_MESSAGES"
        with (catalog_path / "messages.po").open("rb") as source:
            catalog = read_po(source)
        with (catalog_path / "messages.mo").open("rb") as source:
            compiled = read_mo(source)
        files = [(path, "jinja2") for path in (root / "templates").rglob("*.html")]
        for folder in ("blueprints", "services", "utils"):
            files.extend((path, "python") for path in (root / folder).rglob("*.py"))
        files.extend((path, "python") for path in root.glob("*.py"))
        missing = []
        keywords = {"_": None, "gettext": None, "lazy_gettext": None, "ngettext": (1, 2)}
        for path, method in files:
            for line, message, *_ in extract_from_file(method, str(path), keywords=keywords):
                key = message[0] if isinstance(message, tuple) else message
                entry, binary = catalog.get(key), compiled.get(key)
                if not entry or not entry.string or entry.fuzzy or not binary or binary.string != entry.string:
                    missing.append(f"{path.relative_to(root)}:{line}: {key}")
        assert not missing, "\n".join(missing)

    def test_frontend_dictionary_keys_have_both_languages(self):
        import json
        import re
        from pathlib import Path

        root = Path(__file__).resolve().parents[1]
        source = root / "static/js/src"

        def flatten(value, prefix=""):
            result = {}
            for key, item in value.items():
                if isinstance(item, dict):
                    result.update(flatten(item, prefix + key + "."))
                else:
                    result[prefix + key] = item
            return result

        dictionaries = {
            locale: flatten(json.loads((source / f"i18n/{locale}.json").read_text(encoding="utf-8")))
            for locale in ("ru", "en")
        }
        assert dictionaries["ru"].keys() == dictionaries["en"].keys()
        assert all(isinstance(value, str) and value.strip()
                   for dictionary in dictionaries.values() for value in dictionary.values())
        pattern = re.compile(r"""\bt\(\s*['"]([A-Za-z][\w-]*(?:\.[\w-]+)+)['"]""")
        files = list(source.rglob("*.js")) + list((root / "templates").rglob("*.html"))
        files += [root / "static/js/base.js", root / "static/js/common.js"]
        missing = []
        for path in files:
            for key in pattern.findall(path.read_text(encoding="utf-8")):
                if key not in dictionaries["en"]:
                    missing.append(f"{path.relative_to(root)}: {key}")
        assert not missing, "\n".join(missing)

    def test_literal_network_api_errors_have_both_languages(self):
        import ast
        from pathlib import Path
        from services.snmp_messages import MESSAGES, RUSSIAN_MESSAGES

        root = Path(__file__).resolve().parents[1]
        files = list((root / "blueprints/api").glob("*.py"))
        files += list((root / "services").glob("network_*.py"))
        files += list((root / "services").glob("snmp_*.py"))
        missing = []
        for path in files:
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                values = []
                if isinstance(node, ast.keyword) and node.arg in {"error", "inventory_error"}:
                    values.append(node.value)
                elif isinstance(node, ast.Dict):
                    values.extend(value for key, value in zip(node.keys, node.values)
                                  if isinstance(key, ast.Constant) and key.value == "error")
                elif isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call):
                    if isinstance(node.exc.func, ast.Name) and node.exc.func.id == "ValueError":
                        values.extend(node.exc.args[:1])
                for value in values:
                    if isinstance(value, ast.Constant) and isinstance(value.value, str):
                        if value.value not in MESSAGES and value.value not in RUSSIAN_MESSAGES:
                            missing.append(f"{path.relative_to(root)}:{value.lineno}: {value.value}")
        assert not missing, "\n".join(missing)


class TestNewFeatureMessages:
    def test_layout_and_discovery_labels_on_map_follow_language(self, client, app, map_ids):
        _login(client, app, "admin")
        map_url = f"/map/{map_ids['Own Map']}"
        for locale, source_label, sort_label, ip_label in (
            ("ru", "Карта", "Сортировка", "Основной IP"),
            ("en", "Map", "Sort", "Primary IP"),
        ):
            response = client.get(f"{map_url}?lang={locale}")
            assert response.status_code == 200
            html = response.get_data(as_text=True)
            assert f'data-source-map="{source_label}"' in html
            assert f'data-network-sort aria-label="{sort_label}"' in html
            assert f'<th scope="col">{ip_label}</th>' in html

    def test_discovery_and_map_api_errors_follow_selected_language(self, client, app):
        _login(client, app, "admin")
        for locale, expected_discovery, expected_link in (
            ("ru", "Запуск поиска не найден", "Укажите карту, исходное и целевое устройства."),
            ("en", "Discovery not found", "Missing required fields: map_id, source_id, target_id"),
        ):
            response = client.get(f"/api/network-discovery/jobs/missing?lang={locale}")
            assert response.status_code == 404
            assert expected_discovery in response.json["error"]
            response = client.post("/api/link", json={})
            assert response.status_code == 400
            assert response.json["error"] == expected_link

    def test_stored_discovery_failure_is_translated_when_read(self, client, app):
        from models import NetworkDiscoveryJob, db

        owner_id = _login(client, app, "admin")
        original = "Worker interrupted; partial results retained"
        with app.app_context():
            db.session.add(NetworkDiscoveryJob(id="test-language", owner_id=owner_id,
                                              status="failed", error=original))
            db.session.commit()
        response = client.get("/api/network-discovery/jobs/test-language?lang=ru")
        assert response.json["error"] == "Фоновая задача прервана. Частичные результаты сохранены."
        response = client.get("/api/network-discovery/jobs/test-language?lang=en")
        assert response.json["error"] == original
        with app.app_context():
            assert db.session.get(NetworkDiscoveryJob, "test-language").error == original

    def test_weak_password_details_follow_language(self, client):
        response = client.post("/auth/register?lang=en", data={
            "username": "weak_language_user", "password": "lowercase1!", "confirm": "lowercase1!",
        }, follow_redirects=True)
        assert "Password must contain at least one uppercase letter" in response.get_data(as_text=True)
