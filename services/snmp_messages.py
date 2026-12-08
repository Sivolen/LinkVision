"""Translate public SNMP failures at the API boundary, including stored jobs."""

from flask_babel import get_locale


MESSAGES = {
    "Discovery already running": "Поиск соседей на этом устройстве уже выполняется.",
    "No eligible devices: check SNMP settings, address policy and running jobs": "Нет устройств, доступных для поиска. Проверьте SNMP-доступ и разрешённые сети или дождитесь завершения уже запущенного поиска.",
    "A discovery batch is already running on this map": "На этой карте уже выполняется поиск топологии.",
    "Neighbor discovery incomplete; no neighbors obtained": "Не удалось завершить поиск: один из протоколов LLDP/CDP вернул ошибку, а другой не вернул соседей. Причина отказа записана в snmp.log.",
    "LLDP and CDP requests timed out": "Устройство не ответило на SNMP-запросы LLDP и CDP. Проверьте SNMP-доступность из карточки, UDP-порт, community или профиль SNMPv3 и ограничения доступа на оборудовании.",
    "Discovery failed; check SNMP access and protocol support": "Фоновый поиск соседей завершился с ошибкой. Проверьте журнал сервера: SNMP discovery worker failed.",
    "Interface refresh failed; verify SNMP access and interface identity": "Не удалось обновить интерфейсы. Проверьте SNMP-доступ и журнал сервера.",
    "Discovery worker stopped; retry the operation": "Фоновая задача была прервана. Запустите поиск соседей повторно.",
    "Access denied": "Недостаточно прав или карта заблокирована. Проверьте права редактирования и замок на панели карты.",
    "Allowed SNMP networks are not configured": "Не заданы разрешённые сети SNMP. В глобальных настройках SNMP укажите подсети управления в формате CIDR, например 10.0.0.0/8, и сохраните настройки.",
    "Management address is outside allowed SNMP networks": "Адрес управления устройства не входит в разрешённые сети SNMP. Проверьте выбранный адрес в карточке устройства и список подсетей в глобальных настройках SNMP.",
    "Device has no management address": "У устройства нет адреса для SNMP. Добавьте IP-адрес в карточке или укажите отдельный адрес управления в настройках SNMP устройства.",
    "Invalid management address": "Указан некорректный IP-адрес управления. Проверьте адрес в карточке устройства.",
    "SNMP is disabled": "SNMP отключён. Проверьте глобальные настройки и режим SNMP устройства.",
    "SNMP community is required": "Укажите и сохраните community в глобальных или индивидуальных настройках SNMP.",
    "SNMPv3 username is required": "Укажите имя пользователя SNMPv3.",
    "SNMPv3 passphrases must contain at least 8 characters": "Пароли SNMPv3 должны содержать минимум 8 символов.",
    "Invalid SNMP configuration": "Проверьте значения в настройках SNMP.",
    "SNMP request failed: timeout, access policy or agent error": "Устройство не ответило на SNMP-запрос или отклонило его. Проверьте доступность, версию протокола и учётные данные.",
    "SNMP request timed out or transport is unavailable": "Истекло время ожидания SNMP. Проверьте сеть и доступность UDP-порта устройства.",
    "SNMP operation exceeded time limit": "Превышено время выполнения SNMP-запроса. Повторите попытку.",
    "LLDP and CDP could not be read; previous results preserved": "Не удалось получить LLDP/CDP. Проверьте поддержку протоколов и права SNMP на чтение таблиц соседей.",
    "Discovery has changed": "Результаты поиска обновились. Обновите список и повторите действие.",
    "Discovery has changed; refresh results": "Результаты поиска обновились. Обновите список и повторите действие.",
    "SNMP capacity reached": "Все слоты SNMP заняты. Повторите попытку позже.",
    "SNMP connection check capacity reached": "Выполняется слишком много проверок SNMP. Повторите попытку позже.",
}


def localize_errors(value):
    if str(get_locale()).startswith("en"):
        return value
    if isinstance(value, list):
        return [localize_errors(item) for item in value]
    if isinstance(value, dict):
        return {
            key: (
                MESSAGES.get(item, "Не удалось выполнить операцию SNMP. Проверьте настройки и повторите попытку.")
                if key == "error" and isinstance(item, str) and item
                else localize_errors(item)
            )
            for key, item in value.items()
        }
    return value
