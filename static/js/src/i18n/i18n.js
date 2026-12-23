/**
 * i18n для фронтенда (Фаза 2).
 *
 * Сам рантайм t() определён в static/js/src/app-init.js — это ПЛОСКИЙ скрипт,
 * он грузится раньше бандлов (map.min.js/modal.min.js) и раньше base.min.js,
 * поэтому window.t доступен и не-модульному base.js, и ES-модулям. Здесь только
 * тонкая обёртка-реэкспорт, чтобы модули писали `import { t } from '.../i18n.js'`.
 *
 * Словарь приходит синхронно от сервера в window.__I18N__ (инъекция в base.html,
 * см. inject_globals → js_i18n). Никакого fetch — нет гонки и мигания сырых ключей.
 */

export function t(key, params) {
    return typeof window.t === 'function' ? window.t(key, params) : key;
}

export function getLocale() {
    return typeof window.getLocale === 'function' ? window.getLocale()
        : (typeof document !== 'undefined' && document.documentElement?.lang) || 'ru';
}

/** Display localized API messages and handle native browser failures. */
export function publicErrorMessage(error, fallback = t('common.operationFailed')) {
    const raw = typeof error === 'string' ? error : error?.message;
    const message = typeof raw === 'string' ? raw.trim() : '';
    if (message === 'password_change_required') return t('common.passwordChangeRequired');
    if (message === 'unauthorized') return t('common.sessionExpired');
    if (!message || ['TypeError', 'SyntaxError', 'ReferenceError', 'AbortError'].includes(error?.name)
        || message.startsWith('<') || message.startsWith('{')) return fallback;
    const russian = /[а-яё]/i.test(message);
    return russian !== getLocale().startsWith('en') ? message : fallback;
}
