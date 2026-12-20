import { test, expect, type Page } from '@playwright/test';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');

async function waitTwinReady(page: Page) {
  await page.waitForFunction(
    () => (window as any).__QOIMA_TWIN_V3__?.snapshot()?.phase === 'ready',
    null,
    { timeout: 120_000 },
  );
}

function trackErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${String(e)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  return errors;
}

test('?film=1&beat=0 hides top nav, panels, dock, minimap and badges without console errors', async ({ page }) => {
  test.slow(!!process.env.CI, 'software WebGL on CI');
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html?film=1&beat=0`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const app = page.locator('#twin');
  await expect(app).toHaveAttribute('data-film', '1');
  await expect(app).toHaveAttribute('data-film-beat', '0');
  await expect(app).toHaveAttribute('data-film-ui', 'hidden');

  await expect(page.locator('.tw-tl')).toBeHidden();
  await expect(page.locator('.tw-tr')).toBeHidden();
  await expect(page.locator('.tw-motion-nav')).toBeHidden();
  await expect(page.locator('.tw-dock')).toBeHidden();
  await expect(page.locator('#tw-ct')).toBeHidden();
  await expect(page.locator('#tw-shift')).toBeHidden();
  await expect(page.locator('#tw-mini-box')).toBeHidden();
  await expect(page.locator('[data-sheet="now"]')).toBeHidden();
  await expect(page.locator('#tw-layer')).toBeHidden();
  await expect(page.locator('.warehouse-magnifier-toggle')).toBeHidden();

  const snap = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snap.film).toBeTruthy();
  expect(snap.film.beat).toBe(0);
  expect(snap.film.usingPerspective).toBe(true);
  expect(snap.film.heroVehicle).toBe('DEMO-FL3');

  expect(errors).toEqual([]);
});

test('?film=1&beat=2 shows nav and side panels with no horizontal overflow at 1440x900', async ({ page }) => {
  test.slow(!!process.env.CI, 'software WebGL on CI');
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html?film=1&beat=2`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const app = page.locator('#twin');
  await expect(app).toHaveAttribute('data-film-beat', '2');
  await expect(app).toHaveAttribute('data-film-ui', 'visible');

  await expect(page.locator('.tw-tl')).toBeVisible();
  await expect(page.locator('.tw-tr')).toBeVisible();
  await expect(page.locator('.tw-motion-nav')).toBeVisible();
  await expect(page.locator('#tw-ct')).toBeVisible();
  await expect(page.locator('[data-sheet="now"]')).toBeVisible();
  await expect(page.locator('.tw-dock')).toBeVisible();

  const layout = await page.evaluate(() => {
    const vw = window.innerWidth;
    const sw = document.documentElement.scrollWidth;
    const leftRect = document.querySelector('#tw-ct')!.getBoundingClientRect();
    const rightRect = document.querySelector('[data-sheet="now"]')!.getBoundingClientRect();
    const dockRect = document.querySelector('.tw-dock')!.getBoundingClientRect();
    return {
      vw,
      sw,
      leftRight: leftRect.right,
      rightLeft: rightRect.left,
      centerGap: rightRect.left - leftRect.right,
      dockLeft: dockRect.left,
      dockRight: dockRect.right,
    };
  });

  expect(layout.sw).toBeLessThanOrEqual(layout.vw);
  expect(layout.centerGap).toBeGreaterThanOrEqual(500);
  expect(layout.dockLeft).toBeGreaterThanOrEqual(0);
  expect(layout.dockRight).toBeLessThanOrEqual(layout.vw);
  expect(errors).toEqual([]);
});

test('keyboard controls advance data-film-beat, toggle UI with H, and pause/resume with P', async ({ page }) => {
  test.slow(!!process.env.CI, 'software WebGL on CI');
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html?film=1&beat=2`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const app = page.locator('#twin');
  await expect(app).toHaveAttribute('data-film-beat', '2');
  await expect(app).toHaveAttribute('data-film-ui', 'visible');

  // ArrowRight advances beat 2 -> 3 -> 4
  await page.keyboard.press('ArrowRight');
  await expect(app).toHaveAttribute('data-film-beat', '3');
  await expect(page.locator('#tw-ct')).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(app).toHaveAttribute('data-film-beat', '4');

  // ArrowLeft returns to beat 3
  await page.keyboard.press('ArrowLeft');
  await expect(app).toHaveAttribute('data-film-beat', '3');

  // H toggles all UI hidden and back visible
  const uiTimeout = process.env.CI ? 15_000 : 5_000;
  await page.keyboard.press('h');
  await expect(app).toHaveAttribute('data-film-ui', 'hidden');
  await expect(page.locator('.tw-tl')).toBeHidden({ timeout: uiTimeout });
  await expect(page.locator('#tw-ct')).toBeHidden({ timeout: uiTimeout });
  await expect(page.locator('.tw-dock')).toBeHidden({ timeout: uiTimeout });

  await page.keyboard.press('h');
  await expect(app).toHaveAttribute('data-film-ui', 'visible');
  await expect(page.locator('.tw-tl')).toBeVisible({ timeout: uiTimeout });
  await expect(page.locator('#tw-ct')).toBeVisible({ timeout: uiTimeout });
  await expect(page.locator('.tw-dock')).toBeVisible({ timeout: uiTimeout });

  // P pauses and resumes the simulation clock without opening presenter mode
  const beforePause = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot().playing);
  await page.keyboard.press('p');
  const afterPause = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot().playing);
  expect(afterPause).toBe(!beforePause);
  await expect(page.locator('#tw-present')).toBeHidden();

  await page.keyboard.press('p');
  const afterResume = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot().playing);
  expect(afterResume).toBe(beforePause);

  expect(errors).toEqual([]);
});

test('film mode renders non-black 3D frames across beats @gpu', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1920, height: 1080 });
  for (const beat of [0, 1, 2, 3, 4]) {
    await page.goto(`${baseURL}/twin-v3.html?film=1&beat=${beat}`, { waitUntil: 'load' });
    await waitTwinReady(page);
    await page.waitForTimeout(600);
    const shot = await page.screenshot();
    expect(shot.byteLength, `beat ${beat} screenshot size`).toBeGreaterThan(20_000);
  }
  expect(errors).toEqual([]);
});
