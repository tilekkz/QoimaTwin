import { test, expect } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { loadCoordinatorRun, TICKS_PER_S, type CoordinatorRunData } from '../src/adaptive-v3/twin/coordinatorRun';
import {
  computeRunKpis,
  DEFAULT_THRESHOLDS,
  formatTickHms,
  reduceEvents,
  summarizeRunKpis,
  type CoordinatorStatus,
  type RawCoordinatorEvent,
} from '../src/adaptive-v3/kpi/runKpis';
import { routeApiDefaults } from './api-defaults';

const dir = new URL('./fixtures/coordinator-run/', import.meta.url);
const kpis = JSON.parse(readFileSync(new URL('backend-kpis.json', dir), 'utf8')) as {
  run_id: string;
  observation_end_tick: number;
  change_points: [number, Record<string, number>][];
};
const fixtureStatus = JSON.parse(readFileSync(new URL('api/status.json', dir), 'utf8')) as CoordinatorStatus;

async function fixtureRun(): Promise<CoordinatorRunData> {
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
  return loadCoordinatorRun(kpis.run_id, fake);
}

test('1. parity: runKpis matches backend status.metrics.at_horizon on the stored fixture', async () => {
  const run = await fixtureRun();
  const atH = fixtureStatus.metrics!.at_horizon!;

  // Verify both events-only computation (status = null) and with status attached.
  const fromEvents = computeRunKpis(run, { status: null });
  const withStatus = computeRunKpis(run, { status: fixtureStatus });

  for (const rep of [fromEvents, withStatus]) {
    // Cycle mean / P95 / samples
    expect(rep.cycle.samples).toBe(atH.unit!.cycle.samples);
    expect(rep.cycle.meanTicks).toEqual(atH.unit!.cycle.mean_ticks);
    expect(rep.cycle.p95Ticks).toEqual(atH.unit!.cycle.p95_ticks);
    expect(rep.unitCycle).toEqual(rep.cycle);

    // Completed units
    expect(rep.orders.completedUnits).toBe(atH.unit!.completed_units);
    expect(rep.orders.unitCompletedUnits).toBe(atH.unit!.completed_units);

    // Port service & reservation fractions
    expect(rep.ports.length).toBe(atH.ports!.length);
    expect(rep.ports[0].portId).toBe(atH.ports![0].port_id);
    expect(rep.ports[0].serviceTicks).toBe(atH.ports![0].service_ticks);
    expect(rep.ports[0].serviceFraction).toEqual(atH.ports![0].service_fraction);
    expect(rep.ports[0].reservationFraction).toEqual(atH.ports![0].reservation_fraction);
    expect(rep.ports[0].completedJobs).toBe(atH.ports![0].completed_jobs);
    expect(rep.ports[0].completedUnits).toBe(atH.ports![0].completed_units);

    // Belt carrier integral & mean
    expect(rep.belt.admittedCarrierTicks).toBe(atH.observed!.belt!.admitted_carrier_ticks);
    expect(rep.belt.meanAdmittedCarriers).toEqual(atH.observed!.belt!.mean_admitted_carriers);
    expect(rep.belt.currentAdmittedCarriers).toBe(atH.observed!.belt!.current_admitted_carriers);
  }

  // With status: backend effective-role utilisation and stopped belt metrics match exactly.
  const roleByKey = Object.fromEntries(withStatus.roles.map((r) => [r.role, r]));
  expect(roleByKey.picker.effectiveRoleFraction).toEqual(atH.labor!.role_paid_fraction!.pick);
  expect(roleByKey.packer.effectiveRoleFraction).toEqual(atH.labor!.role_paid_fraction!.pack);
  expect(roleByKey.shipper.effectiveRoleFraction).toEqual(atH.labor!.role_paid_fraction!.ship);
  expect(withStatus.belt.meanStoppedCarriers).toEqual(atH.observed!.belt!.mean_stopped_carriers);
  expect(withStatus.belt.stoppedCarrierTicks).toBe(atH.observed!.belt!.stopped_carrier_ticks);

  // Fixture has 0 receipts and 0 whole-HU orders: those checks must be marked non-evaluable, not "no alerts".
  const gateGroup = withStatus.alerts.groups.find((g) => g.group === 'gate')!;
  const recCheck = gateGroup.checks.find((c) => c.key === 'receipt_gate')!;
  const wholeCheck = gateGroup.checks.find((c) => c.key === 'whole_gate')!;
  expect(recCheck.evaluable).toBe(false);
  expect(recCheck.reason).toContain('нет событий приёмки');
  expect(wholeCheck.evaluable).toBe(false);
  expect(wholeCheck.reason).toContain('нет событий отгрузки целых ГЕ');
});

test('2. counts match backend-kpis.json change points at the horizon and incrementally up to tick T', async () => {
  const run = await fixtureRun();
  const finalPoint = kpis.change_points[kpis.change_points.length - 1][1];
  const full = computeRunKpis(run, { status: fixtureStatus });
  expect(full.horizonTick).toBe(kpis.observation_end_tick);
  expect(full.orders.arrived).toBe(finalPoint.orders_arrived);
  expect(full.orders.shipped).toBe(finalPoint.shipped);
  expect(full.orders.backlog).toBe(finalPoint.orders_arrived - finalPoint.shipped);

  // Incremental reducer parity at every backend change point tick.
  for (const [tick, expected] of kpis.change_points) {
    const partial = computeRunKpis(run, { upToTick: tick });
    expect(partial.orders.arrived).toBe(expected.orders_arrived);
    expect(partial.orders.shipped).toBe(expected.shipped);
    expect(partial.belt.currentAdmittedCarriers).toBe(expected.on_belt);
  }
});

test('3. alert episodes on a hand-built event list match hand-counted expectations', () => {
  const sec = (s: number) => s * TICKS_PER_S;
  let seq = 0;
  const ev = (
    tickSec: number,
    kind: string,
    extra: Partial<RawCoordinatorEvent> = {},
  ): RawCoordinatorEvent => ({
    seq: seq++,
    tick: sec(tickSec),
    kind,
    actor_id: null,
    order_id: null,
    operation: null,
    belt_event: null,
    ...extra,
  });

  const events: RawCoordinatorEvent[] = [
    // Backlog reaches 5 at t=40s (O1..O5 arrived), drops below 5 at t=150s when O1 ships.
    ev(0, 'order_arrived', { order_id: 'O1' }),
    ev(10, 'order_arrived', { order_id: 'O2' }),
    ev(20, 'order_arrived', { order_id: 'O3' }),
    ev(30, 'order_arrived', { order_id: 'O4' }),
    ev(40, 'order_arrived', { order_id: 'O5' }),

    // Output queue reaches 3 at t=60s, peaks at 4 at t=90s, drops to 2 at t=120s.
    ev(50, 'output_ready', { order_id: 'O1' }),
    ev(55, 'output_ready', { order_id: 'O2' }),
    ev(60, 'output_ready', { order_id: 'O3' }),
    ev(90, 'output_ready', { order_id: 'O4' }),

    // Slot S1 hits 0 units at t=70s, replenished to 10 at t=200s.
    ev(70, 'picked', {
      order_id: 'O1',
      delta: {
        before: [{ container: { container_id: 'H1', owner_id: 'v3:slot:SMALL_E:001:L1:B1' }, units: [{}] }],
        after: [{ container: { container_id: 'H1', owner_id: 'v3:slot:SMALL_E:001:L1:B1' }, units: [] }],
      },
    }),

    // Output queue drops to 3 at t=110s, then 2 at t=120s -> episode [60s, 120s] with peak 4.
    ev(110, 'output_collected', { order_id: 'O1' }),
    ev(120, 'output_collected', { order_id: 'O2' }),

    // O1 ships at t=150s -> backlog drops from 5 to 4 -> episode [40s, 150s] with peak 5.
    ev(150, 'shipped', {
      order_id: 'O1',
      delta: { unit_ids: ['u1', 'u2'] },
    }),

    // O2 carry finishes at port OUT_S_EXPRESS at t=180s, shipping_service starts at t=255s -> 75s wait (> 60s).
    ev(180, 'operation_completed', {
      order_id: 'O2',
      actor_id: 'S01',
      operation: {
        kind: 'carry',
        start_tick: sec(160),
        planned_end_tick: sec(180),
        source_node: 'v3:service:CONVEYOR_OUT',
        target_node: 'v3:service:OUT_S_EXPRESS',
        cart_id: null,
        carrying_id: 'P2',
        route: null,
      },
    }),

    // Slot S1 replenished to 10 units at t=200s -> episode [70s, 200s].
    ev(200, 'receipt_putaway', {
      order_id: 'R1',
      delta: {
        after: [{ container: { container_id: 'H1', owner_id: 'v3:slot:SMALL_E:001:L1:B1' }, units: Array(10).fill({}) }],
      },
    }),

    // Slot S2 hits 0 at t=240s and stays empty until horizon (300s) -> ongoing episode [240s, 300s].
    ev(240, 'picked', {
      order_id: 'O3',
      delta: {
        after: [{ container: { container_id: 'H2', owner_id: 'v3:slot:SMALL_E:002:L1:B1' }, units: [] }],
      },
    }),

    ev(255, 'operation_started', {
      order_id: 'O2',
      actor_id: 'S01',
      operation: {
        kind: 'shipping_service',
        start_tick: sec(255),
        planned_end_tick: sec(275),
        source_node: 'v3:service:OUT_S_EXPRESS',
        target_node: 'v3:service:OUT_S_EXPRESS',
        cart_id: null,
        carrying_id: 'P2',
        route: null,
      },
    }),
  ];

  const syntheticRun: CoordinatorRunData = {
    run_id: 'hand-counted-test',
    horizon_tick: sec(300),
    events,
    checkpoint: {
      tick: 0,
      workers: [{ actor_id: 'P01', node: 'n1' }, { actor_id: 'S01', node: 'n2' }],
      carts: [],
    },
  };

  const syntheticStatus: CoordinatorStatus = {
    observation_end_tick: sec(300),
    constraint_violations: [
      { tick: sec(125), actor_id: 'P01', reason: 'PRIMARY_BREAK_NOT_CLEAN', intent_id: null },
    ],
  };

  const report = computeRunKpis(syntheticRun, {
    status: syntheticStatus,
    thresholds: DEFAULT_THRESHOLDS,
  });

  // Output queue episode: 00:01:00 -> 00:02:00, peak 4
  const outQ = report.alerts.episodes.filter((e) => e.subtype === 'output_queue');
  expect(outQ).toHaveLength(1);
  expect(outQ[0].startHms).toBe('00:01:00');
  expect(outQ[0].endHms).toBe('00:02:00');
  expect(outQ[0].measuredValue).toBe(4);
  expect(outQ[0].ongoing).toBe(false);

  // Parcel gate wait episode: 00:03:00 -> 00:04:15, 75 s
  const gateW = report.alerts.episodes.filter((e) => e.subtype === 'parcel_gate_wait');
  expect(gateW).toHaveLength(1);
  expect(gateW[0].startHms).toBe('00:03:00');
  expect(gateW[0].endHms).toBe('00:04:15');
  expect(gateW[0].measuredValue).toBeCloseTo(75, 6);

  // Backlog episode: 00:00:40 -> 00:02:30, peak 5
  const backlog = report.alerts.episodes.filter((e) => e.subtype === 'wip_backlog');
  expect(backlog).toHaveLength(1);
  expect(backlog[0].startHms).toBe('00:00:40');
  expect(backlog[0].endHms).toBe('00:02:30');
  expect(backlog[0].measuredValue).toBe(5);

  // Slot low-stock episodes: S1 [00:01:10, 00:03:20] closed; S2 [00:04:00, 00:05:00] ongoing
  const slots = report.alerts.episodes.filter((e) => e.subtype === 'slot_low_stock');
  expect(slots).toHaveLength(2);
  expect(slots[0].startHms).toBe('00:01:10');
  expect(slots[0].endHms).toBe('00:03:20');
  expect(slots[0].measuredValue).toBe(0);
  expect(slots[0].ongoing).toBe(false);
  expect(slots[1].startHms).toBe('00:04:00');
  expect(slots[1].endHms).toBe('00:05:00');
  expect(slots[1].measuredValue).toBe(0);
  expect(slots[1].ongoing).toBe(true);

  // Exact backend constraint violation
  const violations = report.alerts.episodes.filter((e) => e.group === 'constraint');
  expect(violations).toHaveLength(1);
  expect(violations[0].startHms).toBe('00:02:05');
  expect(violations[0].subtype).toBe('PRIMARY_BREAK_NOT_CLEAN');

  // Optional user targets fire only when enabled
  const withTargets = computeRunKpis(syntheticRun, {
    status: syntheticStatus,
    thresholds: { ...DEFAULT_THRESHOLDS, targetOrdersPerHour: 20, targetCycleMin: 2 },
  });
  expect(withTargets.alerts.episodes.filter((e) => e.subtype === 'target_orders_per_hour')).toHaveLength(1);
  expect(withTargets.alerts.episodes.filter((e) => e.subtype === 'target_cycle_min')).toHaveLength(1);
});

test('4. page test: renders fixture KPIs matching runKpis and reacts live to threshold edits without errors', async ({
  page,
}) => {
  const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await routeApiDefaults(page);
  await page.route(`**/api/v3/coordinator-runs/${kpis.run_id}**`, (route) => {
    const rest = new URL(route.request().url()).pathname.split(kpis.run_id)[1];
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
    return p
      ? route.fulfill({ contentType: 'application/json', body: readFileSync(new URL('api/' + p, dir)) })
      : route.fulfill({ status: 404, body: '{}' });
  });

  const expected = computeRunKpis(await fixtureRun(), {
    status: fixtureStatus,
    thresholds: DEFAULT_THRESHOLDS,
    bucketSec: 900,
  });

  await page.goto(`${baseURL}/kpi-v3.html?run=${kpis.run_id}`);
  await expect(page.locator('#kpi-result')).toBeVisible();
  await expect(page.locator('#kpi-run')).toHaveValue(kpis.run_id);
  await expect(page.locator('[data-qoima-source="run"]')).toContainText(/прогон/i);

  // KPI cards match runKpis
  await expect(page.locator('#kpi-val-arrived')).toHaveText(String(expected.orders.arrived));
  await expect(page.locator('#kpi-val-shipped')).toHaveText(String(expected.orders.shipped));
  await expect(page.locator('#kpi-sub-shipped')).toContainText(String(expected.orders.completedUnits));
  const fmt2 = (v: number) => v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  await expect(page.locator('#kpi-val-cycle')).toContainText(fmt2(expected.cycle.meanMin!));
  await expect(page.locator('#kpi-val-cycle')).toContainText(fmt2(expected.cycle.p95Min!));
  await expect(page.locator('#kpi-val-alerts')).toHaveText(String(expected.alerts.totalEpisodes));

  // Port fraction numerator/denominator and belt fraction shown on screen
  await expect(page.locator('#kpi-ports')).toContainText('OUT_S_EXPRESS');
  await expect(page.locator('#kpi-ports')).toContainText(
    `${expected.ports[0].serviceFraction!.numerator}/${expected.ports[0].serviceFraction!.denominator}`,
  );
  await expect(page.locator('#kpi-belt')).toContainText(
    `${expected.belt.meanAdmittedCarriers!.numerator}/${expected.belt.meanAdmittedCarriers!.denominator}`,
  );
  await expect(page.locator('#kpi-roles')).toContainText('по данным расчёта, эффективная роль');

  // Plain-Russian V3 caveats and missing-event notices
  await expect(page.locator('#kpi-alerts-list')).toContainText('в этом прогоне нет событий приёмки');
  await expect(page.locator('#kpi-alerts-list')).toContainText('нет планового графика');
  await expect(page.locator('#kpi-alerts-list')).toContainText('нет норм min/max');

  // Lowering backlog threshold to 2 triggers an alert episode on the 2-order fixture (00:01:38–00:08:01)
  await expect(page.locator('[data-alert-subtype="wip_backlog"]')).toHaveCount(0);
  await page.locator('#th-backlog').fill('2');
  await expect(page.locator('[data-alert-subtype="wip_backlog"]')).toHaveCount(1);
  await expect(page.locator('[data-alert-subtype="wip_backlog"]')).toContainText(
    `${formatTickHms(98_000_000)}–${formatTickHms(481_190_004)}`,
  );
  await expect(page.locator('#kpi-val-alerts')).toHaveText('1');

  // Hovering an interval bar shows tooltip; Reset restores default threshold and clears the alert
  await page.locator('#kpi-svg .hit').first().hover();
  await expect(page.locator('#kpi-tip')).toBeVisible();

  await page.locator('#kpi-reset').click();
  await expect(page.locator('#th-backlog')).toHaveValue(String(DEFAULT_THRESHOLDS.maxBacklog));
  await expect(page.locator('[data-alert-subtype="wip_backlog"]')).toHaveCount(0);
  await expect(page.locator('#kpi-val-alerts')).toHaveText('0');

  expect(errors).toEqual([]);
});

function mkEventFactory() {
  const sec = (s: number) => Math.round(s * TICKS_PER_S);
  let seq = 0;
  return {
    sec,
    ev: (tickSec: number, kind: string, extra: Partial<RawCoordinatorEvent> = {}): RawCoordinatorEvent => ({
      seq: seq++,
      tick: sec(tickSec),
      kind,
      actor_id: null,
      order_id: null,
      operation: null,
      belt_event: null,
      ...extra,
    }),
  };
}

test('5. defect #1: receipt_wait and whole_wait close on admission without fabricating false alerts', () => {
  const { sec, ev } = mkEventFactory();
  const op = (kind: string, startSec: number, endSec: number, node: string) => ({
    kind,
    start_tick: sec(startSec),
    planned_end_tick: sec(endSec),
    source_node: node,
    target_node: node,
    cart_id: null,
    carrying_id: null,
    route: null,
  });
  const events: RawCoordinatorEvent[] = [
    ev(0, 'whole_arrived', { order_id: 'W1' }),
    ev(0, 'whole_wait_changed', { order_id: 'W1', whole_order: { wait_reason: 'shipper_busy' } }),
    ev(10, 'whole_admitted', { order_id: 'W1', actor_id: 'S01' }),
    ev(80, 'operation_started', {
      order_id: 'W1',
      actor_id: 'S01',
      operation: op('whole_service', 80, 90, 'v3:service:OUT_W1'),
    }),
    ev(0, 'receipt_arrived', { order_id: 'R1' }),
    ev(0, 'receipt_wait_changed', { order_id: 'R1', receipt: { wait_reason: 'receiver_busy' } }),
    ev(10, 'receipt_admitted', { order_id: 'R1', actor_id: 'R01' }),
    ev(80, 'operation_started', {
      order_id: 'R1',
      actor_id: 'R01',
      operation: op('receipt_service', 80, 90, 'v3:service:IN_R1'),
    }),
  ];
  const run: CoordinatorRunData = {
    run_id: 'defect-1',
    horizon_tick: sec(120),
    events,
    checkpoint: { tick: 0, workers: [{ actor_id: 'S01', node: 'n1' }, { actor_id: 'R01', node: 'n2' }], carts: [] },
  };
  const report = computeRunKpis(run, { thresholds: DEFAULT_THRESHOLDS });
  expect(report.alerts.episodes.filter((e) => e.subtype === 'whole_wait')).toHaveLength(0);
  expect(report.alerts.episodes.filter((e) => e.subtype === 'receipt_wait')).toHaveLength(0);
});

test('6. defect #2: overlapping work intervals for the same actor are unioned in role workSec', () => {
  const { sec, ev } = mkEventFactory();
  const op = (startSec: number, endSec: number) => ({
    kind: 'pick',
    start_tick: sec(startSec),
    planned_end_tick: sec(endSec),
    source_node: 'n1',
    target_node: 'n1',
    cart_id: null,
    carrying_id: null,
    route: null,
  });
  const run: CoordinatorRunData = {
    run_id: 'defect-2-kpi',
    horizon_tick: sec(60),
    events: [
      ev(0, 'operation_started', { actor_id: 'P01', operation: op(0, 30) }),
      ev(15, 'operation_started', { actor_id: 'P01', operation: op(15, 45) }),
    ],
    checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'n1' }], carts: [] },
  };
  const report = computeRunKpis(run);
  const picker = report.roles.find((r) => r.role === 'picker')!;
  expect(picker.workSec).toBeCloseTo(45, 6);
  expect(picker.rosterFraction).toBeCloseTo(0.75, 6);
});

test('7. defect #3: role transfer produces a single transition row with rosterCount 0 and null rosterFraction', () => {
  const { sec, ev } = mkEventFactory();
  const roleView = {
    intent_id: 'tr-1',
    actor_id: 'P01',
    departed_tick: sec(1),
    activated_tick: sec(2),
    return_started_tick: null,
    restored_tick: null,
  };
  const run: CoordinatorRunData = {
    run_id: 'defect-3',
    horizon_tick: sec(10),
    events: [
      ev(1, 'operation_started', {
        actor_id: 'P01',
        role_view: roleView,
        operation: {
          kind: 'role_outward',
          start_tick: sec(1),
          planned_end_tick: sec(2),
          source_node: 'n1',
          target_node: 'n2',
          cart_id: null,
          carrying_id: null,
          route: null,
        },
      }),
    ],
    checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'n1' }], carts: [] },
  };
  const status: CoordinatorStatus = {
    observation_end_tick: sec(10),
    metrics: {
      at_horizon: {
        tick: sec(10),
        labor: {
          paid_ticks: sec(1),
          roster_paid_fraction: { numerator: 1, denominator: 10 },
          available_roster_paid_fraction: { numerator: 1, denominator: 10 },
          paid_ticks_by_effective_role: { pick: 0, transition: sec(1) },
          role_paid_fraction: { pick: { numerator: 0, denominator: 1 }, transition: { numerator: 1, denominator: 2 } },
        },
      },
    },
  };
  const report = computeRunKpis(run, { status });
  const transRows = report.roles.filter((r) => r.role === 'transition');
  expect(transRows).toHaveLength(1);
  expect(transRows[0].rosterCount).toBe(0);
  expect(transRows[0].rosterFraction).toBeNull();
  expect(transRows[0].effectiveRoleFraction).toEqual({ numerator: 1, denominator: 2 });
});

test('8. defect #6: receipt_approach and whole_buffer do not duplicate receipt_wait / whole_wait episodes', () => {
  const { sec, ev } = mkEventFactory();
  const op = (kind: string, startSec: number, endSec: number, node: string) => ({
    kind,
    start_tick: sec(startSec),
    planned_end_tick: sec(endSec),
    source_node: node,
    target_node: node,
    cart_id: null,
    carrying_id: null,
    route: null,
  });
  const events: RawCoordinatorEvent[] = [
    ev(0, 'whole_arrived', { order_id: 'W1' }),
    ev(100, 'operation_completed', {
      order_id: 'W1',
      actor_id: 'S01',
      operation: op('whole_place_buffer', 90, 100, 'v3:buf:B1'),
    }),
    ev(100, 'whole_wait_changed', { order_id: 'W1', whole_order: { wait_reason: 'port_busy' } }),
    ev(200, 'whole_wait_changed', { order_id: 'W1', whole_order: { wait_reason: null } }),
    ev(200, 'operation_started', {
      order_id: 'W1',
      actor_id: 'S01',
      operation: op('whole_pick_buffer', 200, 205, 'v3:buf:B1'),
    }),
    ev(0, 'receipt_arrived', { order_id: 'R1' }),
    ev(100, 'operation_completed', {
      order_id: 'R1',
      actor_id: 'R01',
      operation: op('receipt_approach', 80, 100, 'v3:service:IN_R1'),
    }),
    ev(100, 'receipt_wait_changed', { order_id: 'R1', receipt: { wait_reason: 'port_busy' } }),
    ev(200, 'receipt_wait_changed', { order_id: 'R1', receipt: { wait_reason: null } }),
    ev(200, 'operation_started', {
      order_id: 'R1',
      actor_id: 'R01',
      operation: op('receipt_service', 200, 210, 'v3:service:IN_R1'),
    }),
  ];
  const run: CoordinatorRunData = {
    run_id: 'defect-6',
    horizon_tick: sec(300),
    events,
    checkpoint: { tick: 0, workers: [{ actor_id: 'S01', node: 'n1' }, { actor_id: 'R01', node: 'n2' }], carts: [] },
  };
  const report = computeRunKpis(run, { thresholds: DEFAULT_THRESHOLDS });
  const wholeEps = report.alerts.episodes.filter((e) => e.subtype === 'whole_wait' || e.subtype === 'whole_buffer');
  const receiptEps = report.alerts.episodes.filter(
    (e) => e.subtype === 'receipt_wait' || e.subtype === 'receipt_approach_gate',
  );
  expect(wholeEps).toHaveLength(1);
  expect(wholeEps[0].subtype).toBe('whole_wait');
  expect(wholeEps[0].measuredValue).toBeCloseTo(100, 6);
  expect(receiptEps).toHaveLength(1);
  expect(receiptEps[0].subtype).toBe('receipt_wait');
  expect(receiptEps[0].measuredValue).toBeCloseTo(100, 6);
});

test('9. defect #8: zero-horizon run produces zero-duration interval with null rates', () => {
  const { ev } = mkEventFactory();
  const run: CoordinatorRunData = {
    run_id: 'defect-8',
    horizon_tick: 0,
    events: [ev(0, 'order_arrived', { order_id: 'O1' })],
    checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'n1' }], carts: [] },
  };
  const report = computeRunKpis(run, { upToTick: 0 });
  expect(report.orders.arrivedPerHour).toBeNull();
  expect(report.orders.shippedPerHour).toBeNull();
  expect(report.intervals.rows).toHaveLength(1);
  expect(report.intervals.rows[0].startSec).toBe(0);
  expect(report.intervals.rows[0].endSec).toBe(0);
  expect(report.intervals.rows[0].shippedPerHour).toBeNull();
  expect(report.intervals.rows[0].cycleMeanMin).toBeNull();
});

test('10. defect #12: summarizeRunKpis honours horizonTick for all totals, belt peak, ports, alerts, and integer tick buckets', () => {
  const { sec, ev } = mkEventFactory();
  const events: RawCoordinatorEvent[] = [
    ev(10, 'unit_context_bound', { unit_context: { order_id: 'O1', port_id: 'OUT_1' } }),
    ev(10, 'order_arrived', { order_id: 'O1' }),
    ev(50, 'belt:admitted', { belt_event: { job_id: 'B1', kind: 'admitted', pose: null, planned_end_tick: null } }),
    ev(100, 'shipped', { order_id: 'O1', delta: { unit_ids: ['u1', 'u2'] } }),
    // Post-horizon events (past 300s): must not leak into summarizeRunKpis(state, 300s).
    {
      ...ev(300, 'order_arrived', { order_id: 'O_EPS' }),
      tick: sec(300) + 500, // 0.0005 s past horizon: old +RES tolerance leaked this!
    },
    ev(400, 'unit_context_bound', { unit_context: { order_id: 'O2', port_id: 'OUT_1' } }),
    ev(400, 'order_arrived', { order_id: 'O2' }),
    ev(410, 'belt:admitted', { belt_event: { job_id: 'B2', kind: 'admitted', pose: null, planned_end_tick: null } }),
    ev(420, 'belt:admitted', { belt_event: { job_id: 'B3', kind: 'admitted', pose: null, planned_end_tick: null } }),
    ev(450, 'shipped', { order_id: 'O2', delta: { unit_ids: ['u3', 'u4', 'u5'] } }),
    ev(500, 'picked', {
      order_id: 'O2',
      delta: { after: [{ container: { owner_id: 'v3:slot:S1' }, units: [] }] },
    }),
    ev(510, 'receipt_arrived', { order_id: 'R1' }),
    ev(520, 'whole_arrived', { order_id: 'W1' }),
  ];
  const cp = { tick: 0, workers: [{ actor_id: 'P01', node: 'n1' }], carts: [] };
  const fullState = reduceEvents('defect-12', cp, events);
  const slicedSummary = summarizeRunKpis(fullState, sec(300), { bucketSec: 300 });
  const direct = computeRunKpis({ run_id: 'defect-12', horizon_tick: sec(900), events, checkpoint: cp }, {
    upToTick: sec(300),
    bucketSec: 300,
  });

  expect(slicedSummary.orders).toEqual(direct.orders);
  expect(slicedSummary.orders.arrived).toBe(1);
  expect(slicedSummary.orders.shipped).toBe(1);
  expect(slicedSummary.orders.completedUnits).toBe(2);
  expect(slicedSummary.belt.peakAdmittedCarriers).toBe(1);
  expect(slicedSummary.ports[0].completedJobs).toBe(1);
  expect(slicedSummary.ports[0].completedUnits).toBe(2);
  expect(slicedSummary.intervals.rows[0].arrived).toBe(1);
  expect(slicedSummary.alerts.groups.find((g) => g.group === 'slot')!.checks[0].evaluable).toBe(false);
  expect(
    slicedSummary.alerts.groups.find((g) => g.group === 'gate')!.checks.find((c) => c.key === 'receipt_gate')!
      .evaluable,
  ).toBe(false);
  expect(
    slicedSummary.alerts.groups.find((g) => g.group === 'gate')!.checks.find((c) => c.key === 'whole_gate')!.evaluable,
  ).toBe(false);
});

test('11. defects #4 and #9: kpi page shows visible reasons for dashes and never shows 0 or green for unevaluable alerts', async ({
  page,
}) => {
  const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
  const emptyRunId = 'empty-no-status';
  await routeApiDefaults(page);
  await page.route(`**/api/v3/coordinator-runs/${emptyRunId}**`, (route) => {
    const rest = new URL(route.request().url()).pathname.split(emptyRunId)[1];
    if (rest === '/manifest') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          transport: { event_chunks: [{ sha256: 'c0' }], snapshot_chunks: [{ tick: 0 }] },
        }),
      });
    }
    if (rest === '/checkpoint') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ checkpoint: { tick: 0, workers: [], carts: [] } }),
      });
    }
    if (rest === '/files/c0') {
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    }
    return route.fulfill({ status: 500, body: '{}' });
  });

  await page.goto(`${baseURL}/kpi-v3.html?run=${emptyRunId}`);
  await expect(page.locator('#kpi-result')).toBeVisible();
  await expect(page.locator('#kpi-val-alerts')).toHaveText('—');
  await expect(page.locator('#kpi-sub-alerts')).toContainText('нет ответа status');
  await expect(page.locator('#kpi-alerts-badge')).toHaveAttribute('data-kind', 'unavailable');
  await expect(page.locator('#kpi-alerts-badge')).not.toContainText('Превышений');
  for (const grp of ['constraint', 'gate', 'backlog', 'slot']) {
    const head = page.locator(`[data-alert-group="${grp}"] .kpi-alert-group-head .kpi-muted`);
    await expect(head).toContainText('—');
    await expect(head).not.toContainText('0 эпизодов');
  }

  // Case 2 (#9): status loaded with port open_ticks=0 (unit_parcel) AND separate mismatched status.metrics for roles.
  const openZeroId = 'port-open-zero';
  await page.route(`**/api/v3/coordinator-runs/${openZeroId}**`, (route) => {
    const rest = new URL(route.request().url()).pathname.split(openZeroId)[1];
    if (rest === '/manifest') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          transport: { event_chunks: [{ sha256: 'c0' }], snapshot_chunks: [{ tick: 0 }] },
        }),
      });
    }
    if (rest === '/checkpoint') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'n1' }], carts: [] } }),
      });
    }
    if (rest === '/files/c0') {
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    }
    if (rest === '') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          observation_end_tick: 60_000_000,
          constraint_violations: [],
          metrics: {
            at_horizon: {
              tick: 60_000_000,
              ports: [
                {
                  port_id: 'OUT_CLOSED',
                  work_kind: 'unit_parcel',
                  cargo_class: 'parcel',
                  open_ticks: 0,
                  service_ticks: 0,
                  reservation_ticks: 0,
                  service_fraction: null,
                  reservation_fraction: null,
                  completed_jobs: 0,
                  completed_units: 0,
                },
              ],
            },
          },
        }),
      });
    }
    return route.fulfill({ status: 404, body: '{}' });
  });

  await page.goto(`${baseURL}/kpi-v3.html?run=${openZeroId}`);
  await expect(page.locator('#kpi-ports tr[data-port="OUT_CLOSED"]')).toBeVisible();
  const portRow = page.locator('#kpi-ports tr[data-port="OUT_CLOSED"]');
  await expect(portRow.locator('td').nth(1)).toContainText('open_ticks = 0');
  await expect(portRow.locator('td').nth(2)).toContainText('open_ticks = 0');
  await expect(portRow.locator('td').nth(2)).not.toContainText('whole-HU');

  // Case 3 (#9): status loaded without metrics.at_horizon -> roles cell must explain missing metrics, not denominator 0.
  const noMetricsId = 'status-no-metrics';
  await page.route(`**/api/v3/coordinator-runs/${noMetricsId}**`, (route) => {
    const rest = new URL(route.request().url()).pathname.split(noMetricsId)[1];
    if (rest === '/manifest') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          transport: { event_chunks: [{ sha256: 'c0' }], snapshot_chunks: [{ tick: 0 }] },
        }),
      });
    }
    if (rest === '/checkpoint') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ checkpoint: { tick: 0, workers: [{ actor_id: 'P01', node: 'n1' }], carts: [] } }),
      });
    }
    if (rest === '/files/c0') {
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    }
    if (rest === '') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ observation_end_tick: 60_000_000, constraint_violations: [] }),
      });
    }
    return route.fulfill({ status: 404, body: '{}' });
  });
  await page.goto(`${baseURL}/kpi-v3.html?run=${noMetricsId}`);
  const pickerRoleCell = page.locator('#kpi-roles tr[data-role="picker"] td').nth(3);
  await expect(pickerRoleCell).toContainText('status.metrics.at_horizon отсутствует');
  await expect(pickerRoleCell).not.toContainText('Знаменатель равен 0');
});

test('12. defect #11: invalid threshold inputs show inline warning and sync back on change/blur', async ({ page }) => {
  const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
  await routeApiDefaults(page);
  await page.goto(`${baseURL}/kpi-v3.html`);

  await page.locator('#th-backlog').fill('0');
  await expect(page.locator('#th-backlog')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-default-tag="maxBacklog"]')).toContainText('некорректно');
  await page.locator('#th-backlog').blur();
  await expect(page.locator('#th-backlog')).toHaveValue(String(DEFAULT_THRESHOLDS.maxBacklog));

  await page.locator('#th-backlog').fill('2.9');
  await page.locator('#th-backlog').blur();
  await expect(page.locator('#th-backlog')).toHaveValue('2');

  await page.locator('#th-rate').fill('0');
  await expect(page.locator('#th-rate')).toHaveAttribute('aria-invalid', 'true');
  await page.locator('#th-rate').blur();
  await expect(page.locator('#th-rate')).toHaveValue('');
});

test('13. defect #13: kpi page validates run id before fetching and fetches status only once', async ({ page }) => {
  const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
  const requestedPaths: string[] = [];
  await routeApiDefaults(page);
  await page.route('**/api/v3/coordinator-runs/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    requestedPaths.push(pathname);
    const rest = pathname.replace(/^\/api\/v3\/coordinator-runs\/[^/]+/, '');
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
    return p
      ? route.fulfill({ contentType: 'application/json', body: readFileSync(new URL('api/' + p, dir)) })
      : route.fulfill({ status: 404, body: '{}' });
  });

  // Invalid run id via URL param must not trigger any API fetch.
  await page.goto(`${baseURL}/kpi-v3.html?run=../other`);
  await expect(page.locator('#kpi-status')).toHaveAttribute('data-kind', 'error');
  await expect(page.locator('#kpi-status')).toContainText('ID прогона');
  expect(requestedPaths).toEqual([]);

  // Valid run id must fetch /api/v3/coordinator-runs/<id> exactly once.
  await page.goto(`${baseURL}/kpi-v3.html?run=${kpis.run_id}`);
  await expect(page.locator('#kpi-result')).toBeVisible();
  const statusFetches = requestedPaths.filter((p) => p === `/api/v3/coordinator-runs/${kpis.run_id}`);
  expect(statusFetches).toHaveLength(1);
});
