import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { routeApiDefaults } from './api-defaults';

// Every V3 page in the build opens without an uncaught error and draws its main view.
// The preview server has no backend, so pages that call /api must degrade, not crash.
const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
// Stands and motion demos stay in the repository as dev pages; only the pages listed in the build are checked.
const pages = [...new Set(readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8').match(/[a-z-]+-v3\.html/g))].sort();

test('the build ships the V3 pages', () => expect(pages.length).toBe(9));

for (const name of pages) {
  test(`${name} opens without uncaught errors`, async ({ page }) => {
    // CI draws with software WebGL (SwiftShader): the twin's first frames take seconds there, not milliseconds.
    test.slow(!!process.env.CI, 'software WebGL on CI');
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(String(e)));
    await routeApiDefaults(page);
    await page.goto(baseURL + '/' + name, { waitUntil: 'load' });
    await expect(page.locator('canvas, main').first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    expect(errors).toEqual([]);
    // Every screen says where its numbers come from (P0-2): one visible badge matching the page's declaration.
    const declared = await page.locator('meta[name="qoima-data-source"]').getAttribute('content');
    expect(['demo', 'design', 'run']).toContain(declared);
    const badge = page.locator('[data-qoima-source]');
    await expect(badge).toHaveCount(1);
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('data-qoima-source', declared!);
  });
}
