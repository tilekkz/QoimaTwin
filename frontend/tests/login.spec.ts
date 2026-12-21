import { test, expect, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import {
  DEFAULT_NEXT,
  SESSION_STORAGE_KEY,
  sanitizeNext,
} from '../src/adaptive-v3/auth/session';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const kpiFixtureDir = new URL('./fixtures/coordinator-run/', import.meta.url);
const kpiMeta = JSON.parse(readFileSync(new URL('backend-kpis.json', kpiFixtureDir), 'utf8')) as { run_id: string };
const advisoryFixtureDir = new URL('./fixtures/offer-plan/evaluated-noop/', import.meta.url);
const advisoryResult = JSON.parse(
  readFileSync(new URL('api/result.json', advisoryFixtureDir), 'utf8'),
) as { planning_id: string };

async function routeApiDefaults(
  page: Page,
  authMe: { status: number; body: Record<string, unknown> } = {
    status: 401,
    body: { status: 'failed', error: { code: 'unauthorized', message: 'Missing bearer token' } },
  },
): Promise<void> {
  // Catch-all registered first (Playwright evaluates routes LIFO): no /api/** call can leak to the Vite proxy.
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'failed',
        error: { code: 'not_found', message: 'Unstubbed API route' },
      }),
    }),
  );
  await page.route('**/api/v3/auth/me', (route) =>
    route.fulfill({
      status: authMe.status,
      contentType: 'application/json',
      body: JSON.stringify(authMe.body),
    }),
  );
  await page.route('**/api/v3/auth/logout', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ revoked: true }),
    }),
  );
}

async function routeKpiRun(
  page: Page,
  runId: string,
  onRequest?: (authHeader: string | undefined, url: string) => void,
): Promise<void> {
  await page.route(`**/api/v3/coordinator-runs/${runId}**`, (route) => {
    const req = route.request();
    onRequest?.(req.headers()['authorization'], req.url());
    const rest = new URL(req.url()).pathname.split(runId)[1];
    const rel =
      rest === ''
        ? 'status.json'
        : rest === '/manifest'
          ? 'manifest.json'
          : rest === '/checkpoint'
            ? 'checkpoint.json'
            : rest.startsWith('/files/')
              ? `files/${rest.slice(7)}.json`
              : '';
    const fileUrl = rel ? new URL('api/' + rel, kpiFixtureDir) : null;
    if (fileUrl && existsSync(fileUrl)) {
      return route.fulfill({ contentType: 'application/json', body: readFileSync(fileUrl) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
}

test('1. unit: sanitizeNext accepts safe same-origin targets and rejects open redirects', () => {
  expect(sanitizeNext(null)).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('/kpi-v3.html?run=abc')).toBe('/kpi-v3.html?run=abc');
  expect(sanitizeNext('kpi-v3.html?run=abc#top')).toBe('kpi-v3.html?run=abc#top');
  expect(sanitizeNext('advisory-v3.html')).toBe('advisory-v3.html');

  expect(sanitizeNext('//evil.example')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('//evil.example/kpi-v3.html')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('https://evil.example')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('https://evil.example/home-v3.html')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('http://evil.example')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('javascript:alert(1).html')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('/\\evil.example')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('login-v3.html')).toBe(DEFAULT_NEXT);
  expect(sanitizeNext('/login-v3.html?next=home-v3.html')).toBe(DEFAULT_NEXT);
});

test('2. successful login stores session in sessionStorage, disables button while submitting, supports Enter, and redirects to sanitized next', async ({
  page,
}) => {
  await routeApiDefaults(page);
  const token = 'tok_secret_operator_12345';
  let releaseLogin: (() => void) | null = null;
  const loginHeld = new Promise<void>((resolve) => {
    releaseLogin = resolve;
  });

  await page.route('**/api/v3/auth/login', async (route) => {
    const body = route.request().postDataJSON() as { username: string; password: string };
    expect(body).toEqual({ username: 'op1', password: 'secret-password' });
    await loginHeld;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: token,
        token_type: 'bearer',
        username: 'op1',
        role: 'оператор',
        expires_in: 3600,
      }),
    });
  });

  await page.goto(`${baseURL}/login-v3.html?next=${encodeURIComponent('/kpi-v3.html?run=demo_check')}`, {
    waitUntil: 'load',
  });

  const userInput = page.getByLabel('Логин');
  const passInput = page.getByLabel('Пароль');
  const submitBtn = page.getByRole('button', { name: 'Войти' });

  await expect(userInput).toHaveAttribute('autocomplete', 'username');
  await expect(passInput).toHaveAttribute('autocomplete', 'current-password');

  await userInput.fill('op1');
  await passInput.fill('secret-password');
  await passInput.press('Enter');

  // Submit button must be disabled while request is in flight.
  await expect(submitBtn).toBeDisabled();

  const navPromise = page.waitForURL('**/kpi-v3.html?run=demo_check');
  releaseLogin!();
  await navPromise;

  const stored = await page.evaluate((key) => {
    const raw = sessionStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, SESSION_STORAGE_KEY);

  expect(stored).not.toBeNull();
  expect(stored.access_token).toBe(token);
  expect(stored.username).toBe('op1');
  expect(stored.role).toBe('оператор');
  expect(typeof stored.expires_at).toBe('number');
  expect(stored.expires_at).toBeGreaterThan(Date.now());

  // Shell nav shows username · role + Выйти and never exposes the raw token in DOM.
  await expect(page.locator('.qs-auth-user')).toHaveText('op1 · оператор');
  await expect(page.locator('.qs-auth-out')).toHaveText('Выйти');
  const bodyHtml = await page.evaluate(() => document.body.innerHTML);
  expect(bodyHtml).not.toContain(token);
});

test('3. 401 shows Russian error message and stores nothing', async ({ page }) => {
  await routeApiDefaults(page);
  await page.route('**/api/v3/auth/login', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'failed',
        error: { code: 'unauthorized', message: 'Invalid username or password' },
      }),
    }),
  );

  await page.goto(`${baseURL}/login-v3.html`, { waitUntil: 'load' });
  await page.getByLabel('Логин').fill('wrong');
  await page.getByLabel('Пароль').fill('badpass');
  await page.getByRole('button', { name: 'Войти' }).click();

  await expect(page.locator('#lg-msg')).toBeVisible();
  await expect(page.locator('#lg-msg')).toHaveText('Неверный логин или пароль');
  await expect(page.getByRole('button', { name: 'Войти' })).toBeEnabled();

  const stored = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_STORAGE_KEY);
  expect(stored).toBeNull();
});

test('4. 503 auth_disabled shows disabled message with link to next', async ({ page }) => {
  await routeApiDefaults(page, {
    status: 200,
    body: { authenticated: false, username: null, role: null },
  });
  await page.route('**/api/v3/auth/login', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'failed',
        error: { code: 'auth_disabled', message: 'Authentication is not configured' },
      }),
    }),
  );

  await page.goto(`${baseURL}/login-v3.html?next=${encodeURIComponent('kpi-v3.html')}`, {
    waitUntil: 'load',
  });
  await page.getByLabel('Логин').fill('any');
  await page.getByLabel('Пароль').fill('any');
  await page.getByRole('button', { name: 'Войти' }).click();

  await expect(page.locator('#lg-msg')).toBeVisible();
  await expect(page.locator('#lg-msg')).toContainText(
    'Вход на сервере отключён (локальная разработка). Можно работать без входа.',
  );
  await expect(page.locator('#lg-msg a.lg-next-link')).toHaveAttribute('href', 'kpi-v3.html');
});

test('5. network failure on login shows API unavailable message', async ({ page }) => {
  await routeApiDefaults(page);
  await page.route('**/api/v3/auth/login', (route) => route.abort('connectionrefused'));

  await page.goto(`${baseURL}/login-v3.html`, { waitUntil: 'load' });
  await page.getByLabel('Логин').fill('op1');
  await page.getByLabel('Пароль').fill('pass');
  await page.getByRole('button', { name: 'Войти' }).click();

  await expect(page.locator('#lg-msg')).toBeVisible();
  await expect(page.locator('#lg-msg')).toHaveText('API недоступен. Запустите бэкенд и повторите.');
});

test('6. malicious next (//evil.example, https://evil.example) falls back to home-v3.html', async ({
  page,
}) => {
  await routeApiDefaults(page);
  for (const evil of ['//evil.example', 'https://evil.example']) {
    await page.route('**/api/v3/auth/login', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'tok_safe_redirect',
          token_type: 'bearer',
          username: 'admin',
          role: 'администратор',
          expires_in: 3600,
        }),
      }),
    );

    await page.goto(`${baseURL}/login-v3.html?next=${encodeURIComponent(evil)}`, {
      waitUntil: 'load',
    });
    await page.getByLabel('Логин').fill('admin');
    await page.getByLabel('Пароль').fill('pw');
    const navPromise = page.waitForURL('**/home-v3.html');
    await page.getByRole('button', { name: 'Войти' }).click();
    await navPromise;
    expect(new URL(page.url()).origin).toBe(new URL(baseURL).origin);
    expect(new URL(page.url()).pathname).toBe('/home-v3.html');
    await page.unroute('**/api/v3/auth/login');
  }
});

test('7. kpi-v3.html sends Authorization: Bearer after login, redirects on 401 with next, and logout clears session', async ({
  page,
}) => {
  await routeApiDefaults(page);
  const token = 'tok_kpi_bearer_98765';
  const authHeaders: Array<string | undefined> = [];

  await page.route('**/api/v3/auth/login', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: token,
        token_type: 'bearer',
        username: 'ops_user',
        role: 'оператор',
        expires_in: 3600,
      }),
    }),
  );

  await routeKpiRun(page, kpiMeta.run_id, (auth) => authHeaders.push(auth));

  // Login and land on kpi-v3.html?run=<id>
  await page.goto(
    `${baseURL}/login-v3.html?next=${encodeURIComponent(`/kpi-v3.html?run=${kpiMeta.run_id}`)}`,
    { waitUntil: 'load' },
  );
  await page.getByLabel('Логин').fill('ops_user');
  await page.getByLabel('Пароль').fill('pass');
  await Promise.all([
    page.waitForURL(`**/kpi-v3.html?run=${kpiMeta.run_id}`),
    page.getByRole('button', { name: 'Войти' }).click(),
  ]);

  await expect(page.locator('#kpi-result')).toBeVisible();
  expect(authHeaders.length).toBeGreaterThan(0);
  for (const header of authHeaders) {
    expect(header).toBe(`Bearer ${token}`);
  }

  // Verify signed-in shell nav fits 1440px even with wide Linux fonts.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addStyleTag({
    content: '* { font-family: Verdana !important; letter-spacing: .5px !important; }',
  });
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(1440);
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);

  // Logout calls POST /api/v3/auth/logout with Bearer token, clears session, and redirects to login.
  let logoutAuth: string | undefined;
  await page.route('**/api/v3/auth/logout', (route) => {
    logoutAuth = route.request().headers()['authorization'];
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ revoked: true }),
    });
  });

  await Promise.all([
    page.waitForURL('**/login-v3.html'),
    page.locator('.qs-auth-out').click(),
  ]);
  expect(logoutAuth).toBe(`Bearer ${token}`);
  const afterLogout = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_STORAGE_KEY);
  expect(afterLogout).toBeNull();

  // Re-login, then simulate 401 from kpi API -> clears session and redirects to login with next.
  await page.unroute(`**/api/v3/coordinator-runs/${kpiMeta.run_id}**`);
  await page.route(`**/api/v3/coordinator-runs/${kpiMeta.run_id}**`, (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'failed',
        error: { code: 'unauthorized', message: 'Invalid or expired bearer token' },
      }),
    }),
  );

  await page.getByLabel('Логин').fill('ops_user');
  await page.getByLabel('Пароль').fill('pass');
  await Promise.all([
    page.waitForURL('**/home-v3.html'),
    page.getByRole('button', { name: 'Войти' }).click(),
  ]);

  const expectedNext = `/kpi-v3.html?run=${kpiMeta.run_id}`;
  await page.goto(`${baseURL}${expectedNext}`, { waitUntil: 'load' });
  await page.waitForURL((url) => url.pathname === '/login-v3.html');

  const redirectedUrl = new URL(page.url());
  expect(redirectedUrl.pathname).toBe('/login-v3.html');
  expect(redirectedUrl.searchParams.get('next')).toBe(expectedNext);

  const after401 = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_STORAGE_KEY);
  expect(after401).toBeNull();
});

test('8. shell nav shows auth-disabled badge, signed-out login link, and treats expired session as absent', async ({
  page,
}) => {
  // Auth disabled
  await routeApiDefaults(page, {
    status: 200,
    body: { authenticated: false, username: null, role: null },
  });
  await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });
  await expect(page.locator('.qs-auth-badge')).toHaveText('Вход отключён');

  // Signed-out + expired session stored in sessionStorage -> expired session cleared & Войти shown
  await page.unroute('**/api/v3/auth/me');
  await page.route('**/api/v3/auth/me', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'failed',
        error: { code: 'unauthorized', message: 'Missing bearer token' },
      }),
    }),
  );
  await page.evaluate((key) => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        access_token: 'expired_tok',
        username: 'old_user',
        role: 'оператор',
        expires_at: Date.now() - 10_000,
      }),
    );
  }, SESSION_STORAGE_KEY);

  await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });
  await expect(page.locator('.qs-auth-in')).toHaveText('Войти');
  const cleared = await page.evaluate((key) => sessionStorage.getItem(key), SESSION_STORAGE_KEY);
  expect(cleared).toBeNull();
});

test('9. advisory page disables Подтвердить and Отклонить for наблюдатель with visible reason', async ({
  page,
}) => {
  await routeApiDefaults(page);
  await page.route(`**/api/v3/offer-plans/${advisoryResult.planning_id}/**`, (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const rest = pathname.replace(new RegExp(`^/api/v3/offer-plans/${advisoryResult.planning_id}`), '');
    const rel =
      rest === '/result'
        ? 'api/result.json'
        : rest.startsWith('/files/')
          ? `api/files/${rest.slice(7)}.json`
          : '';
    const fileUrl = rel ? new URL(rel, advisoryFixtureDir) : null;
    if (fileUrl && existsSync(fileUrl)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: readFileSync(fileUrl),
      });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });

  await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });
  await page.evaluate((key) => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        access_token: 'tok_viewer_123',
        username: 'viewer1',
        role: 'наблюдатель',
        expires_at: Date.now() + 3600_000,
      }),
    );
  }, SESSION_STORAGE_KEY);

  await page.goto(`${baseURL}/advisory-v3.html?plan=${advisoryResult.planning_id}`, {
    waitUntil: 'load',
  });
  await expect(page.locator('#adv-result')).toBeVisible();
  await expect(page.locator('.qs-auth-user')).toHaveText('viewer1 · наблюдатель');

  const card = page.locator('.adv-eval').first();
  await expect(card.locator('button[data-action="confirmed"]')).toBeDisabled();
  await expect(card.locator('button[data-action="rejected"]')).toBeDisabled();
  await expect(card.locator('.adv-action-hint')).toContainText('Роль наблюдателя — только просмотр');
});
