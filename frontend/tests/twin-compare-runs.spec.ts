import { test, expect, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { routeApiDefaults } from './api-defaults';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const dirA = new URL('./fixtures/coordinator-run/', import.meta.url);
const dirB = new URL('./fixtures/coordinator-run-b/', import.meta.url);

type Kpis = {
  orders_arrived: number;
  picked: number;
  packed: number;
  on_belt: number;
  shipped: number;
  workers_busy: number;
};
type BackendFixture = {
  run_id: string;
  observation_end_tick: number;
  change_points: [number, Kpis][];
};

const backendA = JSON.parse(readFileSync(new URL('backend-kpis.json', dirA), 'utf8')) as BackendFixture;
const backendB = JSON.parse(readFileSync(new URL('backend-kpis.json', dirB), 'utf8')) as BackendFixture;
const RUN_A = backendA.run_id;
const RUN_B = backendB.run_id;
const S = 1_000_000;
const MAX_HORIZON_S = Math.max(backendA.observation_end_tick, backendB.observation_end_tick) / S;

function expectedAt(fixture: BackendFixture, tick: number): Kpis {
  let k = fixture.change_points[0][1];
  for (const [at, v] of fixture.change_points) {
    if (at > tick) break;
    k = v;
  }
  return k;
}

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

const READ_DUAL_SCREEN = () => {
  const aText = document.querySelector('#tw-shift-A')!.textContent!;
  const bText = document.querySelector('#tw-shift-B')!.textContent!;
  const sText = document.querySelector('#tw-shift-status')!.textContent!;
  const re = /заказов (\d+) · отобрано (\d+) · упаковано (\d+) · на ленте (\d+) · отгружено (\d+)/;
  const mA = aText.match(re);
  const mB = bText.match(re);
  const wA = sText.match(/A: в работе (\d+) из (\d+)/);
  const wB = sText.match(/B: в работе (\d+) из (\d+)/);
  const snap = (window as any).__QOIMA_TWIN_V3__.snapshot();
  return {
    t: snap.t as number,
    aText,
    bText,
    sText,
    A:
      mA && wA
        ? {
            orders_arrived: +mA[1],
            picked: +mA[2],
            packed: +mA[3],
            on_belt: +mA[4],
            shipped: +mA[5],
            workers_busy: +wA[1],
          }
        : null,
    B:
      mB && wB
        ? {
            orders_arrived: +mB[1],
            picked: +mB[2],
            packed: +mB[3],
            on_belt: +mB[4],
            shipped: +mB[5],
            workers_busy: +wB[1],
          }
        : null,
    actors: snap.run_compare?.actors ?? null,
  };
};

type DualScreenShot = ReturnType<typeof READ_DUAL_SCREEN>;
type DualCheckRow = {
  label: string;
  t: number;
  screenA: Kpis | null;
  backendA: Kpis;
  screenB: Kpis | null;
  backendB: Kpis;
};

function twinApi(page: Page) {
  return (fn: string, ...args: unknown[]) =>
    page.evaluate(
      ([name, callArgs]) => (window as any).__QOIMA_TWIN_V3__[name as string](...(callArgs as unknown[])),
      [fn, args] as const,
    );
}

function recordDualCheck(rows: DualCheckRow[], label: string, shot: DualScreenShot): void {
  const tick = Math.round(shot.t * S);
  rows.push({
    label,
    t: shot.t,
    screenA: shot.A,
    backendA: expectedAt(backendA, tick),
    screenB: shot.B,
    backendB: expectedAt(backendB, tick),
  });
}

function dualMismatches(rows: DualCheckRow[]): DualCheckRow[] {
  return rows.filter(
    (r) =>
      JSON.stringify(r.screenA) !== JSON.stringify(r.backendA) ||
      JSON.stringify(r.screenB) !== JSON.stringify(r.backendB),
  );
}

async function switchViewMode(page: Page, target: 'side' | 'swipe'): Promise<void> {
  await page.locator(`button[data-mode="${target}"]`).click();
  if (target === 'swipe') {
    await expect(page.locator('#tw-blade')).toBeVisible();
  } else {
    await expect(page.locator('#tw-blade')).toBeHidden();
  }
  await page.waitForFunction(
    (m) => {
      const snap = (window as any).__QOIMA_TWIN_V3__?.snapshot();
      return snap?.mode === m && snap?.motion?.pending_mode_change === false;
    },
    target,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(300);
}

test('1. kpi-v3 compare mode exposes #kpi-3d-ab link while keeping #kpi-3d and #kpi-3d-b intact', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await routeApiDefaults(page);
  await routeFixture(page, RUN_A, dirA);
  await routeFixture(page, RUN_B, dirB);

  await page.goto(`${baseURL}/kpi-v3.html?run=${RUN_A}&runB=${RUN_B}`);
  await expect(page.locator('#kpi-compare')).toBeVisible();

  await expect(page.locator('#kpi-3d-ab')).toBeVisible();
  await expect(page.locator('#kpi-3d-ab')).toHaveText('Открыть A/B в 3D');
  await expect(page.locator('#kpi-3d-ab')).toHaveAttribute(
    'href',
    `twin-v3.html?run=${RUN_A}&runB=${RUN_B}&mode=side`,
  );

  await expect(page.locator('#kpi-3d')).toHaveText('Открыть A в 3D');
  await expect(page.locator('#kpi-3d')).toHaveAttribute('href', `twin-v3.html?run=${RUN_A}`);
  await expect(page.locator('#kpi-3d-b')).toBeVisible();
  await expect(page.locator('#kpi-3d-b')).toHaveText('Открыть B в 3D');
  await expect(page.locator('#kpi-3d-b')).toHaveAttribute('href', `twin-v3.html?run=${RUN_B}`);

  expect(errors).toEqual([]);
});

test('2-3. twin-v3 dual real-run comparison: t=0 visual diffs, full seek parity (incl. backward) and side/swipe toggle', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await routeFixture(page, RUN_A, dirA);
  await routeFixture(page, RUN_B, dirB);

  await page.goto(`${baseURL}/twin-v3.html?run=${RUN_A}&runB=${RUN_B}&mode=side&t=0`);
  await expect(page.locator('#tw-shift')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
  await page.waitForFunction(() => (window as any).__QOIMA_TWIN_V3__?.snapshot().phase === 'ready', null, {
    timeout: 120_000,
  });

  // Plan item 2: source badge, snapshot shape, copy labels, actor sets, >5 m start diffs, 3D name tags
  await expect(page.locator('[data-qoima-source]')).toHaveAttribute('data-qoima-source', 'run');
  await expect(page.locator('#tw-source-chip')).toHaveText('Расчёт');
  await expect(page.locator('.tw-copyseg')).toBeHidden();
  await expect(page.locator('#tw-ct-btn')).toBeHidden();
  await expect(page.locator('.tw-motion-nav')).toBeHidden();

  const labelA = page.locator('.tw-layer[data-variant="A"] .tw-vlabel');
  const labelB = page.locator('.tw-layer[data-variant="B"] .tw-vlabel');
  await expect(labelA).toContainText(`A · ${RUN_A.slice(0, 8)}`);
  await expect(labelB).toContainText(`B · ${RUN_B.slice(0, 8)}`);
  await expect(labelA).not.toContainText(/Спешка|Как сейчас/);
  await expect(labelB).not.toContainText(/Спокойный|После перестройки/);

  const snap0 = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snap0.source_kind).toBe('coordinator_run');
  expect(snap0.engine_operation).toBe(true);
  expect(snap0.layout.mode).toBe('cargo');
  expect(snap0.robots).toBeNull();
  expect(snap0.run.id).toBe(RUN_A);
  expect(snap0.run.state).toBe('ready');
  expect(snap0.runB.id).toBe(RUN_B);
  expect(snap0.runB.state).toBe('ready');
  expect(snap0.run_compare.comparable).toBe(true);

  const actorsA0 = snap0.run_compare.actors.A as { id: string; x: number; z: number }[];
  const actorsB0 = snap0.run_compare.actors.B as { id: string; x: number; z: number }[];
  expect(actorsA0.map((w) => w.id).sort()).toEqual(['K05', 'K06', 'P01', 'P02', 'S01']);
  expect(actorsB0.map((w) => w.id).sort()).toEqual(['K05', 'K06', 'P01', 'P02', 'S01', 'S02']);

  for (const id of ['P02', 'K05']) {
    const a = actorsA0.find((w) => w.id === id)!;
    const b = actorsB0.find((w) => w.id === id)!;
    expect(Math.hypot(a.x - b.x, a.z - b.z), `${id} start separation`).toBeGreaterThan(5);
  }

  // Wait for projected 3D actor tags to render and verify no backdrop-filter or overlap
  await expect(page.locator('.tw-layer[data-variant="B"] .tw-actor-tag[data-actor="S02"]')).toBeVisible({
    timeout: 30_000,
  });
  type TagInfo = {
    actor: string | undefined;
    text: string | null;
    backdrop: string;
    box: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  };
  const readVisibleTags = () =>
    page.evaluate(() => {
      const readLayer = (v: 'A' | 'B') =>
        [...document.querySelectorAll<HTMLElement>(`.tw-layer[data-variant="${v}"] .tw-actor-tag`)]
          .filter((el) => !el.hidden)
          .map((el) => {
            const r = el.getBoundingClientRect();
            return {
              actor: el.dataset.actor,
              text: el.textContent,
              backdrop: getComputedStyle(el).backdropFilter,
              box: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
            };
          });
      return { A: readLayer('A'), B: readLayer('B') };
    });
  const expectNoTagOverlap = (tags: TagInfo[], label: string) => {
    for (let i = 0; i < tags.length; i++) {
      expect(tags[i].box.width, `${label}[${i}] width`).toBeGreaterThan(0);
      expect(tags[i].box.height, `${label}[${i}] height`).toBeGreaterThan(0);
      for (let j = i + 1; j < tags.length; j++) {
        const a = tags[i].box;
        const b = tags[j].box;
        const overlaps = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        expect(overlaps, `${label}: "${tags[i].text}" overlaps "${tags[j].text}"`).toBe(false);
      }
    }
  };

  const tagsInfo = await readVisibleTags();
  expect(tagsInfo.A).toHaveLength(1);
  expect(tagsInfo.A[0].text).toBe('K05 · P02');
  expect(tagsInfo.B.map((x) => x.text)).toEqual(['K05', 'P02', 'S02 · только B']);
  for (const t of [...tagsInfo.A, ...tagsInfo.B]) {
    expect(t.backdrop).toBe('none');
  }
  expectNoTagOverlap(tagsInfo.A, 't=0 A');
  expectNoTagOverlap(tagsInfo.B, 't=0 B');

  // Cycle time diff & comparability verdict in HUD
  const diffText = await page.locator('#tw-shift-diff').textContent();
  expect(diffText).toContain('7,01 мин');
  expect(diffText).toContain('5,84 мин');
  expect(diffText).toContain('−1,17 мин');
  expect(diffText).toContain('сопоставимы');

  // Plan item 3: seek sweep incl. backward seek + every change point of both backend-kpis.json
  const api = (fn: string, ...args: unknown[]) =>
    page.evaluate(
      ([fn, args]) => (window as any).__QOIMA_TWIN_V3__[fn as string](...(args as unknown[])),
      [fn, args] as const,
    );
  await api('setPlaying', false);

  // When K05 (PK01) and P02 (near CART_PARK) separate on copy A, the merged tag splits again without overlap
  await api('seek', 180);
  await expect(page.locator('.tw-layer[data-variant="A"] .tw-actor-tag[data-actor="P02"]')).toBeVisible();
  const tagsSep = await readVisibleTags();
  expect(tagsSep.A.map((x) => x.text)).toEqual(['K05', 'P02']);
  expectNoTagOverlap(tagsSep.A, 't=180 A');
  expectNoTagOverlap(tagsSep.B, 't=180 B');

  const sweepSeconds = [0, 120, 180, 274, 405, 450, 540, 120, 405];
  const sweepShots = await page.evaluate(
    ([secs, reader]) => {
      const a = (window as any).__QOIMA_TWIN_V3__;
      const read = new Function('return (' + reader + ')()') as () => ReturnType<typeof READ_DUAL_SCREEN>;
      return secs.map((s) => {
        a.seek(s);
        return read();
      });
    },
    [sweepSeconds, READ_DUAL_SCREEN.toString()] as const,
  );

  for (const shot of sweepShots) {
    const tick = Math.round(shot.t * S);
    expect(shot.A, `A at t=${shot.t}`).toEqual(expectedAt(backendA, tick));
    expect(shot.B, `B at t=${shot.t}`).toEqual(expectedAt(backendB, tick));
  }

  // Highlighted key moments & backward seek identity
  const at120First = sweepShots[1];
  const at180 = sweepShots[2];
  const at405First = sweepShots[4];
  const at450 = sweepShots[5];
  const at120Back = sweepShots[7];
  const at405Back = sweepShots[8];

  expect(at180.A!.picked).toBe(1);
  expect(at180.B!.picked).toBe(2);
  expect(at405First.A!.workers_busy).toBe(0);
  expect(at405First.B!.workers_busy).toBe(2);
  expect(
    (at405First.actors.B as { id: string; moving: boolean }[]).find((w) => w.id === 'S02')?.moving,
  ).toBe(true);
  expect(at450.A!.shipped).toBe(0);
  expect(at450.B!.shipped).toBe(2);
  expect(at120Back.A).toEqual(at120First.A);
  expect(at120Back.B).toEqual(at120First.B);
  expect(at120Back.actors).toEqual(at120First.actors);
  expect(at405Back.A).toEqual(at405First.A);
  expect(at405Back.B).toEqual(at405First.B);

  // Every change point (tick-1 and tick) across both backend-kpis.json files
  const allTicks = [
    ...new Set([
      ...backendA.change_points.map(([tick]) => tick),
      ...backendB.change_points.map(([tick]) => tick),
    ]),
  ]
    .filter((tick) => tick > 0 && tick <= Math.max(backendA.observation_end_tick, backendB.observation_end_tick))
    .sort((a, b) => a - b);

  const cpShots = await page.evaluate(
    ([ticks, reader]) => {
      const a = (window as any).__QOIMA_TWIN_V3__;
      const read = new Function('return (' + reader + ')()') as () => ReturnType<typeof READ_DUAL_SCREEN>;
      return ticks.flatMap((tick) =>
        [tick - 1, tick].map((k) => {
          a.seek(k / 1e6);
          return read();
        }),
      );
    },
    [allTicks, READ_DUAL_SCREEN.toString()] as const,
  );

  for (const shot of cpShots) {
    const tick = Math.round(shot.t * S);
    expect(shot.A, `CP A at t=${shot.t}`).toEqual(expectedAt(backendA, tick));
    expect(shot.B, `CP B at t=${shot.t}`).toEqual(expectedAt(backendB, tick));
  }

  // Side <-> swipe mode toggle without pageerror
  await api('seek', 400);
  await page.locator('button[data-mode="swipe"]').click();
  await expect(page.locator('#tw-blade')).toBeVisible();
  await page.waitForTimeout(250);
  const swipeSnap = await page.evaluate(READ_DUAL_SCREEN);
  expect(swipeSnap.A).toEqual(expectedAt(backendA, 400 * S));
  expect(swipeSnap.B).toEqual(expectedAt(backendB, 400 * S));

  await page.locator('button[data-mode="side"]').click();
  await expect(page.locator('#tw-blade')).toBeHidden();
  await page.waitForTimeout(250);
  const sideSnap = await page.evaluate(READ_DUAL_SCREEN);
  expect(sideSnap.A).toEqual(expectedAt(backendA, 400 * S));
  expect(sideSnap.B).toEqual(expectedAt(backendB, 400 * S));

  expect(errors).toEqual([]);
});

test('5a. 404 on runB keeps run A running real data while B stays empty with error reason (never demo)', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  const missingB = 'missing_run_b_404';
  await routeFixture(page, RUN_A, dirA);
  await page.route(`**/api/v3/coordinator-runs/${missingB}**`, (route) =>
    route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' }),
  );

  await page.goto(`${baseURL}/twin-v3.html?run=${RUN_A}&runB=${missingB}&mode=side&t=0`);
  await expect(page.locator('#tw-shift')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
  await page.waitForFunction(() => (window as any).__QOIMA_TWIN_V3__?.snapshot().phase === 'ready', null, {
    timeout: 120_000,
  });

  await expect(page.locator('[data-qoima-source]')).toHaveAttribute('data-qoima-source', 'run');
  await expect(page.locator('#tw-shift-B')).toContainText('—');
  await expect(page.locator('#tw-shift-B')).toContainText('HTTP 404');
  await expect(page.locator('#tw-shift-diff')).toBeHidden();

  const snap = await page.evaluate(() => (window as any).__QOIMA_TWIN_V3__.snapshot());
  expect(snap.source_kind).toBe('coordinator_run');
  expect(snap.run.state).toBe('ready');
  expect(snap.runB.state).toBe('error');
  expect(snap.runB.error).toContain('RUN_HTTP_404');
  expect(snap.run_compare.actors.A).toHaveLength(5);
  expect(snap.run_compare.actors.B).toHaveLength(0);

  // Seek A to 540 s: A progresses with real run data, B remains empty with error text
  await page.evaluate(() => {
    const api = (window as any).__QOIMA_TWIN_V3__;
    api.setPlaying(false);
    api.seek(540);
  });
  const after = await page.evaluate(READ_DUAL_SCREEN);
  expect(after.A).toEqual(expectedAt(backendA, 540 * S));
  expect(after.B).toBeNull();
  expect(after.bText).toContain('— (HTTP 404)');
  expect(after.actors.A).toHaveLength(5);
  expect(after.actors.B).toHaveLength(0);

  expect(errors).toEqual([]);
});

test.describe('P1-6 dual-run parity', () => {
  test('dual «Расчёт» screen KPIs equal both backend snapshots: seek 10→80→20→80, 1×/60× playback, side↔swipe, cross-copy isolation', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await routeFixture(page, RUN_A, dirA);
    await routeFixture(page, RUN_B, dirB);

    await page.goto(`${baseURL}/twin-v3.html?run=${RUN_A}&runB=${RUN_B}&mode=side&t=0`);
    await expect(page.locator('#tw-shift')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
    await expect(page.locator('#tw-shift-title')).toContainText('Расчёт');
    await page.waitForFunction(() => (window as any).__QOIMA_TWIN_V3__?.snapshot().phase === 'ready', null, {
      timeout: 120_000,
    });

    const api = twinApi(page);
    const rows: DualCheckRow[] = [];
    await api('setPlaying', false);

    // (a) Seek sequence from TZ P1-6: 10→80→20→80 s, checking BOTH copies against their backend-kpis.json.
    for (const at of [10, 80, 20, 80]) {
      await api('seek', at);
      const shot = await page.evaluate(READ_DUAL_SCREEN);
      expect(shot.t, `seek ${at}s landed at requested time`).toBe(at);
      recordDualCheck(rows, `seek ${at}s`, shot);
    }

    // (d) Cross-copy isolation while paused at timestamps where A and B diverge.
    await api('seek', 180);
    const at180 = await page.evaluate(READ_DUAL_SCREEN);
    recordDualCheck(rows, 'diverge 180s (side)', at180);
    expect(at180.A).not.toEqual(at180.B);
    expect(at180.A!.picked).toBe(1);
    expect(at180.B!.picked).toBe(2);

    await api('seek', 405);
    const at405 = await page.evaluate(READ_DUAL_SCREEN);
    recordDualCheck(rows, 'diverge 405s (side)', at405);
    expect(at405.A).not.toEqual(at405.B);
    expect(at405.A!.workers_busy).toBe(0);
    expect(at405.B!.workers_busy).toBe(2);
    expect(at405.A!.on_belt).toBe(2);
    expect(at405.B!.on_belt).toBe(1);

    // (c) Part 1: switch side ↔ swipe while paused (at divergent t = 405 s) and re-check both copies.
    for (const mode of ['swipe', 'side'] as const) {
      await switchViewMode(page, mode);
      const shot = await page.evaluate(READ_DUAL_SCREEN);
      expect(shot.t, `paused mode ${mode} kept clock at 405s`).toBe(405);
      expect(shot.A, `paused mode ${mode}: A and B stay distinct`).not.toEqual(shot.B);
      expect(shot.A!.workers_busy).toBe(0);
      expect(shot.B!.workers_busy).toBe(2);
      recordDualCheck(rows, `paused 405s mode ${mode}`, shot);
    }

    // (b) Playback at 1× from 80 s, 60× from 20 s, and 60× from 500 s.
    // Reuse run-parity.spec.ts's CI software-WebGL tolerance: wait for wall time and clock movement,
    // pause, then compare both copies at the exact paused tick within max horizon.
    let pausedAfterPlay = 0;
    for (const [speed, from, ms] of [
      [1, 80, 2500],
      [60, 20, 4000],
      [60, 500, 3000],
    ] as const) {
      await api('seek', from);
      await api('setSpeed', speed);
      await api('setPlaying', true);
      await page.waitForTimeout(ms);
      await page.waitForFunction(
        (f) => (window as any).__QOIMA_TWIN_V3__.snapshot().t > f,
        from,
        { timeout: 60_000 },
      );
      await api('setPlaying', false);
      const shot = await page.evaluate(READ_DUAL_SCREEN);
      expect(shot.t, `${speed}× playback from ${from}s advanced`).toBeGreaterThan(from);
      expect(shot.t, `${speed}× playback from ${from}s stayed within max horizon`).toBeLessThanOrEqual(
        MAX_HORIZON_S,
      );
      recordDualCheck(rows, `play ${speed}× from ${from}s`, shot);
      pausedAfterPlay = shot.t;
    }

    // (c) Part 2: switch side ↔ swipe after playback and re-check both copies at the paused tick.
    for (const mode of ['swipe', 'side'] as const) {
      await switchViewMode(page, mode);
      const shot = await page.evaluate(READ_DUAL_SCREEN);
      expect(shot.t, `post-play mode ${mode} kept paused clock`).toBe(pausedAfterPlay);
      expect(shot.t, `post-play mode ${mode} stayed within max horizon`).toBeLessThanOrEqual(MAX_HORIZON_S);
      recordDualCheck(rows, `post-play mode ${mode}`, shot);
    }

    // (d) Re-verify cross-copy isolation after playback and view switches.
    for (const [at, checkLabel] of [
      [180, 'post-play diverge 180s'],
      [405, 'post-play diverge 405s'],
    ] as const) {
      await api('seek', at);
      const shot = await page.evaluate(READ_DUAL_SCREEN);
      recordDualCheck(rows, checkLabel, shot);
      const tick = Math.round(shot.t * S);
      expect(shot.A, `${checkLabel}: A must not equal B`).not.toEqual(shot.B);
      expect(shot.A, `${checkLabel}: A must not show B backend KPIs`).not.toEqual(expectedAt(backendB, tick));
      expect(shot.B, `${checkLabel}: B must not show A backend KPIs`).not.toEqual(expectedAt(backendA, tick));
    }

    expect(rows.length).toBeGreaterThanOrEqual(15);
    expect(
      rows.filter((r) => !r.screenA || !r.screenB),
      'both copies KPI text readable on screen',
    ).toEqual([]);
    expect(dualMismatches(rows), 'zero KPI mismatches across both copies').toEqual([]);
    expect(errors, 'zero pageerror').toEqual([]);
  });
});
