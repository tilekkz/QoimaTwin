import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { routeApiDefaults } from './api-defaults';
import { SAMPLE_RUN_A, SAMPLE_RUN_B, samplePath } from '../src/adaptive-v3/auth/samples';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');

test('only stored examples map to a static file', () => {
  expect(samplePath(`/api/v3/coordinator-runs/${SAMPLE_RUN_A}/manifest`)).toBe(`/samples/coordinator-runs/${SAMPLE_RUN_A}/manifest.json`);
  expect(samplePath(`/api/v3/coordinator-runs/${SAMPLE_RUN_A}/files/../x`)).toBeNull();
  expect(samplePath('/api/v3/coordinator-runs/other/manifest')).toBeNull();
  expect(samplePath('/api/v3/warehouses/other')).toBeNull();
});

test('stored runs are byte copies of the backend fixtures', () => {
  for (const [dir, id] of [['coordinator-run', SAMPLE_RUN_A], ['coordinator-run-b', SAMPLE_RUN_B]])
    for (const f of ['status', 'manifest', 'checkpoint'])
      expect(readFileSync(new URL(`../public/samples/coordinator-runs/${id}/${f}.json`, import.meta.url)).equals(
        readFileSync(new URL(`./fixtures/${dir}/api/${f}.json`, import.meta.url)))).toBe(true);
});

test('calculation pages open on a real example without a backend', async ({ page }) => {
  await routeApiDefaults(page);
  for (const [name, filled] of [['kpi-v3.html', '#kpi-roles tr'], ['fact-v3.html', '#fc-summary tr'], ['builder-v3.html', '#bd-summary dl']]) {
    await page.goto(`${baseURL}/${name}`);
    await expect(page.locator(filled).first()).toBeVisible();
  }
  await page.goto(`${baseURL}/fact-v3.html`);
  await expect(page.locator('#fc-status')).toContainText('вместо выгрузки WMS взят второй прогон');
  await page.goto(`${baseURL}/advisory-v3.html`);
  await expect(page.locator('#adv-status')).toContainText('Пример: сохранённый план');
});
