import time
import datetime
import threading
import concurrent.futures
import re
import errno
import sys
import shutil
from itertools import count as counter

# Раньше были условными (только в except ImportError). Если ping3
# ИМПОРТИРУЕТСЯ успешно, но потом на этом хосте выясняется, что ICMP-сокет
# запрещён целиком (EPERM/EACCES — см. _python_icmp_unusable ниже), нужен переход
# на системный ping прямо в рантайме — а platform/subprocess в этом случае
# никогда не импортировались, и переход падал NameError. Импорт теперь
# безусловный, стоит копейки при старте процесса.
import subprocess
import platform
from extensions import db, socketio
from models import Device, Settings, DeviceHistory, DeviceQualityHistory
from utils.logger import monitor_logger
from cachetools import TTLCache
from sqlalchemy.orm import joinedload
from sqlalchemy.orm.attributes import flag_modified
from services.map_service import invalidate_map_elements_cache
from services.fping_probe import probe_addresses
from services.quality_service import calculate_quality, get_device_thresholds_map
from services.windows_icmp import WindowsIcmpError

try:
    if sys.platform == "linux":
        from services.linux_icmp import ping
    elif sys.platform == "win32":
        from services.windows_icmp import ping
    else:
        from ping3 import ping

    PYTHON_ICMP_AVAILABLE = True
except ImportError:
    PYTHON_ICMP_AVAILABLE = False

app_instance = None
_monitor_thread = None
_monitor_stop_flag = False
_monitor_stop_event = threading.Event()
_executor = None
_executor_worker_count = 0
_lock = threading.Lock()
_active_checks = 0
_peak_active_checks = 0


def monitoring_addresses(device):
    """Discovery aliases are inventory, while legacy multi-IP policy is retained."""
    addresses = [ip.ip_address for ip in device.ips]
    identity = getattr(device, "network_identity", None)
    explicit = getattr(device, "monitoring_ip", None)
    if explicit in addresses:
        return [explicit]
    if identity and (getattr(identity, "evidence", None) or {}).get("monitoring_uses_primary"):
        primary = getattr(device, "primary_ip", None)
        return [primary if primary in addresses else addresses[0]] if addresses else []
    primary = next((ip["address"] for ip in (identity.addresses if identity else []) if ip.get("primary")), None)
    return [primary if primary in addresses else addresses[0]] if primary and addresses else addresses
_active_checks_lock = threading.Lock()
# If the ICMP socket backend fails on this host, switch to system ping once.
_python_icmp_unusable = False
_python_icmp_unusable_lock = threading.Lock()
_ping_sequences = counter()
_ping_sequences_in_use = set()
_ping_sequences_lock = threading.Lock()
_WSAEINVAL = 10022
settings_cache = TTLCache(maxsize=10, ttl=2)
MONITOR_MAX_WORKERS_HARD_CAP = 300
MONITOR_MAX_WORKERS_DEFAULT = 150
_quality_windows = {}
_quality_last_persist = {}
QUALITY_PERSIST_SECONDS = 300
QUALITY_RETENTION_DAYS = 7
_last_history_cleanup = 0
QUALITY_LIVE_MIN_SAMPLES = 8
_monitor_health_lock = threading.Lock()
_MONITOR_HEALTH_DEFAULTS = {
    "consecutive_overruns": 0,
    "consecutive_failures": 0,
    "last_success_at": None,
    "elapsed": None,
    "interval": None,
    "updated_at": None,
    "probe": None,
}
_monitor_health = _MONITOR_HEALTH_DEFAULTS.copy()


def get_monitor_health():
    """Return the latest completed monitoring-cycle snapshot for administrators."""
    with _monitor_health_lock:
        result = dict(_monitor_health)
    result["age_seconds"] = (
        max(0, time.time() - result["updated_at"]) if result["updated_at"] else None
    )
    return result


def _record_monitor_health(elapsed, interval, successful=True, probe=None):
    now = time.time()
    with _monitor_health_lock:
        previous = (
            _monitor_health["consecutive_overruns"]
            if _monitor_health["interval"] == interval
            else 0
        )
        _monitor_health["consecutive_overruns"] = (
            previous + 1 if successful and interval > 0 and elapsed > interval else 0
        )
        if successful:
            _monitor_health["last_success_at"] = now
            _monitor_health["consecutive_failures"] = 0
        else:
            _monitor_health["consecutive_failures"] += 1
        _monitor_health.update(elapsed=elapsed, interval=interval, updated_at=now, probe=probe)


def init_monitor(app):
    global app_instance, _monitor_stop_flag, _executor, _executor_worker_count
    # Do not reinitialize a live monitor: clearing the stop event while its
    # thread is still unwinding could resurrect the old loop against a new
    # executor. A normal restart is stop_monitor() -> init_monitor() ->
    # start_monitor().
    with _lock:
        if _monitor_thread and _monitor_thread.is_alive():
            raise RuntimeError("Monitor is running; stop it before reinitializing")

    # _compute_max_workers() may read Settings through app_instance, so the
    # application must be published before calculating the initial pool size.
    # Do not hold _lock while touching the database.
    app_instance = app
    max_workers = _compute_max_workers()
    with _lock:
        if _monitor_thread and _monitor_thread.is_alive():
            raise RuntimeError("Monitor is running; stop it before reinitializing")
        if _executor is not None:
            try:
                _executor.shutdown(wait=False)
            except Exception:
                pass
        _executor = concurrent.futures.ThreadPoolExecutor(max_workers=max_workers)
        _executor_worker_count = max_workers
        _monitor_stop_event.clear()
        _monitor_stop_flag = False
        with _monitor_health_lock:
            _monitor_health.update(_MONITOR_HEALTH_DEFAULTS)
        monitor_logger.info("Monitor initialized")


def start_monitor():
    global _monitor_thread, _monitor_stop_flag
    with _lock:
        if _monitor_thread and _monitor_thread.is_alive():
            monitor_logger.warning("Monitor already started, skipping")
            return
        if _executor is None:
            monitor_logger.error("Monitor not initialized, call init_monitor first")
            return
        _monitor_stop_event.clear()
        _monitor_stop_flag = False
        _monitor_thread = threading.Thread(target=monitor_loop, daemon=True)
        _monitor_thread.start()
        monitor_logger.info("Monitor started")


def stop_monitor():
    global _monitor_stop_flag, _monitor_thread, _executor, _executor_worker_count
    # Never join the monitor thread while holding _lock: the loop takes the
    # same lock for executor changes and DB writes. Doing so can deadlock stop
    # forever. The event also interrupts the normal interval sleep immediately.
    with _lock:
        _monitor_stop_flag = True
        _monitor_stop_event.set()
        monitor_thread = _monitor_thread

    if monitor_thread and monitor_thread.is_alive():
        monitor_thread.join(timeout=5)

    with _lock:
        if _monitor_thread is not monitor_thread:
            return
        still_running = bool(monitor_thread and monitor_thread.is_alive())
        if _executor:
            if still_running:
                # A check may still be blocked in an external ping command. Do
                # not block application shutdown/restart indefinitely on it.
                _executor.shutdown(wait=False, cancel_futures=True)
                monitor_logger.warning(
                    "Monitor thread did not stop within 5s; executor shutdown is non-blocking"
                )
            else:
                _executor.shutdown(wait=True)
            _executor = None
            _executor_worker_count = 0
        if not still_running:
            _monitor_thread = None
            monitor_logger.info("Monitor stopped")


def _ping_one(ip, timeout_seconds):
    # ping3 matches raw replies by (id, seq) without checking the sender.
    # Eventlet green threads share a native thread ID and thus the same ICMP
    # id. Lease distinct sequences across targets, including at wraparound.
    with _ping_sequences_lock:
        while True:
            seq = next(_ping_sequences) & 0xFFFF
            if seq not in _ping_sequences_in_use:
                _ping_sequences_in_use.add(seq)
                break
    try:
        return ping(ip, timeout=timeout_seconds, seq=seq)
    finally:
        with _ping_sequences_lock:
            _ping_sequences_in_use.remove(seq)


def ping_host(ip, count=1, timeout_seconds=1.0):
    """Выполнить ICMP-проверку и вернуть RTT каждого успешного пакета в мс."""
    global _python_icmp_unusable
    if PYTHON_ICMP_AVAILABLE and not _python_icmp_unusable:
        latencies = []
        # Не делаем искусственную паузу между ICMP-пакетами: при большом
        # количестве устройств это заметно увеличивает длительность цикла.
        # Последовательные RTT по-прежнему используются для расчёта jitter.
        for _ in range(count):
            try:
                response_time = _ping_one(ip, timeout_seconds)
                # ping3 returns False on errors and None on timeout.
                # A numeric 0.0 is a valid RTT, but float(False) is not.
                if response_time is not None and response_time is not False:
                    latencies.append(float(response_time) * 1000.0)
            except WindowsIcmpError:
                raise  # The worker skips this device instead of recording false packet loss.
            except OSError as e:
                # Windows can reject ping3's raw sendto with WSAEINVAL
                # even for loopback while the system ping still works.
                if e.errno in (errno.EPERM, errno.EACCES) or (
                    getattr(e, "winerror", None) == _WSAEINVAL
                ):
                    # Не потеря конкретного пакета, а отказ самого механизма
                    # проверки (raw- и dgram-ICMP сокеты запрещены на этом
                    # хосте целиком). Если продолжать звать ping3 как ни в
                    # чём не бывало, ВСЕ устройства на ВСЕХ картах тихо
                    # станут 100%-down. Переключаем процесс на системный
                    # ping один раз и громко логируем это.
                    with _python_icmp_unusable_lock:
                        if not _python_icmp_unusable:
                            _python_icmp_unusable = True
                            monitor_logger.error(
                                f"Python ICMP probe unusable on this host ({e}); "
                                f"falling back to system ping for ALL devices until restart"
                            )
                    return _ping_host_subprocess(ip, count, timeout_seconds)
                # Обычная сетевая ошибка (ENETUNREACH, EHOSTUNREACH и т.п.) —
                # это потеря именно ЭТОГО пакета/адреса, не отказ бэкенда.
                # На ping3 не переключаемся.
            except Exception:
                pass
        return latencies, count

    return _ping_host_subprocess(ip, count, timeout_seconds)


def _ping_host_subprocess(ip, count=1, timeout_seconds=1.0):
    """Проверка через системный `ping` — запасной путь без ICMP-сокетов."""
    windows = platform.system().lower() == "windows"
    param = "-n" if windows else "-c"
    try:
        if windows:
            cmd = [
                "ping",
                param,
                str(count),
                "-w",
                str(int(timeout_seconds * 1000)),
                ip,
            ]
        else:
            cmd = ["ping", param, str(count), "-W", str(timeout_seconds), ip]
        output = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            # iputils шлёт пакеты с интервалом ~1с НЕЗАВИСИМО от -W: замер
            # `ping -c 4 -W 1 127.0.0.1` = 3,07с (не 4×1с и не 1с). При
            # низком ping_timeout (валидация допускает от 0.2с) формула без
            # запаса — timeout_seconds*count — даёт бюджет МЕНЬШЕ реального
            # времени выполнения (0.2*4=0.8с против фактических ~3с) →
            # TimeoutExpired → [] → ложный 100%-loss на КАЖДОМ устройстве,
            # как только сработал этот фолбэк. +5с — намеренный запас поверх
            # худшего случая, не точный расчёт по count.
            timeout=timeout_seconds * count + 5,
            text=True,
            encoding="oem" if windows and sys.platform == "win32" else None,
            errors="replace",
        )
        if windows:
            # Windows localizes "time" (e.g. "время"), but successful IPv4
            # responses still include TTL. Ignore summary statistics.
            samples = [re.search(r"[=<]\s*([0-9]+(?:[.,][0-9]+)?)\s*(?:ms|мс)", line, re.I)
                       for line in output.stdout.splitlines() if re.search(r"\bTTL\s*=", line, re.I)]
            values = [float(match.group(1).replace(",", ".")) for match in samples if match]
            if values:
                return values, count
        return [float(x) for x in re.findall(r"time[=<]([0-9]+(?:\.[0-9]+)?)", output.stdout, re.I)], count
    except Exception:
        return [], count


def get_setting(key, default):
    cache_key = f"setting_{key}"
    if cache_key in settings_cache:
        return settings_cache[cache_key]
    if app_instance:
        with app_instance.app_context():
            s = Settings.query.filter_by(key=key).first()
            value = int(s.value) if s else default
            settings_cache[cache_key] = value
            return value
    return default


def get_float_setting(key, default):
    cache_key = f"setting_{key}"
    if cache_key in settings_cache:
        return float(settings_cache[cache_key])
    if app_instance:
        with app_instance.app_context():
            s = Settings.query.filter_by(key=key).first()
            value = float(s.value) if s else float(default)
            settings_cache[cache_key] = value
            return value
    return float(default)


def _compute_max_workers():
    """
    Число воркеров пула для ICMP-проверок.

    Раньше было min(50, cpu_count * 4) — то есть на 4-ядерной VM всего 16
    потоков. Проверка устройства — это ожидание сетевого ответа (I/O-bound),
    а не счёт на CPU, так что привязка к числу ядер не имеет смысла и на
    больших инсталляциях (тысячи устройств) искусственно душит пропускную
    способность цикла мониторинга. Значение теперь настраивается через
    Settings (monitor_max_workers), с прежним поведением "по умолчанию" —
    разумный дефолт вместо привязки к cpu_count — и жёстким потолком, чтобы
    ошибка в настройке не открыла необоснованно много сокетов/дескрипторов
    одновременно.
    """
    configured = get_setting("monitor_max_workers", MONITOR_MAX_WORKERS_DEFAULT)
    return max(10, min(MONITOR_MAX_WORKERS_HARD_CAP, configured))


def _quality_from_metrics(metrics, thresholds=None):
    """Calculate quality using the single canonical implementation."""
    return calculate_quality(metrics, thresholds)


def _record_quality_sample(device_id, metrics, now, thresholds=None):
    """
    Накопить сэмпл в скользящее окно качества и, если окно (QUALITY_PERSIST_SECONDS)
    закрылось, записать агрегат в DeviceQualityHistory.

    thresholds — пороги ПРОФИЛЯ ЭТОГО устройства (см. get_device_thresholds_map
    в monitor_loop); используются при закрытии окна, чтобы агрегат в истории
    считался по тем же порогам, что и live-значение на карте для этого же
    устройства.

    Возвращает True, если в ЭТОТ вызов реально была добавлена строка истории —
    monitor_loop использует это как один из поводов освежить live-поля
    качества на самой Device (см. комментарий там), а не дёргать её при
    каждом сэмпле.
    """
    if not metrics or not metrics.get("samples"):
        return False
    is_new_window = device_id not in _quality_windows
    window = _quality_windows.setdefault(
        device_id, {"sent": 0, "received": 0, "latencies": [], "jitter": []}
    )
    if is_new_window:
        # First sample opens the 5-minute aggregation window; it must not
        # immediately create a history row from a single ping batch.
        _quality_last_persist[device_id] = now
    window["sent"] += metrics.get("samples", 0)
    window["received"] += len(metrics.get("latencies", []))
    window["latencies"].extend(metrics.get("latencies", []))
    window["jitter"].extend(metrics.get("jitter_values", []))
    # Первый сэмпл открывает окно через _quality_last_persist выше;
    # до истечения QUALITY_PERSIST_SECONDS история не записывается.
    last_persist = _quality_last_persist.get(device_id)
    if last_persist is not None and now - last_persist < QUALITY_PERSIST_SECONDS:
        return False
    latencies = window["latencies"]
    sent = window["sent"]
    # Пороги "good/degraded/bad" считаются ЧЕРЕЗ _quality_from_metrics — та же
    # функция, что даёт текущее (live) значение quality_status на карте.
    # Раньше формула была продублирована здесь отдельным if/elif с теми же
    # порогами — при следующей правке порогов кто-то поправил бы только одно
    # место, и то, что видно на карте прямо сейчас, молча разошлось бы с тем,
    # что легло в историю (device_quality_history).
    quality, avg, jitter, loss = _quality_from_metrics(
        {"samples": sent, "latencies": latencies, "jitter_values": window["jitter"]},
        thresholds,
    )
    db.session.add(
        DeviceQualityHistory(
            device_id=device_id,
            samples=sent,
            loss_percent=loss,
            latency_min_ms=min(latencies) if latencies else None,
            latency_avg_ms=avg,
            latency_max_ms=max(latencies) if latencies else None,
            jitter_ms=jitter,
            quality=quality,
        )
    )
    _quality_windows[device_id] = {
        "sent": 0,
        "received": 0,
        "latencies": [],
        "jitter": [],
    }
    _quality_last_persist[device_id] = now
    return True


def _reset_quality_window(device_id):
    """Drop all rolling quality state for a device."""
    _quality_windows.pop(device_id, None)
    _quality_last_persist.pop(device_id, None)


def _live_quality_from_window(device_id, metrics, thresholds=None):
    """Calculate live quality from the current rolling window plus this sample."""
    window = _quality_windows.get(device_id)
    if not window:
        sent = metrics.get("samples", 0)
        latencies = list(metrics.get("latencies", []))
        jitter_values = list(metrics.get("jitter_values", []))
    else:
        sent = window.get("sent", 0) + metrics.get("samples", 0)
        latencies = list(window.get("latencies", [])) + list(
            metrics.get("latencies", [])
        )
        jitter_values = list(window.get("jitter", [])) + list(
            metrics.get("jitter_values", [])
        )

    if sent < QUALITY_LIVE_MIN_SAMPLES:
        return None
    return _quality_from_metrics(
        {
            "samples": sent,
            "latencies": latencies,
            "jitter_values": jitter_values,
        },
        thresholds,
    )


def _build_device_checks(devices, device_ips, ping_count):
    """Build one future payload per monitored device, without artificial batches."""
    return [(dev.id, device_ips[dev.id], ping_count) for dev in devices]


def _find_fping():
    return shutil.which("fping") if sys.platform == "linux" else None


def _sync_executor_size(desired_workers):
    """Создать или пересобрать пул под желаемое число воркеров.

    Возвращает актуальное число воркеров. Пересоздание по изменению настройки
    безопасно только на границе цикла: к этому моменту as_completed() уже
    дождался всех Future предыдущего цикла, поэтому shutdown(wait=False) не
    обрывает живые проверки. Благодаря этому monitor_max_workers применяется
    без перезапуска процесса.

    Вынесено из monitor_loop отдельной функцией: иначе hot-resize нельзя
    проверить без прогона всего цикла, и остаётся незакрытым риск лишней
    пересборки пула каждым циклом (150 потоков с их сокетами на каждый цикл).
    """
    global _executor, _executor_worker_count
    with _lock:
        if _monitor_stop_event.is_set():
            return _executor_worker_count
        if _executor is None:
            _executor = concurrent.futures.ThreadPoolExecutor(
                max_workers=desired_workers
            )
            _executor_worker_count = desired_workers
            monitor_logger.info(f"Executor created with {desired_workers} workers")
        elif _executor_worker_count != desired_workers:
            old_workers = _executor_worker_count
            _executor.shutdown(wait=False)
            _executor = concurrent.futures.ThreadPoolExecutor(
                max_workers=desired_workers
            )
            _executor_worker_count = desired_workers
            monitor_logger.info(
                f"Executor resized: {old_workers} -> {desired_workers} workers"
            )
    return _executor_worker_count


def _poll_individual_checks(all_device_checks, check_device):
    """Bound the pending work for the individual ICMP fallback."""
    global _executor, _executor_worker_count

    def _tracked_check(dev_id, ips, pcnt):
        """_check_device с учётом фактической параллельности.

        peak_active_checks показывает, сколько проверок шло одновременно.
        Если пик заметно ниже числа воркеров, узкое место не в размере
        пула, а в том, что все потоки ждут одни и те же недоступные
        хосты.
        """
        global _active_checks, _peak_active_checks
        with _active_checks_lock:
            _active_checks += 1
            if _active_checks > _peak_active_checks:
                _peak_active_checks = _active_checks
        try:
            return check_device(dev_id, ips, pcnt)
        finally:
            with _active_checks_lock:
                _active_checks -= 1

    results = []
    futures = {}
    # Snapshot the executor for this cycle. stop_monitor() may clear the
    # global reference after its join timeout, but already-started loop
    # code must not suddenly dereference None or recreate a pool while
    # shutdown is in progress.
    with _lock:
        executor = _executor
    if executor is None:
        monitor_logger.error("Monitor executor disappeared before submit")
        return results

    next_check = 0
    max_pending = max(1, _executor_worker_count)
    while next_check < len(all_device_checks) or futures:
        while (
            next_check < len(all_device_checks)
            and len(futures) < max_pending
            and not _monitor_stop_event.is_set()
        ):
            dev_id, ips, pcnt = all_device_checks[next_check]
            next_check += 1
            try:
                future = executor.submit(_tracked_check, dev_id, ips, pcnt)
                futures[future] = dev_id
            except RuntimeError as e:
                monitor_logger.error(
                    f"Failed to submit check for device {dev_id}: {e}"
                )
                if _monitor_stop_event.is_set():
                    break
                # Executor failure unrelated to shutdown: recreate it
                # and continue with the remaining devices.
                max_workers = _compute_max_workers()
                with _lock:
                    try:
                        if _executor is not None:
                            _executor.shutdown(wait=False)
                    except Exception:
                        pass
                    _executor = concurrent.futures.ThreadPoolExecutor(
                        max_workers=max_workers
                    )
                    _executor_worker_count = max_workers
                    executor = _executor
                    max_pending = max_workers
                    monitor_logger.info(
                        f"Executor recreated after error with {max_workers} workers"
                    )

        if not futures:
            if (
                next_check < len(all_device_checks)
                and not _monitor_stop_event.is_set()
            ):
                continue
            break

        completed, _ = concurrent.futures.wait(
            futures, return_when=concurrent.futures.FIRST_COMPLETED
        )
        for future in completed:
            dev_id = futures.pop(future)
            try:
                result_id, new_status, metrics = future.result()
                results.append((result_id, new_status, metrics))
            except concurrent.futures.CancelledError:
                # Stop/restart cancellation is not a failed device check.
                continue
            except Exception as e:
                monitor_logger.error(f"Error checking device {dev_id}: {e}")
                # Ошибка worker — это ошибка измерения, а не доказательство
                # недоступности устройства. Пропускаем его в этом цикле,
                # чтобы не записать ложный down и не создать outage event.
                continue

    return results


def monitor_loop():
    # _peak_active_checks обязателен в этом списке: он читается и тут же
    # обнуляется ниже (блок телеметрии), причём ВНЕ try/except. Присваивание
    # без global делает имя локальным на всю функцию ещё на этапе компиляции,
    # поэтому чтение падает UnboundLocalError до присваивания — и daemon-поток
    # монитора умирает после первого же цикла, молча и без перезапуска.
    global _peak_active_checks, _last_history_cleanup
    monitor_logger.debug("Monitor loop started")
    cycle_count = 0
    ping_interval = 10
    fping_path = _find_fping()
    if fping_path:
        monitor_logger.info("Using fping for batch ICMP monitoring")
    elif sys.platform == "linux":
        monitor_logger.warning("fping is unavailable; using individual ICMP probes")
    while not _monitor_stop_event.is_set() and not _monitor_stop_flag:
        cycle_count += 1
        start_time = time.monotonic()
        cycle_successful = True
        probe_stats = None
        monitor_logger.debug(f"Monitor cycle {cycle_count} starting")
        try:
            if app_instance is None or _executor is None:
                monitor_logger.error("Monitor not properly initialized")
                _monitor_stop_event.wait(5)
                continue

            # ---- ПОДГОТОВКА ДАННЫХ ДО ПОТОКОВ (ОДИН РАЗ ЗА ЦИКЛ) ----
            with app_instance.app_context():
                current_time = time.time()
                if current_time - _last_history_cleanup >= 3600:
                    configured_retention = get_setting(
                        "history_retention_days", QUALITY_RETENTION_DAYS
                    )
                    retention_days = max(1, min(configured_retention, 3650))
                    cutoff = datetime.datetime.now() - datetime.timedelta(
                        days=retention_days
                    )
                    db.session.query(DeviceHistory).filter(
                        DeviceHistory.timestamp < cutoff
                    ).delete(synchronize_session=False)
                    db.session.query(DeviceQualityHistory).filter(
                        DeviceQualityHistory.timestamp < cutoff
                    ).delete(synchronize_session=False)
                    db.session.commit()
                    _last_history_cleanup = current_time
                    monitor_logger.info(
                        f"History cleanup completed: retention={retention_days} days"
                    )

                devices = (
                    Device.query.options(joinedload(Device.ips), joinedload(Device.network_identity))
                    .filter_by(monitoring_enabled=True)
                    .all()
                )
                monitor_logger.info(
                    f"Found {len(devices)} devices with monitoring enabled"
                )
                if not devices:
                    with _monitor_health_lock:
                        _monitor_health.update(_MONITOR_HEALTH_DEFAULTS)
                    _monitor_stop_event.wait(5)
                    continue

                device_ips = {}
                for dev in devices:
                    device_ips[dev.id] = monitoring_addresses(dev)

                # Снимок состояния "как было" — берём его из ЭТИХ ЖЕ объектов
                # (они уже в памяти после запроса выше, второй поход в БД не
                # нужен). Используется ниже вместо time-based дебаунса, чтобы
                # решить, какие устройства реально нужно писать в БД — вместо
                # того, чтобы гонять батч-запрос на ВСЕ устройства каждый цикл.
                prev_status_by_id = {dev.id: dev.status for dev in devices}
                prev_quality_by_id = {dev.id: dev.quality_status for dev in devices}

                # Пороги качества по профилям — один раз на весь цикл, а не по
                # запросу на устройство. profiles_by_id ключуется ПО ID
                # ПРОФИЛЯ (не устройства): у устройства с quality_profile_id=NULL
                # берём default_thresholds — так дефолт применяется даже если
                # админ сменил, какой профиль дефолтный, между циклами.
                profiles_by_id, default_thresholds = get_device_thresholds_map()
                thresholds_by_device = {
                    dev.id: profiles_by_id.get(
                        dev.quality_profile_id, default_thresholds
                    )
                    for dev in devices
                }

                ping_count = get_setting("ping_count", 4)
                ping_interval = get_setting("ping_interval", 10)
                ping_timeout = get_float_setting("ping_timeout", 1.0)

            # ---- ФУНКЦИЯ ПРОВЕРКИ ----
            def _check_device(dev_id, ips, pcnt, samples=None):
                if not ips:
                    return (
                        dev_id,
                        "down",
                        {
                            "addresses": [],
                            "samples": 0,
                            "loss_percent": 100.0,
                            "latencies": [],
                            "jitter_values": [],
                        },
                    )

                address_results = []
                for ip in ips:
                    if samples is None:
                        latencies, sent = ping_host(ip, pcnt, ping_timeout)
                    else:
                        latencies, sent = samples[ip]
                    address_results.append(
                        {"ip": ip, "latencies": latencies, "sent": sent}
                    )

                up_count = sum(1 for item in address_results if item["latencies"])
                if up_count == len(address_results):
                    status = "up"
                elif up_count > 0:
                    status = "partial"
                else:
                    status = "down"

                all_latencies = [
                    v for item in address_results for v in item["latencies"]
                ]
                total_sent = sum(item["sent"] for item in address_results)
                total_received = len(all_latencies)
                loss_percent = (
                    ((total_sent - total_received) / total_sent * 100.0)
                    if total_sent
                    else 100.0
                )
                jitter_values = []
                for item in address_results:
                    vals = item["latencies"]
                    # Джиттер здесь — mean absolute successive difference (среднее
                    # абсолютное изменение RTT между соседними пингами), а НЕ RFC
                    # 3550/стандарт Cisco IPSLA (там своя сглаживающая формула).
                    # Для внутренней сравнительной статистики (better/worse на
                    # ЭТОЙ карте) это нормально, но цифра НЕ будет буквально
                    # совпадать с тем, что покажет Zabbix/Cisco для того же
                    # линка — методика другая, не баг. В UI поэтому явно подписано
                    # "Джиттер (среднее изменение RTT)", см. i18n modal.quality.jitter.
                    jitter_values.extend(
                        abs(vals[i] - vals[i - 1]) for i in range(1, len(vals))
                    )

                return (
                    dev_id,
                    status,
                    {
                        "addresses": address_results,
                        "samples": total_sent,
                        "loss_percent": loss_percent,
                        "latencies": all_latencies,
                        "jitter_values": jitter_values,
                    },
                )

            if fping_path:
                probe_started = time.monotonic()
                measurements = probe_addresses(
                    fping_path,
                    (ip for ips in device_ips.values() for ip in ips),
                    ping_count,
                    ping_timeout,
                    _monitor_stop_event,
                )
                if measurements is None:
                    break
                samples = measurements.samples
                probe_stats = {
                    "backend": "fping",
                    "targets": measurements.target_count,
                    "packets": ping_count,
                    "send_seconds": measurements.send_seconds,
                    "elapsed": round(time.monotonic() - probe_started, 2),
                }
                if measurements.errors:
                    cycle_successful = False
                    examples = "; ".join(measurements.errors[:3])
                    monitor_logger.error(
                        f"fping reported {len(measurements.errors)} errors: {examples}"
                    )
                results = [
                    _check_device(dev_id, ips, ping_count, samples)
                    for dev_id, ips in device_ips.items()
                    if all(ip in samples for ip in ips)
                ]
            else:
                _sync_executor_size(_compute_max_workers())
                results = _poll_individual_checks(
                    _build_device_checks(devices, device_ips, ping_count),
                    _check_device,
                )
                cycle_successful = len(results) == len(device_ips)
            if _monitor_stop_event.is_set():
                break

            # ---- ОБРАБОТКА ИЗМЕНЕНИЙ ----
            current_time = time.time()
            # Сгруппируем emit по комнатам карт: room -> список статусов
            emits_by_room = {}

            with _lock, app_instance.app_context():
                # Сначала считаем, кому вообще нужна запись в БД — БЕЗ единого
                # похода в БД, сравнивая с prev_status_by_id/prev_quality_by_id,
                # снятыми в начале ЭТОГО ЖЕ цикла. Раньше вместо этого
                # сравнения использовался time-based фильтр
                # (`current_time - last_emit_time >= 0.5`), который при
                # обычном ping_interval (секунды-десятки секунд, всегда
                # заведомо больше 0.5с) включал вообще ВСЕ устройства каждый
                # цикл — то есть Device.query.filter(Device.id.in_(...))
                # тянул из БД все 515 устройств на каждом цикле независимо от
                # того, изменилось ли у них хоть что-то.
                #
                # _record_quality_sample вызываем для КАЖДОГО устройства с
                # metrics ВСЕГДА (не только для тех, кто попадёт в
                # needs_db_update) — она копит скользящее окно и сама решает
                # раз в QUALITY_PERSIST_SECONDS, писать ли строку в
                # device_quality_history. Если звать её только для "реально
                # изменившихся", стабильные (good, никогда не флапающие)
                # устройства вообще перестали бы попадать в историю качества —
                # а это как раз самый частый и самый важный для трендов случай.
                # Drop rolling state for devices that are no longer monitored
                # (disabled/deleted). Otherwise re-enabling a device can resurrect
                # stale loss/jitter samples and produce a phantom quality alarm.
                active_ids = set(prev_status_by_id)
                for stale_id in list(_quality_windows):
                    if stale_id not in active_ids:
                        _quality_windows.pop(stale_id, None)
                        _quality_last_persist.pop(stale_id, None)

                needs_db_update = set()
                computed = {}
                for dev_id, new_status, metrics in results:
                    if dev_id not in prev_status_by_id:
                        continue  # устройство удалили/выключили из мониторинга уже после начала цикла

                    status_changed = prev_status_by_id[dev_id] != new_status
                    thresholds = thresholds_by_device.get(dev_id, default_thresholds)

                    quality = q_latency = q_jitter = q_loss = None
                    quality_changed = False
                    history_persisted = False
                    first_quality_sample = False
                    if metrics:
                        if new_status == "down":
                            # Full outage is an availability state, not a quality
                            # sample. Drop the old rolling window before it can
                            # contaminate the post-recovery quality calculation.
                            _reset_quality_window(dev_id)
                            quality = "unknown"
                            q_latency = q_jitter = q_loss = None
                            history_persisted = False
                        else:
                            first_quality_sample = dev_id not in _quality_windows
                            # Calculate before _record_quality_sample() because that
                            # function resets the window when it persists the 5-minute
                            # aggregate. This keeps live classification and persisted
                            # history based on the same rolling data.
                            current_quality = _quality_from_metrics(metrics, thresholds)
                            live = _live_quality_from_window(
                                dev_id, metrics, thresholds
                            )
                            history_persisted = _record_quality_sample(
                                dev_id, metrics, current_time, thresholds
                            )
                            if live is not None:
                                # После накопления окна качество считаем по полному
                                # окну: так loss/jitter не реагируют на единичный
                                # пакет.
                                quality, q_latency, q_jitter, q_loss = live
                            else:
                                # До накопления 100 samples НЕ блокируем latency/jitter:
                                # иначе после изменения профиля (например bad latency
                                # = 20 ms) устройство с RTT 39 ms оставалось бы старым
                                # "good" до 100-го пакета. Потери на коротком окне
                                # намеренно игнорируем, чтобы 1 потерянный пакет из 4
                                # не давал ложный alarm.
                                warmup_metrics = dict(metrics)
                                warmup_metrics["samples"] = len(
                                    metrics.get("latencies", [])
                                )
                                warmup_quality = _quality_from_metrics(
                                    warmup_metrics, thresholds
                                )
                                quality, q_latency, q_jitter, _ = warmup_quality
                                q_loss = current_quality[3]
                                if current_quality[0] == "good":
                                    quality = "good"
                                elif warmup_quality[0] == "good":
                                    quality = prev_quality_by_id.get(dev_id, "unknown")
                                    q_latency = q_jitter = q_loss = None
                        quality_changed = prev_quality_by_id.get(dev_id) != quality
                        first_quality_sample = first_quality_sample and q_loss is not None

                    # Пишем в саму Device (не в историю — та копится выше
                    # независимо), только когда есть реальный повод:
                    # - status_changed — очевидно, нужно;
                    # - quality_changed — категория качества реально сменилась;
                    # - history_persisted — 5-минутное окно закрылось, обновляем
                    #   "живые" числа в БД, чтобы они не зависали на значении
                    #   пятиминутной (или более старой) давности для карточки
                    #   устройства при обычной загрузке страницы — но НЕ на
                    #   каждый цикл (10с), а раз в QUALITY_PERSIST_SECONDS.
                    # Микро-колебания latency (2.1 -> 2.2ms) без флипа категории
                    # и без закрытия окна теперь НЕ вызывают UPDATE/commit —
                    # раньше квалити-поля (в т.ч. quality_last_check) писались в
                    # Device на КАЖДОМ цикле для любого устройства с metrics,
                    # то есть по факту на каждом цикле для всех живых устройств.
                    publish_update = status_changed or quality_changed or first_quality_sample
                    if publish_update or history_persisted:
                        needs_db_update.add(dev_id)
                        computed[dev_id] = (
                            new_status,
                            quality,
                            q_latency,
                            q_jitter,
                            q_loss,
                            status_changed,
                            publish_update,
                        )

                if needs_db_update:
                    devices_by_id = {
                        d.id: d
                        for d in Device.query.filter(
                            Device.id.in_(needs_db_update)
                        ).all()
                    }

                    history_entries = []
                    for dev_id, values in computed.items():
                        (
                            new_status,
                            quality,
                            q_latency,
                            q_jitter,
                            q_loss,
                            status_changed,
                            publish_update,
                        ) = values
                        device = devices_by_id.get(dev_id)
                        if not device or not device.monitoring_enabled:
                            continue

                        if quality is not None:
                            device.quality_status = quality
                            device.quality_latency_ms = q_latency
                            device.quality_jitter_ms = q_jitter
                            device.quality_loss_percent = q_loss
                            device.quality_last_check = datetime.datetime.now()

                        if status_changed:
                            history_entries.append(
                                DeviceHistory(
                                    device_id=device.id,
                                    old_status=device.status,
                                    new_status=new_status,
                                )
                            )
                            device.status = new_status
                            if new_status == "up":
                                device.acknowledged = False
                                # Write the reset even if an acknowledgment was set
                                # after this session loaded the device.
                                flag_modified(device, "acknowledged")
                            device.last_check = datetime.datetime.now()
                            monitor_logger.info(
                                f"Device {dev_id} status change -> {new_status}"
                            )

                        # Publish the first measurement after startup and any
                        # changes in availability or quality class.
                        if publish_update:
                            room = f"map_{device.map_id}"
                            emits_by_room.setdefault(room, []).append(
                                {
                                    "id": device.id,
                                    "status": device.status,
                                    "quality_status": device.quality_status,
                                    "quality_latency_ms": device.quality_latency_ms,
                                    "quality_jitter_ms": device.quality_jitter_ms,
                                    "quality_loss_percent": device.quality_loss_percent,
                                    "map_id": device.map_id,
                                    **({"acknowledged": False} if status_changed and new_status == "up" else {}),
                                }
                            )

                    if history_entries:
                        db.session.add_all(history_entries)
                    db.session.commit()

            # Emit ОДНИМ сообщением на комнату
            for room, statuses in emits_by_room.items():
                invalidate_map_elements_cache(statuses[0]["map_id"])
                socketio.emit("device_status_batch", statuses, room=room)

            if not emits_by_room:
                monitor_logger.debug("No status changes this cycle")

        except OSError as e:
            cycle_successful = False
            monitor_logger.error(f"Monitor cycle failed: {e}")
        except Exception as e:
            cycle_successful = False
            monitor_logger.error(f"Monitor error: {e}")
            monitor_logger.exception("Monitor error")

        elapsed = time.monotonic() - start_time
        _record_monitor_health(elapsed, ping_interval, cycle_successful, probe_stats)
        interval_ratio = (elapsed / ping_interval * 100.0) if ping_interval > 0 else 0.0
        with _active_checks_lock:
            peak_active_checks = _peak_active_checks
            active_checks_now = _active_checks
            _peak_active_checks = 0

        monitored_count = len(devices) if "devices" in locals() and devices else 0
        if fping_path:
            if probe_stats:
                detail = (
                    f"backend=fping, targets={probe_stats['targets']}, "
                    f"packets_per_target={probe_stats['packets']}, "
                    f"probe_seconds={probe_stats['elapsed']:.2f}"
                )
            else:
                detail = "backend=fping"
        else:
            detail = (
                f"backend=individual, workers={_executor_worker_count}, "
                f"peak_active_checks={peak_active_checks}, active_now={active_checks_now}"
            )
        if interval_ratio > 100.0:
            monitor_logger.warning(
                f"Monitor cycle {cycle_count} exceeded interval: "
                f"{elapsed:.2f}s > {ping_interval}s ({interval_ratio:.0f}%); "
                f"devices={monitored_count}, {detail}"
            )
        elif interval_ratio >= 80.0:
            monitor_logger.warning(
                f"Monitor cycle {cycle_count} is near interval limit: "
                f"{elapsed:.2f}s / {ping_interval}s ({interval_ratio:.0f}%); "
                f"devices={monitored_count}, {detail}"
            )
        elif interval_ratio >= 50.0:
            monitor_logger.warning(
                f"Monitor cycle {cycle_count} took {elapsed:.2f}s / "
                f"{ping_interval}s ({interval_ratio:.0f}%); devices={monitored_count}, "
                f"{detail}"
            )
        else:
            monitor_logger.debug(
                f"Cycle completed in {elapsed:.2f}s / {ping_interval}s "
                f"({interval_ratio:.0f}%), devices={monitored_count}, "
                f"{detail}, "
                f"sleeping {max(0, ping_interval - elapsed):.2f}s"
            )

        sleep_time = max(0, ping_interval - elapsed)
        _monitor_stop_event.wait(sleep_time)

    monitor_logger.info("Monitor loop terminated")
