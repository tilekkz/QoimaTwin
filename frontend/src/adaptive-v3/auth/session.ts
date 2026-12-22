/**
 * Client-side session helper for QoimaTwin V3 bearer-token authentication.
 * Stores the active session in sessionStorage only (never localStorage) and never
 * logs or renders the raw access_token.
 */
import { samplePath } from './samples';

export const SESSION_STORAGE_KEY = 'qoima.v3.auth.v1';
export const DEFAULT_NEXT = 'home-v3.html';

export interface AuthSession {
  access_token: string;
  username: string;
  role: string;
  expires_at: number;
}

export type ServerAuthState = 'disabled' | 'signed-in' | 'signed-out' | 'unreachable';

const PAGE_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.html$/i;

function getStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function clearSession(): void {
  try {
    getStorage()?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* ignore storage access errors */
  }
}

export function saveSession(session: AuthSession): void {
  const payload: AuthSession = {
    access_token: session.access_token,
    username: session.username,
    role: session.role,
    expires_at: session.expires_at,
  };
  try {
    getStorage()?.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

export function currentSession(now: number = Date.now()): AuthSession | null {
  const storage = getStorage();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      clearSession();
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.access_token !== 'string' ||
      !rec.access_token ||
      typeof rec.username !== 'string' ||
      !rec.username ||
      typeof rec.role !== 'string' ||
      !rec.role ||
      typeof rec.expires_at !== 'number' ||
      !Number.isFinite(rec.expires_at)
    ) {
      clearSession();
      return null;
    }
    if (rec.expires_at <= now) {
      clearSession();
      return null;
    }
    return {
      access_token: rec.access_token,
      username: rec.username,
      role: rec.role,
      expires_at: rec.expires_at,
    };
  } catch {
    clearSession();
    return null;
  }
}

/**
 * Allows only same-origin relative paths starting with '/' (not '//') or a plain
 * page name ending in '.html' (with optional query/hash). Blocks schemes, '//',
 * backslashes, control characters, and redirects back to login-v3.html.
 */
export function sanitizeNext(raw: string | null | undefined, fallback: string = DEFAULT_NEXT): string {
  if (!raw) return fallback;
  const candidate = raw.trim();
  if (!candidate) return fallback;
  if (/[\u0000-\u001f\u007f\\]/.test(candidate)) return fallback;
  if (candidate.startsWith('//') || candidate.includes('://')) return fallback;

  const pathPart = candidate.split(/[?#]/, 1)[0];
  let allowed = false;
  if (candidate.startsWith('/')) {
    allowed = true;
  } else if (PAGE_NAME_RE.test(pathPart) && !pathPart.includes('..')) {
    allowed = true;
  }
  if (!allowed) return fallback;

  try {
    const resolved = new URL(candidate, 'http://qoima.local/');
    if (resolved.origin !== 'http://qoima.local') return fallback;
    if (resolved.pathname === '/login-v3.html') return fallback;
  } catch {
    return fallback;
  }
  return candidate;
}

export function currentRelativePath(): string {
  if (typeof location === 'undefined') return `/${DEFAULT_NEXT}`;
  return `${location.pathname}${location.search}`;
}

export function loginUrlFor(next?: string): string {
  const safe = sanitizeNext(next, '');
  return safe ? `login-v3.html?next=${encodeURIComponent(safe)}` : 'login-v3.html';
}

function resolvePathname(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const base = typeof location !== 'undefined' ? location.href : 'http://qoima.local/';
    return new URL(raw, base).pathname;
  } catch {
    return raw;
  }
}

function isOnLoginPage(): boolean {
  if (typeof location === 'undefined') return false;
  return location.pathname === '/login-v3.html' || location.pathname.endsWith('/login-v3.html');
}

async function authorizedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const session = currentSession();
  let res: Response;
  if (session) {
    const headers = new Headers(
      init?.headers ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has('authorization')) {
      headers.set('Authorization', `Bearer ${session.access_token}`);
    }
    res = await fetch(input, { ...init, headers });
  } else {
    res = init !== undefined ? await fetch(input, init) : await fetch(input);
  }

  // A proxy in front of a stopped backend answers 502/504; for the page that is the same as no connection.
  if (res.status === 502 || res.status === 504) throw new Error('API недоступен');
  return res;
}

/**
 * Authenticated fetch wrapper for /api/v3/* calls.
 * Adds Authorization: Bearer <token> when a non-expired session exists.
 * On 401 from any /api/v3/* path other than login, clears the session and redirects
 * to login-v3.html?next=<current relative path+query>.
 * Reads of a stored example fall back to its static copy when the API is down or does not have it.
 */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const pathname = resolvePathname(input);
  const sample = (init?.method ?? 'GET') === 'GET' ? samplePath(pathname) : null;
  let res: Response;
  try {
    res = await authorizedFetch(input, init);
  } catch (error) {
    if (!sample || init?.signal?.aborted) throw error;
    return fetch(sample);
  }
  if (res.status === 404 && sample) return fetch(sample);
  if (res.status === 401 && pathname.startsWith('/api/v3/') && pathname !== '/api/v3/auth/login') {
    clearSession();
    if (typeof location !== 'undefined' && !isOnLoginPage()) {
      const next = currentRelativePath();
      location.assign(`login-v3.html?next=${encodeURIComponent(next)}`);
    }
  }
  return res;
}

/**
 * Best-effort token revocation via POST /api/v3/auth/logout, then clears local
 * session and navigates to login-v3.html.
 */
export async function logout(): Promise<void> {
  const session = currentSession();
  try {
    if (session) {
      await fetch('/api/v3/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
    }
  } catch {
    /* best-effort logout */
  } finally {
    clearSession();
    if (typeof location !== 'undefined') {
      location.assign('login-v3.html');
    }
  }
}

/**
 * Non-throwing auth status probe via GET /api/v3/auth/me.
 * Never triggers redirects; returns 'unreachable' on network/non-JSON/404/5xx errors.
 */
export async function probeServerAuth(fetcher: typeof fetch = fetch): Promise<ServerAuthState> {
  const session = currentSession();
  const headers: Record<string, string> = {};
  if (session) {
    headers.Authorization = `Bearer ${session.access_token}`;
  }
  let res: Response;
  try {
    res = await fetcher('/api/v3/auth/me', { headers, cache: 'no-store' });
  } catch {
    return 'unreachable';
  }
  if (res.status === 401) {
    return 'signed-out';
  }
  if (!res.ok) {
    return 'unreachable';
  }
  try {
    const data: unknown = await res.json();
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const authFlag = (data as Record<string, unknown>).authenticated;
      if (authFlag === true) return 'signed-in';
      if (authFlag === false) return 'disabled';
    }
  } catch {
    /* ignore non-JSON responses such as static preview fallback */
  }
  return 'unreachable';
}
