import { test, expect, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const dirA = new URL('./fixtures/coordinator-run/', import.meta.url);
const dirB = new URL('./fixtures/coordinator-run-b/', import.meta.url);
const RUN_A = (JSON.parse(readFileSync(new URL('backend-kpis.json', dirA), 'utf8')) as { run_id: string }).run_id;
const RUN_B = (JSON.parse(readFileSync(new URL('backend-kpis.json', dirB), 'utf8')) as { run_id: string }).run_id;

async function routeFixture(page: Page, runId: string, dir: URL): Promise<void> {
  await page.route(`**/api/v3/coordinator-runs/${runId}**`, (route) => {
    const rest = new URL(route.request().url()).pathname.split(runId)[1];
    const p =
      rest === ''
        ? 'status.json'
        : rest === '/manifest'
          ? 'manifest.json'
          : rest === '/checkpoint'
            ? 'checkpoint.json'
            : rest.startsWith('/files/')
              ? `files/${rest.slice(7)}.json`
              : '';
    return p && existsSync(new URL('api/' + p, dir))
      ? route.fulfill({ contentType: 'application/json', body: readFileSync(new URL('api/' + p, dir)) })
      : route.fulfill({ status: 404, body: '{}' });
  });
}

function fmtMin(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = v < 0 && /[1-9]/.test(abs) ? '−' : '';
  return `${sign}${abs} мин`;
}

function fmtDeltaMin(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (!/[1-9]/.test(abs)) return `${abs} мин`;
  return `${v > 0 ? '+' : '−'}${abs} мин`;
}

function fmtDeltaPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const abs = (Math.abs(v) * 100).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  if (!/[1-9]/.test(abs)) return `${abs} %`;
  return `${v > 0 ? '+' : '−'}${abs} %`;
}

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
  expect(snap.film.effects?.enabled).toBe(true);
  expect(snap.film.effects?.shadows).toBe(true);
  expect(snap.film.effects?.contactShadows).toBe(true);
  expect(snap.film.effects?.materialTuning).toBe(true);
  expect(snap.film.frameMs).toBeTruthy();
  expect(snap.perf?.filmEffects?.enabled).toBe(true);

  expect(errors).toEqual([]);
});

test('normal twin without ?film=1 reports no film effects or film frame telemetry', async ({ page }) => {
  test.slow(!!process.env.CI, 'software WebGL on CI');
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const app = page.locator('#twin');
  await expect(app).not.toHaveAttribute('data-film', '1');

  const snap = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snap.film).toBeNull();
  expect(snap.perf?.filmEffects).toBeNull();
  expect(snap.perf?.filmFrameMs).toBeNull();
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

test('title overlay is visible on beat 0 load and fades out cleanly', async ({ page }) => {
  test.slow(!!process.env.CI, 'software WebGL on CI');
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html?film=1&beat=0`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const app = page.locator('#twin');
  await expect(app).toHaveAttribute('data-film-title', 'visible');
  await expect(page.locator('.tw-film-title-name')).toHaveText('QoimaTwin');
  await expect(page.locator('.tw-film-title-sub')).toHaveText('Цифровой двойник склада');
  const snapStart = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snapStart.film.titleVisible).toBe(true);

  await expect(app).toHaveAttribute('data-film-title', 'hidden', { timeout: 15_000 });
  const snapEnd = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snapEnd.film.titleVisible).toBe(false);
  expect(errors).toEqual([]);
});

test('demo beat 6 shows calm outro card labelled «демонстрация» with shift summary numbers', async ({ page }) => {
  test.slow(!!process.env.CI, 'software WebGL on CI');
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html?film=1&beat=6`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const app = page.locator('#twin');
  await expect(app).toHaveAttribute('data-film-beat', '6');
  await expect(app).toHaveAttribute('data-film-ui', 'hidden');
  await expect(page.locator('.tw-film-outro')).toBeVisible();
  await expect(page.locator('.tw-film-outro-badge')).toHaveText('демонстрация');
  await expect(page.locator('.tw-film-outro-badge')).toHaveAttribute('data-source', 'demo');

  const snap = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snap.film.outroVisible).toBe(true);
  expect(snap.film.runMode).toBe(false);

  const sA = snap.warehouse_motion.A.summary;
  const sB = snap.warehouse_motion.B.summary;
  for (const key of ['movements_done', 'tasks_waiting', 'late_orders', 'workers_waiting'] as const) {
    const row = page.locator(`[data-outro-row="${key}"]`);
    await expect(row.locator('[data-outro-cell="A"]')).toHaveText(sA[key].toLocaleString('ru-RU'));
    await expect(row.locator('[data-outro-cell="B"]')).toHaveText(sB[key].toLocaleString('ru-RU'));
  }
  expect(errors).toEqual([]);
});

test('dual-run film mode follows a real actor, shows «Расчёт» on beat 2, and matches run_compare on beat 6', async ({ page }) => {
  // Loads the 3D page three times.
  test.setTimeout(process.env.CI ? 270_000 : 90_000);
  const errors = trackErrors(page);

  await routeFixture(page, RUN_A, dirA);
  await routeFixture(page, RUN_B, dirB);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${baseURL}/twin-v3.html?film=1&run=${RUN_A}&runB=${RUN_B}&beat=0`, { waitUntil: 'load' });
  await waitTwinReady(page);

  const snap0 = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snap0.source_kind).toBe('coordinator_run');
  expect(snap0.film.runMode).toBe(true);
  expect(snap0.film.dualRun).toBe(true);
  expect(snap0.film.heroVehicle).toBeNull();
  expect(snap0.film.usingPerspective).toBe(true);
  const actorsA = snap0.run_compare.actors.A as { id: string; moving: boolean }[];
  expect(actorsA.map((a) => a.id)).toContain(snap0.film.heroActor);
  expect(actorsA.find((a) => a.id === snap0.film.heroActor)?.moving).toBe(true);

  // Beat 2: real run panels visible, no demo Control Tower or motion nav
  await page.goto(`${baseURL}/twin-v3.html?film=1&run=${RUN_A}&runB=${RUN_B}&beat=2`, { waitUntil: 'load' });
  await waitTwinReady(page);
  await expect(page.locator('#twin')).toHaveAttribute('data-film-beat', '2');
  await expect(page.locator('#tw-source-chip')).toHaveText('Расчёт');
  await expect(page.locator('[data-qoima-source]')).toHaveAttribute('data-qoima-source', 'run');
  await expect(page.locator('#tw-shift')).toBeVisible();
  await expect(page.locator('#tw-ct-btn')).toBeHidden();
  await expect(page.locator('.tw-motion-nav')).toBeHidden();

  // Beat 6: outro card values match snapshot.run_compare exactly
  await page.goto(`${baseURL}/twin-v3.html?film=1&run=${RUN_A}&runB=${RUN_B}&beat=6`, { waitUntil: 'load' });
  await waitTwinReady(page);
  await expect(page.locator('#twin')).toHaveAttribute('data-film-beat', '6');
  await expect(page.locator('.tw-film-outro')).toBeVisible();
  await expect(page.locator('.tw-film-outro-badge')).toHaveText('Расчёт');
  await expect(page.locator('.tw-film-outro-badge')).toHaveAttribute('data-source', 'run');

  const snap6 = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  for (const key of ['cycle_mean', 'cycle_p95'] as const) {
    const cmpRow = snap6.run_compare[key];
    const row = page.locator(`[data-outro-row="${key}"]`);
    await expect(row.locator('[data-outro-cell="A"]')).toHaveText(fmtMin(cmpRow.A));
    await expect(row.locator('[data-outro-cell="B"]')).toHaveText(fmtMin(cmpRow.B));
    await expect(row.locator('[data-outro-cell="delta"]')).toHaveText(fmtDeltaMin(cmpRow.delta));
    await expect(row.locator('[data-outro-cell="deltaPct"]')).toHaveText(fmtDeltaPct(cmpRow.delta_pct));
  }
  await expect(page.locator('.tw-film-outro-foot')).toHaveAttribute(
    'data-comparable',
    String(snap6.run_compare.comparable),
  );
  expect(errors).toEqual([]);
});

test('capture mode is deterministic across reloads and ignores wall-clock time', async ({ page }) => {
  test.setTimeout(process.env.CI ? 180_000 : 90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 800, height: 450 });
  const captureUrl = `${baseURL}/twin-v3.html?film=1&capture=1&fps=60&from=0&to=2`;

  const stepAndCollect = async (pauseAfterFrame?: number) => {
    await page.goto(captureUrl, { waitUntil: 'load' });
    await waitTwinReady(page);
    await page.waitForFunction(() => !!(window as any).__QOIMA_FILM_CAPTURE__, null, { timeout: 30_000 });
    await expect(page.locator('#twin')).toHaveAttribute('data-film-capture', '1');

    const meta = await page.evaluate(() => {
      const c = (window as any).__QOIMA_FILM_CAPTURE__;
      return { totalFrames: c.totalFrames, done: c.done(), frame: c.frame() };
    });
    expect(meta.totalFrames).toBe(960);
    expect(meta.done).toBe(false);
    expect(meta.frame).toBe(0);

    const states: {
      frame: number;
      beat: number;
      t: number;
      camera: { target: number[]; span: number; dir: number[] } | null;
      titleVisible: boolean;
      uiVisible: boolean;
      usingPerspective: boolean;
    }[] = [];

    for (let i = 0; i < 30; i++) {
      const res = await page.evaluate(async () => {
        const step = await (window as any).__QOIMA_FILM_CAPTURE__.step();
        const snap = (window as any).__QOIMA_TWIN_V3__.snapshot();
        return {
          frame: step.frame,
          beat: snap.film.beat,
          t: snap.t,
          camera: snap.motion.camera,
          titleVisible: snap.film.titleVisible,
          uiVisible: snap.film.uiVisible,
          usingPerspective: snap.film.usingPerspective,
        };
      });
      states.push(res);

      if (pauseAfterFrame !== undefined && i === pauseAfterFrame) {
        const before = await page.evaluate(() => {
          const snap = (window as any).__QOIMA_TWIN_V3__.snapshot();
          return {
            nextFrame: (window as any).__QOIMA_FILM_CAPTURE__.frame(),
            beat: snap.film.beat,
            t: snap.t,
            camera: snap.motion.camera,
            titleVisible: snap.film.titleVisible,
            uiVisible: snap.film.uiVisible,
          };
        });
        await page.waitForTimeout(800);
        const after = await page.evaluate(() => {
          const snap = (window as any).__QOIMA_TWIN_V3__.snapshot();
          return {
            nextFrame: (window as any).__QOIMA_FILM_CAPTURE__.frame(),
            beat: snap.film.beat,
            t: snap.t,
            camera: snap.motion.camera,
            titleVisible: snap.film.titleVisible,
            uiVisible: snap.film.uiVisible,
          };
        });
        expect(after).toEqual(before);
      }
    }
    return states;
  };

  const run1 = await stepAndCollect(10);
  const run2 = await stepAndCollect();

  expect(run2).toEqual(run1);
  expect(run1[0].beat).toBe(0);
  expect(run1[0].t).toBe(25);
  expect(run1[29].t).toBeCloseTo(25 + 29 / 60, 5);
  expect(errors).toEqual([]);
});

test('capture mode opening camera changes smoothly across beats 0->2 with invisible perspective->ortho handover', async ({ page }) => {
  test.setTimeout(process.env.CI ? 900_000 : 300_000);
  const errors = trackErrors(page);

  const W = 800;
  const H = 450;
  await page.setViewportSize({ width: W, height: H });
  await page.goto(`${baseURL}/twin-v3.html?film=1&capture=1&fps=10&from=0&to=2`, { waitUntil: 'load' });
  await waitTwinReady(page);
  await page.waitForFunction(() => !!(window as any).__QOIMA_FILM_CAPTURE__, null, { timeout: 30_000 });

  const worldPoints: [number, number, number][] = [
    [0, 0, 0],
    [144, 0, 0],
    [0, 0, 72],
    [144, 0, 72],
    [73.7, 1.0, 36.8],
    [0, 0, 84],
    [144, 0, 156],
  ];

  const samples = await page.evaluate(async (pts) => {
    const cap = (window as any).__QOIMA_FILM_CAPTURE__;
    const total = cap.totalFrames as number;
    const out: {
      frame: number;
      beat: number;
      usingPerspective: boolean;
      pts: { x: number; y: number; visible: boolean }[];
    }[] = [];
    for (let i = 0; i < total; i++) {
      const step = await cap.step();
      const snap = (window as any).__QOIMA_TWIN_V3__.snapshot();
      out.push({
        frame: step.frame as number,
        beat: snap.film.beat as number,
        usingPerspective: snap.film.usingPerspective as boolean,
        pts: cap.project(pts) as { x: number; y: number; visible: boolean }[],
      });
    }
    return out;
  }, worldPoints);

  expect(samples.length).toBeGreaterThan(80);

  let maxDelta = 0;
  let maxDeltaInfo = '';
  let handoverDelta = -1;
  let handoverFrame = -1;
  let beat2MaxDelta = 0;

  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const cur = samples[i];
    let frameMax = 0;
    for (let j = 0; j < worldPoints.length; j++) {
      const a = prev.pts[j];
      const b = cur.pts[j];
      expect(Number.isFinite(b.x) && Number.isFinite(b.y)).toBe(true);
      if (!a.visible || !b.visible) continue;
      const inBoundsA = a.x >= 0 && a.x <= W && a.y >= 0 && a.y <= H;
      const inBoundsB = b.x >= 0 && b.x <= W && b.y >= 0 && b.y <= H;
      if (!inBoundsA || !inBoundsB) continue;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (d > frameMax) frameMax = d;
      if (d > maxDelta) {
        maxDelta = d;
        maxDeltaInfo = `frame ${prev.frame}->${cur.frame} (beat ${prev.beat}->${cur.beat}, pt ${j})`;
      }
    }
    if (prev.usingPerspective && !cur.usingPerspective) {
      handoverFrame = cur.frame;
      handoverDelta = frameMax;
    }
    if (prev.beat === 2 && cur.beat === 2 && frameMax > beat2MaxDelta) {
      beat2MaxDelta = frameMax;
    }
  }

  expect(handoverFrame, 'perspective->ortho handover occurred').toBeGreaterThan(0);
  expect(handoverDelta, `handover delta at frame ${handoverFrame}`).toBeLessThan(2.5);
  expect(beat2MaxDelta, 'beat 2 UI reveal camera delta').toBeLessThan(1.5);
  expect(maxDelta, `max per-frame delta (${maxDeltaInfo})`).toBeLessThan(90);

  // Final frame must keep all corners of Warehouse A and both B reference corners in frame.
  const last = samples[samples.length - 1];
  expect(last.beat).toBe(2);
  expect(last.usingPerspective).toBe(false);
  for (const pt of last.pts) {
    expect(pt.visible).toBe(true);
    expect(pt.x).toBeGreaterThanOrEqual(0);
    expect(pt.x).toBeLessThanOrEqual(W);
    expect(pt.y).toBeGreaterThanOrEqual(0);
    expect(pt.y).toBeLessThanOrEqual(H);
  }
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
