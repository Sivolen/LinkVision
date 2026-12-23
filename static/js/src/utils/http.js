/**
 * HTTP Utility Module
 * Единый HTTP-слой для всех API-запросов
 * Заменяет дублирующиеся паттерны fetch + CSRF-заголовки
 */

import { getCsrfToken } from './csrf.js';
import { publicErrorMessage, t } from '../i18n/i18n.js';

/**
 * Базовая функция запроса
 */
async function request(method, url, body, signal) {
    const opts = {
        method, signal,
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': getCsrfToken() },
    };
    if (body !== undefined) opts.body = JSON.stringify(body);
    
    const res = await fetch(url, opts);
    
    // 401 — перенаправление на логин
    if (res.status === 401) {
        window.location.href = '/auth/login';
        throw new Error(t('common.sessionExpired'));
    }
    
    // Ошибка ответа
    if (!res.ok) {
        const payload = res.headers.get('content-type')?.includes('application/json')
            ? await res.json().catch(() => null) : null;
        throw new Error(publicErrorMessage(payload?.error, t('toast.httpErrorShort', { status: res.status })));
    }
    
    // Парсим JSON если контент-тип соответствует
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
        return res.json();
    }
    return null;
}

/**
 * GET запрос
 */
export async function httpGet(url) {
    return request('GET', url);
}

/**
 * POST запрос с телом
 */
export async function httpPost(url, body) {
    return request('POST', url, body);
}

/**
 * PUT запрос с телом
 */
export async function httpPut(url, body, signal) {
    return request('PUT', url, body, signal);
}

/**
 * DELETE запрос
 */
export async function httpDelete(url) {
    return request('DELETE', url);
}

/**
 * Экспортируем объект http
 */
export const http = {
    get:  httpGet,
    post: httpPost,
    put:  httpPut,
    del:  httpDelete,
};
