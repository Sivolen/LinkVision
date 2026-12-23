"""Regression tests for the supported SQLite schema migration path."""

import sqlite3
import pytest

import migrate_db
from models import db
from services.db.schema_service import validate_sqlite_database, write_schema_version


def test_link_display_name_migration_preserves_existing_interface_and_link_names(tmp_path, monkeypatch):
    path = tmp_path / "link-display-name.db"
    _create_legacy_database(path)
    monkeypatch.setattr(migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}")
    migrate_db.run_full_migration()

    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE link DROP COLUMN source_display_name")
        conn.execute("ALTER TABLE link DROP COLUMN target_display_name")
        conn.execute(
            "INSERT INTO link (id,map_id,source_device_id,target_device_id,source_interface,target_interface,display_name) "
            "VALUES (101,1,1,1,'GigabitEthernet0/1','Gi0/2','Uplink')"
        )
    migrate_db.run_full_migration()
    migrate_db.run_full_migration()

    with sqlite3.connect(path) as conn:
        assert conn.execute(
            "SELECT source_interface,target_interface,display_name,source_display_name,target_display_name "
            "FROM link WHERE id=101"
        ).fetchone() == ("GigabitEthernet0/1", "Gi0/2", "Uplink", None, None)


def test_primary_ip_migration_backfills_existing_device_once(tmp_path, monkeypatch):
    path = tmp_path / "primary-ip.db"
    _create_legacy_database(path)
    monkeypatch.setattr(migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}")
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE device DROP COLUMN primary_ip")
        conn.execute("INSERT INTO device_ips (device_id, ip_address) VALUES (1, '192.0.2.10')")
        conn.execute("INSERT INTO device_ips (device_id, ip_address) VALUES (1, '192.0.2.11')")
    migrate_db.run_full_migration()
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT primary_ip FROM device WHERE id=1").fetchone()[0] == "192.0.2.10"


def test_monitoring_ip_migration_updates_schema_marker(tmp_path, monkeypatch):
    path = tmp_path / "monitoring-ip.db"
    _create_legacy_database(path)
    monkeypatch.setattr(migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}")
    migrate_db.run_full_migration()

    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE device DROP COLUMN monitoring_ip")
        write_schema_version(conn, "2.13.1")

    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT monitoring_ip FROM device WHERE id=1").fetchone() == (None,)
        conn.execute("UPDATE device SET monitoring_ip='192.0.2.10' WHERE id=1")

    migrate_db.run_full_migration()
    result = validate_sqlite_database(
        str(path), db.metadata, expected_version=migrate_db.Config.DB_SCHEMA_VERSION
    )
    assert result.valid, result.message
    assert result.version != "2.13.1"
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT monitoring_ip FROM device WHERE id=1").fetchone() == ("192.0.2.10",)


def test_existing_snmp_queue_gets_priority_without_losing_results(
    tmp_path, monkeypatch
):
    path = tmp_path / "snmp-upgrade.db"
    _create_legacy_database(path)
    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}"
    )
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        conn.execute("DROP TABLE snmp_discovery")
        conn.execute(
            "CREATE TABLE snmp_discovery(device_id INTEGER PRIMARY KEY REFERENCES device(id), token VARCHAR(36) NOT NULL, status VARCHAR(20) NOT NULL, results JSON NOT NULL, error VARCHAR(255), updated_at DATETIME NOT NULL)"
        )
        conn.execute(
            "INSERT INTO snmp_discovery VALUES(1,'old-token','complete','{\"neighbors\":[]}',NULL,CURRENT_TIMESTAMP)"
        )
    migrate_db.run_full_migration()
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        assert conn.execute(
            "SELECT token,status,priority FROM snmp_discovery"
        ).fetchall() == [("old-token", "complete", 0)]
        assert "ix_snmp_discovery_queue" in {
            row[1] for row in conn.execute("PRAGMA index_list(snmp_discovery)")
        }
    result = validate_sqlite_database(
        str(path), db.metadata, expected_version=migrate_db.Config.DB_SCHEMA_VERSION
    )
    assert result.valid, result.message


def test_existing_snmp_metrics_upgrade_adds_notification_state(tmp_path, monkeypatch):
    path = tmp_path / "snmp-notifications.db"
    _create_legacy_database(path)
    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}"
    )
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE snmp_interface_monitor DROP COLUMN alert_state")
        conn.execute("ALTER TABLE snmp_device_schedule DROP COLUMN alert_state")
        conn.execute("DROP TABLE snmp_event")
        conn.execute("DROP INDEX ix_snmp_history_time")
    migrate_db.run_full_migration()
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        for table in ("snmp_device_schedule", "snmp_interface_monitor"):
            assert "alert_state" in {
                row[1] for row in conn.execute(f"PRAGMA table_info({table})")
            }
        assert conn.execute("SELECT COUNT(*) FROM device").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM snmp_event").fetchone()[0] == 0
        query_plan = conn.execute(
            "EXPLAIN QUERY PLAN SELECT id FROM snmp_interface_history "
            "WHERE timestamp < ? LIMIT 10000",
            ("2026-01-01",),
        ).fetchone()[3]
        assert "SEARCH" in query_plan and "ix_snmp_history_time" in query_plan
    result = validate_sqlite_database(
        str(path), db.metadata, expected_version=migrate_db.Config.DB_SCHEMA_VERSION
    )
    assert result.valid, result.message


def test_failed_final_validation_does_not_update_schema_marker(tmp_path, monkeypatch):
    from services.db import schema_service

    path = tmp_path / "invalid.db"
    _create_legacy_database(path)
    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}"
    )
    monkeypatch.setattr(
        schema_service,
        "validate_sqlite_database",
        lambda *args, **kwargs: schema_service.SchemaValidationResult(
            False, "review failure"
        ),
    )
    writes = []
    monkeypatch.setattr(
        schema_service, "mark_sqlite_schema", lambda *args: writes.append(args)
    )
    with pytest.raises(RuntimeError, match="review failure"):
        migrate_db.run_full_migration()
    assert not writes


def test_full_migration_validates_marker_and_preserves_data_on_repeat(
    tmp_path, monkeypatch
):
    path = tmp_path / "full.db"
    _create_legacy_database(path)
    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{path}"
    )
    migrate_db.run_full_migration()
    with sqlite3.connect(path) as conn:
        conn.execute(
            "INSERT INTO map_view (id,map_id,owner_id,name,zoom,pan_x,pan_y,visible_layer_ids,is_shared,created_at,updated_at) VALUES (1,1,1,'Saved',0.5,20,30,'[]',0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"
        )
        conn.execute(
            "INSERT INTO user_map_view_default (user_id,map_id,view_id) VALUES (1,1,1)"
        )
    migrate_db.run_full_migration()
    result = validate_sqlite_database(
        str(path), db.metadata, expected_version=migrate_db.Config.DB_SCHEMA_VERSION
    )
    assert result.valid, result.message
    assert len(list(tmp_path.glob("full.db.migration_backup_*"))) == 2
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM device").fetchone()[0] == 1
        assert conn.execute(
            "SELECT enabled, manual_route, line_color FROM link WHERE id=1"
        ).fetchone() == (1, None, "#123456")
        assert conn.execute(
            "SELECT name,zoom,pan_x,pan_y FROM map_view WHERE id=1"
        ).fetchone() == ("Saved", 0.5, 20, 30)
        assert conn.execute(
            "SELECT view_id FROM user_map_view_default WHERE user_id=1 AND map_id=1"
        ).fetchone() == (1,)


def _create_legacy_database(path):
    conn = sqlite3.connect(path)
    try:
        conn.executescript("""
            CREATE TABLE "user" (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username VARCHAR(64) UNIQUE,
                password_hash VARCHAR(128),
                is_admin BOOLEAN,
                is_operator BOOLEAN,
                must_change_password BOOLEAN NOT NULL DEFAULT 0,
                created_at TIMESTAMP,
                last_map_id INTEGER
            );
            CREATE TABLE map (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(128),
                owner_id INTEGER,
                created_at TIMESTAMP,
                background_image VARCHAR(256),
                is_locked BOOLEAN NOT NULL DEFAULT 0
            );
            CREATE TABLE device_type (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(64),
                icon_filename VARCHAR(256),
                width INTEGER,
                height INTEGER
            );
            CREATE TABLE "group" (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(64) NOT NULL,
                color VARCHAR(7),
                font_size INTEGER,
                map_id INTEGER
            );
            CREATE TABLE device (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                map_id INTEGER,
                type_id INTEGER,
                name VARCHAR(64),
                ip_address VARCHAR(45),
                font_size INTEGER,
                pos_x FLOAT,
                pos_y FLOAT,
                status BOOLEAN,
                last_check TIMESTAMP,
                group_id INTEGER,
                monitoring_enabled BOOLEAN
            );
            CREATE TABLE device_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER,
                old_status BOOLEAN,
                new_status BOOLEAN,
                timestamp TIMESTAMP
            );
            CREATE TABLE link (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                map_id INTEGER,
                source_device_id INTEGER,
                target_device_id INTEGER,
                source_interface VARCHAR(32),
                target_interface VARCHAR(32),
                link_type VARCHAR(20),
                line_color VARCHAR(7),
                line_width INTEGER,
                line_style VARCHAR(10),
                font_size INTEGER
            );
            CREATE TABLE settings (
                key VARCHAR(64) PRIMARY KEY,
                value VARCHAR(256)
            );
            CREATE TABLE user_map_settings (
                user_id INTEGER NOT NULL,
                map_id INTEGER NOT NULL,
                pan_x FLOAT,
                pan_y FLOAT,
                zoom FLOAT,
                PRIMARY KEY (user_id, map_id)
            );
            CREATE TABLE map_shape (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                map_id INTEGER NOT NULL,
                shape_type VARCHAR(20) NOT NULL,
                x FLOAT NOT NULL,
                y FLOAT NOT NULL,
                width FLOAT NOT NULL,
                height FLOAT NOT NULL,
                font_size INTEGER,
                color VARCHAR(7) NOT NULL,
                opacity FLOAT NOT NULL,
                description VARCHAR(255)
            );
            CREATE TABLE audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER,
                username VARCHAR(64),
                action VARCHAR(50) NOT NULL,
                target_type VARCHAR(30),
                target_id INTEGER,
                target_name VARCHAR(128),
                old_values JSON,
                new_values JSON,
                ip_address VARCHAR(45),
                user_agent VARCHAR(256),
                timestamp TIMESTAMP
            );
            INSERT INTO "user" (username, is_admin, is_operator, must_change_password)
            VALUES ('admin', 1, 0, 0);
            INSERT INTO map (name, owner_id) VALUES ('Legacy map', 1);
            INSERT INTO device_type (name, icon_filename) VALUES ('Router', '');
            INSERT INTO "group" (name, map_id) VALUES ('Legacy group', 1);
            INSERT INTO device (
                map_id, type_id, name, ip_address, status, group_id, monitoring_enabled
            ) VALUES (1, 1, 'Legacy device', '192.0.2.10', 1, 1, 1);
            INSERT INTO device_history (device_id, old_status, new_status)
            VALUES (1, 0, 1);
            INSERT INTO link (id, map_id, source_device_id, target_device_id, line_color)
            VALUES (1, 1, 1, 1, '#123456');
            """)
        conn.commit()
    finally:
        conn.close()


def test_legacy_sqlite_upgrade_covers_all_known_schema_gaps(tmp_path, monkeypatch):
    db_path = tmp_path / "webnetmap.db"
    _create_legacy_database(db_path)

    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{db_path}"
    )
    monkeypatch.setattr(migrate_db.Config, "BASE_DIR", str(tmp_path))

    migrate_db.run_migration()

    result = validate_sqlite_database(str(db_path), db.metadata)
    assert result.valid, result.message

    conn = sqlite3.connect(db_path)
    try:
        assert conn.execute("SELECT ip_address FROM device_ips").fetchone() == (
            "192.0.2.10",
        )
        assert conn.execute("SELECT status FROM device WHERE id = 1").fetchone() == (
            "up",
        )
        assert conn.execute(
            "SELECT old_status, new_status FROM device_history WHERE id = 1"
        ).fetchone() == ("down", "up")
        assert conn.execute('SELECT locale FROM "user" WHERE id = 1').fetchone() == (
            None,
        )
        assert conn.execute(
            'SELECT parent_group_id FROM "group" WHERE id = 1'
        ).fetchone() == (None,)

        expected_tables = {
            "map_folder",
            "folder_permission",
            "map_permission",
            "quality_profile",
            "device_quality_history",
            "device_ips",
        }
        actual_tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert expected_tables <= actual_tables

        map_columns = {row[1] for row in conn.execute('PRAGMA table_info("map")')}
        assert {"folder_id", "position"} <= map_columns
    finally:
        conn.close()


def test_sqlite_migration_is_idempotent(tmp_path, monkeypatch):
    db_path = tmp_path / "webnetmap.db"
    _create_legacy_database(db_path)

    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", f"sqlite:///{db_path}"
    )
    monkeypatch.setattr(migrate_db.Config, "BASE_DIR", str(tmp_path))

    migrate_db.run_migration()
    first = db_path.read_bytes()
    migrate_db.run_migration()
    second = db_path.read_bytes()

    assert first == second


def test_relative_sqlite_url_migrates_the_database_used_by_app(tmp_path, monkeypatch):
    import app as application

    instance_dir = tmp_path / "instance"
    path = instance_dir / "actual.db"
    instance_dir.mkdir()
    _create_legacy_database(path)
    other_dir = tmp_path / "other"
    other_dir.mkdir()
    monkeypatch.chdir(other_dir)
    monkeypatch.setattr(application, "INSTANCE_DIR", str(instance_dir))
    monkeypatch.setattr(migrate_db, "INSTANCE_DIR", str(instance_dir))
    monkeypatch.setattr(
        migrate_db.Config, "SQLALCHEMY_DATABASE_URI", "sqlite:///actual.db?timeout=5"
    )

    migrate_db.run_full_migration()
    app = application.create_app(
        start_background_services=False, allow_unconfigured_admin=True
    )
    with app.app_context():
        assert db.engine.url.database == str(path)
    assert list(instance_dir.glob("actual.db.migration_backup_*"))
    assert not (other_dir / "actual.db").exists()
