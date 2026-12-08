import { test, expect } from '@playwright/test';
import { readdirSync } from 'node:fs';

// Every V3 page in the build opens without an uncaught error and draws its main view.
// The preview server has no backend, so pages that call /api must degrade, not crash.
const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const pages = readdirSync(new URL('..', import.meta.url)).filter(f => f.endsWith('-v3.html')).sort();

test('the build ships the V3 pages', () => expect(pages.length).toBeGreaterThanOrEqual(13));

for (const name of pages) {
  test(`${name} opens without uncaught errors`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.goto(baseURL + '/' + name, { waitUntil: 'load' });
    await expect(page.locator('canvas, main').first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    expect(errors).toEqual([]);
  });
}
