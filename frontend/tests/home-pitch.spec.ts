import { test, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const frontendRoot = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

test('home-v3 hero CTAs link to twin and film mode', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });

  await expect(page.getByRole('heading', { level: 1 })).toContainText('QoimaTwin');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('цифровой двойник склада');

  const viewTwin = page.getByRole('link', { name: 'Смотреть двойник' });
  const filmMode = page.getByRole('link', { name: 'Режим съёмки' });
  await expect(viewTwin).toBeVisible();
  await expect(viewTwin).toHaveAttribute('href', 'twin-v3.html');
  await expect(filmMode).toBeVisible();
  await expect(filmMode).toHaveAttribute('href', 'twin-v3.html?film=1');
});

test('home-v3 links resolve to existing pages and advisory guardrail is clear', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });

  const hrefs = await page.locator('main a[href]').evaluateAll((links) =>
    links.map((a) => a.getAttribute('href') || ''),
  );
  expect(hrefs.length).toBeGreaterThanOrEqual(10);

  for (const href of hrefs) {
    if (href.startsWith('#') || /^https?:\/\//i.test(href)) continue;
    const clean = href.split('#')[0].split('?')[0];
    if (!clean) continue;
    expect(existsSync(resolve(frontendRoot, clean)), `missing page for link ${href}`).toBe(true);
  }

  await expect(page.locator('.hm-node.is-planned')).toContainText('Планируется');
  await expect(page.locator('.hm-guardrail')).toContainText('не отправляют команды на склад');
  await expect(page.locator('.hm-team')).toContainText('Команда: Тилек — 3D и фронтенд, Арман — бэкенд и расчёты');
});

test('home-v3 has no console errors and no horizontal overflow at 1440x900, 1920x1080, and 1024x768', async ({ page }) => {
  // Stub the shell auth probe because vite preview runs without the backend API.
  await page.route('**/api/v3/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ authenticated: false, username: null, role: null }),
    }),
  );

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  for (const vp of [
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(vp);
    await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });
    await page.waitForTimeout(400);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, `horizontal overflow at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(0);
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('home-v3 respects prefers-reduced-motion for the hero video', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/home-v3.html`, { waitUntil: 'load' });
  const video = page.locator('#hm-hero-video');
  await expect(video).toBeHidden();
  const paused = await video.evaluate((el) => (el as HTMLVideoElement).paused);
  expect(paused).toBe(true);
});

test('home-v3 source contains no hard-coded percentage or minute metrics', () => {
  const html = readFileSync(resolve(frontendRoot, 'home-v3.html'), 'utf8');
  const ts = readFileSync(resolve(frontendRoot, 'src/adaptive-v3/home/home.ts'), 'utf8');
  const textOnly = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');

  const pctMetric = /\d+(?:[.,]\d+)?\s*%/;
  const minMetric = /\d+(?:[.,]\d+)?\s*(?:мин(?:\.|ут[ыа]?)?|min\b)/i;

  expect(textOnly, 'percentage metric found in home-v3.html').not.toMatch(pctMetric);
  expect(textOnly, 'minute metric found in home-v3.html').not.toMatch(minMetric);
  expect(ts, 'percentage metric found in home.ts').not.toMatch(pctMetric);
  expect(ts, 'minute metric found in home.ts').not.toMatch(minMetric);
});
