import { test, expect, type Page } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { loadCoordinatorRun, TICKS_PER_S, type CoordinatorRunData } from '../src/adaptive-v3/twin/coordinatorRun';
import {
  computeRunKpis,
  DEFAULT_THRESHOLDS,
  rationalValue,
  type CoordinatorManifest,
  type CoordinatorStatus,
  type RawCoordinatorEvent,
} from '../src/adaptive-v3/kpi/runKpis';
import {
  compareRuns,
  formatCompareDelta,
  formatCompareDeltaPct,
  formatCompareValue,
} from '../src/adaptive-v3/kpi/compareKpis';
import { routeApiDefaults } from './api-defaults';

const dirA = new URL('./fixtures/coordinator-run/', import.meta.url);
const dirB = new URL('./fixtures/coordinator-run-b/', import.meta.url);

type BackendKpisFixture = {
  run_id: string;
  observation_end_tick: number;
  change_points: [number, Record<string, number>][];
};

const kpisA = JSON.parse(readFileSync(new URL('backend-kpis.json', dirA), 'utf8')) as BackendKpisFixture;
const kpisB = JSON.parse(readFileSync(new URL('backend-kpis.json', dirB), 'utf8')) as BackendKpisFixture;
const statusA = JSON.parse(readFileSync(new URL('api/status.json', dirA), 'utf8')) as CoordinatorStatus;
const statusB = JSON.parse(readFileSync(new URL('api/status.json', dirB), 'utf8')) as CoordinatorStatus;
const manifestA = JSON.parse(readFileSync(new URL('api/manifest.json', dirA), 'utf8')) as CoordinatorManifest;
const manifestB = JSON.parse(readFileSync(new URL('api/manifest.json', dirB), 'utf8')) as CoordinatorManifest;

async function loadFixtureRun(dir: URL, runId: string): Promise<CoordinatorRunData> {
  const file = (p: string) => new URL('api/' + p, dir);
  const fake = async (u: string) => {
    const rest = u.replace(/^\/api\/v3\/coordinator-runs\/[^/?]+/, '');
    const p =
      rest === ''
        ? 'status.json'
        : rest === '/manifest'
          ? 'manifest.json'
          : rest.startsWith('/checkpoint')
            ? 'checkpoint.json'
            : rest.startsWith('/files/')
              ? `files/${rest.slice(7)}.json`
              : '';
    return p && existsSync(file(p)) ? new Response(readFileSync(file(p))) : new Response('', { status: 404 });
  };
  return loadCoordinatorRun(runId, fake);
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

test('1. second real fixture (variant B) matches its own backend status.metrics and backend-kpis.json', async () => {
  const runB = await loadFixtureRun(dirB, kpisB.run_id);
  const atH = statusB.metrics!.at_horizon!;
  const rep = computeRunKpis(runB, { status: statusB });

  expect(rep.horizonTick).toBe(kpisB.observation_end_tick);
  expect(rep.orders.arrived).toBe(atH.unit!.arrived_orders);
  expect(rep.orders.shipped).toBe(atH.unit!.completed_orders);
  expect(rep.orders.completedUnits).toBe(atH.unit!.completed_units);
  expect(rep.cycle.samples).toBe(atH.unit!.cycle.samples);
  expect(rep.cycle.meanTicks).toEqual(atH.unit!.cycle.mean_ticks);
  expect(rep.cycle.p95Ticks).toEqual(atH.unit!.cycle.p95_ticks);
  expect(rep.belt.admittedCarrierTicks).toBe(atH.observed!.belt!.admitted_carrier_ticks);
  expect(rep.belt.meanAdmittedCarriers).toEqual(atH.observed!.belt!.mean_admitted_carriers);
  expect(rep.belt.meanStoppedCarriers).toEqual(atH.observed!.belt!.mean_stopped_carriers);

  for (const [tick, expected] of kpisB.change_points) {
    const partial = computeRunKpis(runB, { upToTick: tick });
    expect(partial.orders.arrived).toBe(expected.orders_arrived);
    expect(partial.orders.shipped).toBe(expected.shipped);
    expect(partial.belt.currentAdmittedCarriers).toBe(expected.on_belt);
  }
});

test('2. comparing a run with itself gives delta = 0 everywhere and no comparability banner', async () => {
  const runA = await loadFixtureRun(dirA, kpisA.run_id);
  const input = { run: runA, status: statusA, manifest: manifestA };
  const cmp = compareRuns(input, input, { thresholds: DEFAULT_THRESHOLDS, bucketSec: 900 });

  expect(cmp.comparability.comparable).toBe(true);
  expect(cmp.comparability.issues).toEqual([]);
  expect(cmp.comparability.sameInputHash).toBe(true);
  expect(cmp.rows.length).toBeGreaterThan(10);

  for (const row of cmp.rows) {
    expect(row.valueA).toEqual(row.valueB);
    expect(row.sentiment).toBe('neutral');
    if (row.valueA !== null) {
      expect(row.delta).toBe(0);
      if (row.valueA !== 0) {
        expect(row.deltaPct).toBe(0);
        expect(row.deltaPctReason).toBeNull();
      } else {
        expect(row.deltaPct).toBeNull();
        expect(row.deltaPctReason).toContain('A = 0');
      }
    } else {
      expect(row.delta).toBeNull();
      expect(row.deltaPct).toBeNull();
    }
  }
});

test('3. A vs B: delta of every row equals B - A computed independently via single-run computeRunKpis', async () => {
  const runA = await loadFixtureRun(dirA, kpisA.run_id);
  const runB = await loadFixtureRun(dirB, kpisB.run_id);
  const opts = { thresholds: DEFAULT_THRESHOLDS, bucketSec: 900 };

  const singleA = computeRunKpis(runA, { status: statusA, ...opts });
  const singleB = computeRunKpis(runB, { status: statusB, ...opts });
  const cmp = compareRuns(
    { run: runA, status: statusA, manifest: manifestA },
    { run: runB, status: statusB, manifest: manifestB },
    opts,
  );

  expect(cmp.comparability.comparable).toBe(true);
  expect(cmp.comparability.issues).toEqual([]);
  expect(cmp.comparability.sameInputHash).toBe(false);

  // Independent expected map built strictly from calling computeRunKpis twice.
  const expectedPairs = new Map<string, [number | null, number | null]>([
    ['orders_arrived', [singleA.orders.arrived, singleB.orders.arrived]],
    ['orders_shipped', [singleA.orders.shipped, singleB.orders.shipped]],
    ['orders_backlog', [singleA.orders.backlog, singleB.orders.backlog]],
    ['orders_shipped_per_hour', [singleA.orders.shippedPerHour, singleB.orders.shippedPerHour]],
    ['orders_arrived_per_hour', [singleA.orders.arrivedPerHour, singleB.orders.arrivedPerHour]],
    ['cycle_mean', [singleA.cycle.meanMin, singleB.cycle.meanMin]],
    ['cycle_p95', [singleA.cycle.p95Min, singleB.cycle.p95Min]],
    [
      'belt_mean_admitted',
      [rationalValue(singleA.belt.meanAdmittedCarriers), rationalValue(singleB.belt.meanAdmittedCarriers)],
    ],
    ['belt_peak_admitted', [singleA.belt.peakAdmittedCarriers, singleB.belt.peakAdmittedCarriers]],
    [
      'belt_mean_stopped',
      [rationalValue(singleA.belt.meanStoppedCarriers), rationalValue(singleB.belt.meanStoppedCarriers)],
    ],
  ]);

  const roleMapA = new Map(singleA.roles.map((r) => [r.role, r]));
  const roleMapB = new Map(singleB.roles.map((r) => [r.role, r]));
  for (const role of new Set([...roleMapA.keys(), ...roleMapB.keys()])) {
    if (role !== 'transition') {
      expectedPairs.set(`role_roster:${role}`, [
        roleMapA.get(role)?.rosterFraction ?? null,
        roleMapB.get(role)?.rosterFraction ?? null,
      ]);
    }
    expectedPairs.set(`role_effective:${role}`, [
      roleMapA.get(role)?.effectiveRoleValue ?? null,
      roleMapB.get(role)?.effectiveRoleValue ?? null,
    ]);
  }

  const portMapA = new Map(singleA.ports.map((p) => [`${p.portId}:${p.workKind}`, p]));
  const portMapB = new Map(singleB.ports.map((p) => [`${p.portId}:${p.workKind}`, p]));
  for (const pk of new Set([...portMapA.keys(), ...portMapB.keys()])) {
    expectedPairs.set(`port_service:${pk}`, [
      rationalValue(portMapA.get(pk)?.serviceFraction),
      rationalValue(portMapB.get(pk)?.serviceFraction),
    ]);
    expectedPairs.set(`port_reservation:${pk}`, [
      rationalValue(portMapA.get(pk)?.reservationFraction),
      rationalValue(portMapB.get(pk)?.reservationFraction),
    ]);
  }

  for (const grp of ['constraint', 'gate', 'backlog', 'slot'] as const) {
    const gA = singleA.alerts.groups.find((g) => g.group === grp)!;
    const gB = singleB.alerts.groups.find((g) => g.group === grp)!;
    expectedPairs.set(`alert_group:${grp}`, [
      gA.checks.some((c) => c.evaluable) ? gA.episodes.length : null,
      gB.checks.some((c) => c.evaluable) ? gB.episodes.length : null,
    ]);
  }

  expect(cmp.rows.length).toBe(expectedPairs.size);
  for (const row of cmp.rows) {
    const exp = expectedPairs.get(row.key);
    expect(exp, `unexpected comparison row ${row.key}`).toBeDefined();
    const [expA, expB] = exp!;
    expect(row.valueA).toEqual(expA);
    expect(row.valueB).toEqual(expB);
    if (expA !== null && expB !== null) {
      expect(row.delta).toBeCloseTo(expB - expA, 12);
      if (expA !== 0) {
        expect(row.deltaPct).toBeCloseTo((expB - expA) / Math.abs(expA), 12);
      } else {
        expect(row.deltaPct).toBeNull();
      }
    } else {
      expect(row.delta).toBeNull();
      expect(row.deltaPct).toBeNull();
    }
  }

  // Variant B genuinely improves cycle time and belt stopped carriers over baseline A
  const rowByKey = Object.fromEntries(cmp.rows.map((r) => [r.key, r]));
  expect(rowByKey.cycle_mean.delta!).toBeLessThan(0);
  expect(rowByKey.cycle_mean.sentiment).toBe('better');
  expect(rowByKey.cycle_p95.delta!).toBeLessThan(0);
  expect(rowByKey.cycle_p95.sentiment).toBe('better');
  expect(rowByKey.belt_mean_stopped.delta!).toBeLessThan(0);
  expect(rowByKey.belt_mean_stopped.sentiment).toBe('better');

  // Ambiguous-direction KPIs stay neutral
  expect(rowByKey['role_roster:picker'].sentiment).toBe('neutral');
  expect(rowByKey['role_effective:picker'].sentiment).toBe('neutral');
  expect(rowByKey['port_service:OUT_S_EXPRESS:unit_parcel'].sentiment).toBe('neutral');
  expect(rowByKey.orders_arrived.sentiment).toBe('neutral');
  expect(rowByKey.belt_mean_admitted.sentiment).toBe('neutral');

  // Real variant differences extracted from backend checkpoint / status / events
  const diffText = cmp.variantDifferences.map((d) => `${d.label}: ${d.detail}`).join('\n');
  expect(diffText).toContain('P02');
  expect(diffText).toContain('K05');
  expect(diffText).toContain('S02');
  expect(diffText).toContain('O2');
});

test('4. runs with different horizon, order set, or release ticks produce comparability issues and null deltaPct', () => {
  const sec = (s: number) => s * TICKS_PER_S;
  const makeRun = (
    runId: string,
    horizonSec: number,
    orders: { id: string; arrivedSec: number; shippedSec: number }[],
  ): CoordinatorRunData => {
    let seq = 0;
    const events: RawCoordinatorEvent[] = [];
    for (const o of orders) {
      events.push({
        seq: seq++,
        tick: sec(o.arrivedSec),
        kind: 'order_arrived',
        actor_id: null,
        order_id: o.id,
        operation: null,
        belt_event: null,
      });
      events.push({
        seq: seq++,
        tick: sec(o.shippedSec),
        kind: 'shipped',
        actor_id: null,
        order_id: o.id,
        operation: null,
        belt_event: null,
        delta: { unit_ids: ['u1'] },
      });
    }
    events.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
    events.forEach((e, i) => (e.seq = i));
    return {
      run_id: runId,
      horizon_tick: sec(horizonSec),
      events,
      checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'v3:service:PK01' }], carts: [] },
    };
  };

  const base = makeRun('run-a', 900, [
    { id: 'O1', arrivedSec: 80, shippedSec: 200 },
    { id: 'O2', arrivedSec: 98, shippedSec: 250 },
  ]);
  const diffHorizon = makeRun('run-h', 1800, [
    { id: 'O1', arrivedSec: 80, shippedSec: 180 },
    { id: 'O2', arrivedSec: 98, shippedSec: 220 },
  ]);
  const diffOrders = makeRun('run-o', 900, [
    { id: 'O1', arrivedSec: 80, shippedSec: 200 },
    { id: 'O2', arrivedSec: 98, shippedSec: 250 },
    { id: 'O3', arrivedSec: 120, shippedSec: 300 },
  ]);
  const diffRelease = makeRun('run-r', 900, [
    { id: 'O1', arrivedSec: 80, shippedSec: 200 },
    { id: 'O2', arrivedSec: 150, shippedSec: 300 },
  ]);

  // Different horizon: 900 s vs 1800 s
  const cmpH = compareRuns({ run: base }, { run: diffHorizon });
  expect(cmpH.comparability.comparable).toBe(false);
  expect(cmpH.comparability.issues.some((i) => i.message.includes('900 с и 1800 с'))).toBe(true);
  for (const row of cmpH.rows) {
    expect(row.deltaPct).toBeNull();
    expect(row.sentiment).toBe('neutral');
    if (row.valueA !== null && row.valueB !== null) {
      expect(row.deltaPctReason).toContain('разный горизонт');
    }
  }

  // Different order set: 2 vs 3
  const cmpO = compareRuns({ run: base }, { run: diffOrders });
  expect(cmpO.comparability.comparable).toBe(false);
  expect(cmpO.comparability.issues.some((i) => i.message.includes('разный набор заказов: 2 и 3'))).toBe(true);
  for (const row of cmpO.rows) {
    expect(row.deltaPct).toBeNull();
    expect(row.sentiment).toBe('neutral');
    if (row.valueA !== null && row.valueB !== null) {
      expect(row.deltaPctReason).toContain('разный набор заказов');
    }
  }

  // Different release ticks for same order IDs
  const cmpR = compareRuns({ run: base }, { run: diffRelease });
  expect(cmpR.comparability.comparable).toBe(false);
  expect(cmpR.comparability.issues.some((i) => i.message.includes('разное время поступления заказов'))).toBe(true);
  for (const row of cmpR.rows) {
    expect(row.deltaPct).toBeNull();
  }

  // Missing status keeps constraint alert group null (never 0)
  const constraintRow = cmpH.rows.find((r) => r.key === 'alert_group:constraint')!;
  expect(constraintRow.valueA).toBeNull();
  expect(constraintRow.valueB).toBeNull();
  expect(constraintRow.delta).toBeNull();
  expect(constraintRow.reasonA).toContain('нет ответа status');
});

test('5. page e2e: kpi-v3.html?run=A&runB=B renders comparison table, chart, 3D links, banner and URL round-trip', async ({
  page,
}) => {
  const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await routeApiDefaults(page);
  await routeFixture(page, kpisA.run_id, dirA);
  await routeFixture(page, kpisB.run_id, dirB);

  // 5a. Open comparable A vs B directly from URL
  await page.goto(`${baseURL}/kpi-v3.html?run=${kpisA.run_id}&runB=${kpisB.run_id}`);
  await expect(page.locator('#kpi-result')).toBeVisible();
  await expect(page.locator('#kpi-compare')).toBeVisible();
  await expect(page.locator('#kpi-run')).toHaveValue(kpisA.run_id);
  await expect(page.locator('#kpi-run-b')).toHaveValue(kpisB.run_id);

  // No comparability warning banner for comparable runs; variant differences shown
  await expect(page.locator('#kpi-cmp-banner')).toBeHidden();
  await expect(page.locator('#kpi-cmp-badge')).toHaveAttribute('data-kind', 'ok');
  await expect(page.locator('#kpi-cmp-diff')).toBeVisible();
  await expect(page.locator('#kpi-cmp-diff-list')).toContainText('P02');
  await expect(page.locator('#kpi-cmp-diff-list')).toContainText('S02');

  // 3D links for both A and B
  await expect(page.locator('#kpi-3d')).toHaveText('Открыть A в 3D');
  await expect(page.locator('#kpi-3d')).toHaveAttribute('href', `twin-v3.html?run=${kpisA.run_id}`);
  await expect(page.locator('#kpi-3d-b')).toBeVisible();
  await expect(page.locator('#kpi-3d-b')).toHaveText('Открыть B в 3D');
  await expect(page.locator('#kpi-3d-b')).toHaveAttribute('href', `twin-v3.html?run=${kpisB.run_id}`);

  // Key rows in comparison table: orders, cycle with n, roles (roster + effective), port, belt, alert groups
  await expect(page.locator('tr[data-kpi-row="orders_arrived"]')).toBeVisible();
  await expect(page.locator('tr[data-kpi-row="orders_shipped"]')).toBeVisible();
  await expect(page.locator('tr[data-kpi-row="orders_shipped_per_hour"]')).toBeVisible();

  const cycleMeanRow = page.locator('tr[data-kpi-row="cycle_mean"]');
  await expect(cycleMeanRow.locator('[data-col="a"]')).toContainText('n = 2');
  await expect(cycleMeanRow.locator('[data-col="b"]')).toContainText('n = 2');
  await expect(cycleMeanRow.locator('[data-col="delta"]')).toHaveAttribute('data-sentiment', 'better');
  await expect(cycleMeanRow.locator('[data-col="delta-pct"]')).toHaveAttribute('data-sentiment', 'better');

  const cycleP95Row = page.locator('tr[data-kpi-row="cycle_p95"]');
  await expect(cycleP95Row.locator('[data-col="delta"]')).toHaveAttribute('data-sentiment', 'better');

  const pickerEffRow = page.locator('tr[data-kpi-row="role_effective:picker"]');
  await expect(pickerEffRow).toBeVisible();
  await expect(pickerEffRow.locator('[data-col="delta"]')).toHaveAttribute('data-sentiment', 'neutral');
  await expect(page.locator('tr[data-kpi-row="role_roster:picker"]')).toBeVisible();
  await expect(page.locator('tr[data-kpi-row="port_service:OUT_S_EXPRESS:unit_parcel"]')).toBeVisible();
  await expect(page.locator('tr[data-kpi-row="port_reservation:OUT_S_EXPRESS:unit_parcel"]')).toBeVisible();
  await expect(page.locator('tr[data-kpi-row="belt_mean_admitted"]')).toBeVisible();
  await expect(page.locator('tr[data-kpi-row="belt_mean_stopped"] [data-col="delta"]')).toHaveAttribute(
    'data-sentiment',
    'better',
  );
  for (const grp of ['constraint', 'gate', 'backlog', 'slot']) {
    await expect(page.locator(`tr[data-kpi-row="alert_group:${grp}"]`)).toBeVisible();
  }

  // Side-by-side interval chart with A and B legend and hover tooltip
  await expect(page.locator('#kpi-chart-legend')).toContainText(`A (${kpisA.run_id.slice(0, 8)})`);
  await expect(page.locator('#kpi-chart-legend')).toContainText(`B (${kpisB.run_id.slice(0, 8)})`);
  await expect(page.locator('#kpi-svg path.b-a')).toHaveCount(1);
  await expect(page.locator('#kpi-svg path.b-b')).toHaveCount(1);
  await page.locator('#kpi-svg .hit').first().hover();
  await expect(page.locator('#kpi-tip')).toBeVisible();
  await expect(page.locator('#kpi-tip')).toContainText('A:');
  await expect(page.locator('#kpi-tip')).toContainText('B:');

  // 5b. URL round-trip: clear B -> single-run mode removes runB from URL; re-enter B -> restores runB
  await page.locator('#kpi-run-b').fill('');
  await page.locator('#kpi-form button[type="submit"]').click();
  await expect(page.locator('#kpi-compare')).toBeHidden();
  await expect(page.locator('#kpi-3d-b')).toBeHidden();
  await expect(page.locator('#kpi-3d')).toHaveText('Открыть в 3D');
  expect(new URL(page.url()).searchParams.get('run')).toBe(kpisA.run_id);
  expect(new URL(page.url()).searchParams.get('runB')).toBeNull();

  await page.locator('#kpi-run-b').fill(kpisB.run_id);
  await page.locator('#kpi-form button[type="submit"]').click();
  await expect(page.locator('#kpi-compare')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('run')).toBe(kpisA.run_id);
  expect(new URL(page.url()).searchParams.get('runB')).toBe(kpisB.run_id);

  // 5c. Non-comparable run via mocked route -> banner visible and Δ % is "—" with reason
  const longRunId = 'non-comparable-long-run';
  await page.route(`**/api/v3/coordinator-runs/${longRunId}**`, (route) => {
    const rest = new URL(route.request().url()).pathname.split(longRunId)[1];
    if (rest === '/manifest') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          run_id: longRunId,
          transport: {
            engine_version: 'qoima-staff-coordinator-v3-proposal-3',
            event_chunks: [{ sha256: 'e0' }],
            snapshot_chunks: [{ tick: 0 }],
          },
        }),
      });
    }
    if (rest === '/checkpoint') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'v3:service:PK01' }], carts: [] } }),
      });
    }
    if (rest === '/files/e0') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify([
          { seq: 0, tick: 80_000_000, kind: 'order_arrived', actor_id: null, order_id: 'O1', operation: null, belt_event: null },
          { seq: 1, tick: 98_000_000, kind: 'order_arrived', actor_id: null, order_id: 'O2', operation: null, belt_event: null },
          { seq: 2, tick: 120_000_000, kind: 'order_arrived', actor_id: null, order_id: 'O3', operation: null, belt_event: null },
          { seq: 3, tick: 200_000_000, kind: 'shipped', actor_id: null, order_id: 'O1', operation: null, belt_event: null, delta: { unit_ids: ['u1'] } },
        ]),
      });
    }
    if (rest === '') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          run_id: longRunId,
          status: 'complete',
          observation_end_tick: 1_800_000_000,
          constraint_violations: [],
        }),
      });
    }
    return route.fulfill({ status: 404, body: '{}' });
  });

  await page.goto(`${baseURL}/kpi-v3.html?run=${kpisA.run_id}&runB=${longRunId}`);
  await expect(page.locator('#kpi-cmp-banner')).toBeVisible();
  await expect(page.locator('#kpi-cmp-banner')).toContainText('разный горизонт: 900 с и 1800 с');
  await expect(page.locator('#kpi-cmp-banner')).toContainText('разный набор заказов: 2 и 3');
  const shippedPctCell = page.locator('tr[data-kpi-row="orders_shipped"] [data-col="delta-pct"]');
  await expect(shippedPctCell).toContainText('—');
  await expect(shippedPctCell).toContainText('разный горизонт');

  // 5d. Invalid runB in URL is rejected before any fetch
  const invalidPaths: string[] = [];
  await page.route('**/api/v3/coordinator-runs/**', (route) => {
    invalidPaths.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, body: '{}' });
  });
  await page.goto(`${baseURL}/kpi-v3.html?run=${kpisA.run_id}&runB=../bad`);
  await expect(page.locator('#kpi-status')).toHaveAttribute('data-kind', 'error');
  await expect(page.locator('#kpi-status')).toContainText('ID прогона B');
  expect(invalidPaths).toEqual([]);

  expect(errors).toEqual([]);
});

test('6. shared formatter renders values rounding to zero unsigned and with neutral sentiment', () => {
  // Values that round to zero at display precision must never get a sign or better/worse sentiment.
  for (const [val, unit, expectedText] of [
    [-0, 'pct', '0,0 п.п.'],
    [-0.0004, 'pct', '0,0 п.п.'],
    [0.0004, 'pct', '0,0 п.п.'],
    [-0.004, 'min', '0,00 мин'],
    [0.004, 'min', '0,00 мин'],
    [-0.04, 'rate', '0,0'],
    [0.04, 'rate', '0,0'],
    [-0.0004, 'carriers', '0,000'],
    [0.0004, 'carriers', '0,000'],
    [-0.4, 'int', '0'],
    [0.4, 'int', '0'],
  ] as const) {
    for (const dir of ['higher-better', 'lower-better', 'neutral'] as const) {
      const res = formatCompareDelta(val, unit, dir, true);
      expect(res.text).toBe(expectedText);
      expect(res.isZero).toBe(true);
      expect(res.sentiment).toBe('neutral');
    }
  }

  for (const val of [-0, -0.0004, 0.0004]) {
    for (const dir of ['higher-better', 'lower-better', 'neutral'] as const) {
      const res = formatCompareDeltaPct(val, dir, true);
      expect(res.text).toBe('0,0 %');
      expect(res.isZero).toBe(true);
      expect(res.sentiment).toBe('neutral');
    }
  }

  expect(formatCompareValue(-0, 'pct')).toBe('0,0 %');
  expect(formatCompareValue(-0.0004, 'pct')).toBe('0,0 %');
  expect(formatCompareValue(-0.004, 'min')).toBe('0,00 мин');

  // Non-zero values at display precision keep their sign and direction sentiment.
  expect(formatCompareDelta(-0.0005, 'pct', 'lower-better', true)).toEqual({
    text: '−0,1 п.п.',
    sentiment: 'better',
    isZero: false,
  });
  expect(formatCompareDelta(0.0005, 'pct', 'lower-better', true)).toEqual({
    text: '+0,1 п.п.',
    sentiment: 'worse',
    isZero: false,
  });
  expect(formatCompareDelta(-0.005, 'min', 'lower-better', true)).toEqual({
    text: '−0,01 мин',
    sentiment: 'better',
    isZero: false,
  });
  expect(formatCompareDeltaPct(-0.0005, 'lower-better', true)).toEqual({
    text: '−0,1 %',
    sentiment: 'better',
    isZero: false,
  });
  expect(formatCompareDeltaPct(0.0005, 'higher-better', false)).toEqual({
    text: '+0,1 %',
    sentiment: 'neutral',
    isZero: false,
  });

  // compareRuns sentiment must also stay neutral when a directional delta rounds to 0 at display precision.
  const makeCycleRun = (runId: string, shippedTick: number): CoordinatorRunData => ({
    run_id: runId,
    horizon_tick: 900 * TICKS_PER_S,
    events: [
      { seq: 0, tick: 100 * TICKS_PER_S, kind: 'order_arrived', actor_id: null, order_id: 'O1', operation: null, belt_event: null },
      { seq: 1, tick: shippedTick, kind: 'shipped', actor_id: null, order_id: 'O1', operation: null, belt_event: null, delta: { unit_ids: ['u1'] } },
    ],
    checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'v3:service:PK01' }], carts: [] },
  });
  // Difference of -0.06 s = -0.001 min rounds to 0,00 мин (display precision is 2 decimals).
  const cmpTiny = compareRuns(
    { run: makeCycleRun('tiny-a', 200 * TICKS_PER_S) },
    { run: makeCycleRun('tiny-b', 200 * TICKS_PER_S - 60_000) },
  );
  const cycleRow = cmpTiny.rows.find((r) => r.key === 'cycle_mean')!;
  expect(cycleRow.delta!).toBeLessThan(0);
  expect(cycleRow.sentiment).toBe('neutral');
});

test('7. comparison mode at 1440x900: no horizontal overflow, no signed zero, and single-run sections labelled', async ({
  page,
}) => {
  const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.setViewportSize({ width: 1440, height: 900 });
  await routeApiDefaults(page);
  await routeFixture(page, kpisA.run_id, dirA);
  await routeFixture(page, kpisB.run_id, dirB);

  await page.goto(`${baseURL}/kpi-v3.html?run=${kpisA.run_id}&runB=${kpisB.run_id}`);
  await expect(page.locator('#kpi-compare')).toBeVisible();

  const shortA = kpisA.run_id.slice(0, 8);
  const shortB = kpisB.run_id.slice(0, 8);

  // Defect 1: shell header source badge fits without horizontal overflow at 1440x900, full IDs in title.
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    badgeRight: document.getElementById('qs-source')?.getBoundingClientRect().right ?? 0,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(1440);
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
  expect(overflow.badgeRight).toBeLessThanOrEqual(1440);

  const badge = page.locator('#qs-source');
  await expect(badge).toHaveAttribute('title', new RegExp(`${shortA}.*${shortB}`));

  // Defect 2: negative zero on role_roster:shipper (and any delta cell) renders unsigned and neutral.
  const shipperRow = page.locator('tr[data-kpi-row="role_roster:shipper"]');
  await expect(shipperRow.locator('[data-col="delta"]')).toHaveText('0,0 п.п.');
  await expect(shipperRow.locator('[data-col="delta"]')).toHaveAttribute('data-sentiment', 'neutral');
  await expect(shipperRow.locator('[data-col="delta-pct"]')).toHaveText('0,0 %');
  await expect(shipperRow.locator('[data-col="delta-pct"]')).toHaveAttribute('data-sentiment', 'neutral');

  const allDeltaTexts = await page.locator('#kpi-cmp-body td.kpi-delta').allTextContents();
  for (const text of allDeltaTexts) {
    expect(text).not.toMatch(/[+−-]0(?:,0+)?(?:\s|$)/);
  }

  // Defect 3: single-run sections below the comparison clearly state run A; interval table states A and B.
  await expect(page.locator('#kpi-single-label')).toContainText(`A (${shortA})`);
  await expect(page.locator('#kpi-alerts-heading')).toHaveText(`Алерты и ограничения модели — прогон A (${shortA})`);
  await expect(page.locator('#kpi-materials-summary')).toContainText(`— прогон A (${shortA})`);
  await expect(page.locator('#kpi-intervals-summary')).toHaveText(`Таблица по интервалам — A (${shortA}) и B (${shortB})`);
  await expect(page.locator('#kpi-roles-heading')).toHaveText(`Загрузка по ролям — прогон A (${shortA})`);
  await expect(page.locator('#kpi-ports-heading')).toHaveText(`Занятость ворот (портов) — прогон A (${shortA})`);
  await expect(page.locator('#kpi-belt-heading')).toHaveText(`Нагрузка конвейера (ленты) — прогон A (${shortA})`);

  // Reverting to single-run mode removes the comparison suffixes.
  await page.locator('#kpi-run-b').fill('');
  await page.locator('#kpi-form button[type="submit"]').click();
  await expect(page.locator('#kpi-compare')).toBeHidden();
  await expect(page.locator('#kpi-alerts-heading')).toHaveText('Алерты и ограничения модели');
  await expect(page.locator('#kpi-intervals-summary')).toHaveText('Таблица по интервалам');
  await expect(page.locator('#kpi-roles-heading')).toHaveText('Загрузка по ролям');
  await expect(page.locator('#kpi-ports-heading')).toHaveText('Занятость ворот (портов)');
  await expect(page.locator('#kpi-belt-heading')).toHaveText('Нагрузка конвейера (ленты)');

  expect(errors).toEqual([]);
});
