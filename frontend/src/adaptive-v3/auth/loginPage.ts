/**
 * Login page controller for QoimaTwin V3 (login-v3.html).
 * Submits credentials to POST /api/v3/auth/login, stores the returned bearer
 * session in sessionStorage, and redirects to a sanitized ?next= destination.
 */
import './login.css';
import { DEFAULT_NEXT, sanitizeNext, saveSession } from './session';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const form = $<HTMLFormElement>('lg-form');
const usernameInput = $<HTMLInputElement>('lg-username');
const passwordInput = $<HTMLInputElement>('lg-password');
const submitBtn = $<HTMLButtonElement>('lg-submit');
const msgEl = $('lg-msg');

const nextTarget = sanitizeNext(new URLSearchParams(location.search).get('next'), DEFAULT_NEXT);
let submitting = false;

function clearMessage(): void {
  msgEl.hidden = true;
  msgEl.replaceChildren();
  delete msgEl.dataset.kind;
}

function showMessage(text: string, kind: 'error' | 'info' = 'error', linkHref?: string, linkLabel?: string): void {
  msgEl.dataset.kind = kind;
  msgEl.replaceChildren(document.createTextNode(text));
  if (linkHref && linkLabel) {
    msgEl.append(document.createElement('br'));
    const a = document.createElement('a');
    a.className = 'lg-next-link';
    a.href = linkHref;
    a.textContent = linkLabel;
    msgEl.append(a);
  }
  msgEl.hidden = false;
}

function setSubmitting(busy: boolean): void {
  submitting = busy;
  submitBtn.disabled = busy;
  submitBtn.setAttribute('aria-busy', String(busy));
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting) return;

  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  if (!username || !password) {
    showMessage('Введите логин и пароль.', 'error');
    if (!username) usernameInput.focus();
    else passwordInput.focus();
    return;
  }

  clearMessage();
  setSubmitting(true);

  let res: Response;
  try {
    res = await fetch('/api/v3/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      cache: 'no-store',
    });
  } catch {
    setSubmitting(false);
    showMessage('API недоступен. Запустите бэкенд и повторите.', 'error');
    return;
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (res.status === 401) {
    setSubmitting(false);
    showMessage('Неверный логин или пароль', 'error');
    return;
  }

  if (res.status === 503) {
    setSubmitting(false);
    const errCode =
      typeof body === 'object' &&
      body !== null &&
      typeof (body as { error?: { code?: unknown } }).error?.code === 'string'
        ? (body as { error: { code: string } }).error.code
        : '';
    if (errCode === 'auth_disabled') {
      showMessage(
        'Вход на сервере отключён (локальная разработка). Можно работать без входа.',
        'info',
        nextTarget,
        'Продолжить без входа',
      );
      return;
    }
    showMessage('Сервер аутентификации временно недоступен. Повторите позже.', 'error');
    return;
  }

  if (!res.ok) {
    setSubmitting(false);
    showMessage(`Ошибка входа (HTTP ${res.status}). Повторите попытку.`, 'error');
    return;
  }

  const data = body as {
    access_token?: unknown;
    username?: unknown;
    role?: unknown;
    expires_in?: unknown;
  } | null;

  if (
    !data ||
    typeof data.access_token !== 'string' ||
    !data.access_token ||
    typeof data.username !== 'string' ||
    !data.username ||
    typeof data.role !== 'string' ||
    !data.role
  ) {
    setSubmitting(false);
    showMessage('Некорректный ответ сервера при входе.', 'error');
    return;
  }

  const ttlSec =
    typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 8 * 3600;

  saveSession({
    access_token: data.access_token,
    username: data.username,
    role: data.role,
    expires_at: Date.now() + ttlSec * 1000,
  });

  location.assign(nextTarget);
});
