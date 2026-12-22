import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  buildAdvisoryExportPayload,
  canConfirmEvaluation,
  confirmDisabledReason,
  createDecisionEntry,
  DECISION_EXPORT_SCHEMA,
  DECISION_STORAGE_KEY,
  evaluationNullReason,
  formatRawTicks,
  formatSecondsFromTicks,
  loadOfferPlan,
  type OfferPlanDecision,
  type OfferPlanResult,
} from '../src/adaptive-v3/advisory/advisoryOffer';
import { routeApiDefaults } from './api-defaults';

const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');

const noopDir = new URL('./fixtures/offer-plan/evaluated-noop/', import.meta.url);
const infeasibleDir = new URL('./fixtures/offer-plan/infeasible-occupied/', import.meta.url);

const noopResult = JSON.parse(readFileSync(new URL('api/result.json', noopDir), 'utf8')) as OfferPlanResult;
const infeasibleResult = JSON.parse(
  readFileSync(new URL('api/result.json', infeasibleDir), 'utf8'),
) as OfferPlanResult;

function fixtureFetcher(dir: URL) {
  return async (url: string): Promise<Response> => {
    const rest = url.replace(/^\/api\/v3\/offer-plans\/[^/?]+/, '');
    const rel =
      rest === '/result'
        ? 'api/result.json'
        : rest.startsWith('/files/')
          ? `api/files/${rest.slice(7)}.json`
          : '';
    const fileUrl = rel ? new URL(rel, dir) : null;
    if (fileUrl && existsSync(fileUrl)) {
      return new Response(readFileSync(fileUrl), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };
}

async function routeOfferPlanFixture(page: Page, planningId: string, dir: URL): Promise<void> {
  await page.route(`**/api/v3/offer-plans/${planningId}/**`, (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const rest = pathname.replace(new RegExp(`^/api/v3/offer-plans/${planningId}`), '');
    const rel =
      rest === '/result'
        ? 'api/result.json'
        : rest.startsWith('/files/')
          ? `api/files/${rest.slice(7)}.json`
          : '';
    const fileUrl = rel ? new URL(rel, dir) : null;
    if (fileUrl && existsSync(fileUrl)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: readFileSync(fileUrl),
      });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * HAND-BUILT TEST MOCK ONLY (never stored under tests/fixtures/ or public/).
 * Why this is a test mock: in backend/app/v3/outbound_placement_cost.py, a single original HU
 * funds at most one customer cycle (len(rows) <= 1). Because the `home -> source` leg cancels
 * between baseline and relocation, and shortest-path loaded travel obeys the triangle inequality
 * d(source, buffer) <= d(source, target) + d(target, buffer) with take_ticks, place_ticks > 0,
 * every real single-HU candidate on the pinned V3 graph has net_saving_ticks < 0 (no-op).
 * This mock exercises the UI's `status: "planned"` branch with valid SHA-256 linkage.
 */
function buildPlannedTestMock(): { result: OfferPlanResult; decisionBytes: Buffer } {
  const candidate = {
    hu_id: 'v3:HU:initial:DEMO_113:01',
    from_slot_id: 'v3:slot:STANDARD_W:004:L1:B1',
    to_slot_id: 'v3:slot:FLEX_W:003:L1:B1',
    actor: {
      actor_id: 'S01',
      home_node_id: 'v3:service:OUT_S_EXPRESS',
      speed_m_s: [1, 1] as [number, number],
      max_gross_kg: [10, 1] as [number, number],
    },
    take_ticks: 1_000_000,
    place_ticks: 1_000_000,
    customer: {
      offer_id: 'v3:offer-projection:job:' + '1'.repeat(64),
      port_id: 'OUT_S_EXPRESS',
      buffer_choice: '{"place_id":"v3:buffer:OUT_S_EXPRESS:08","port_id":"OUT_S_EXPRESS"}',
      pickup_ticks: 1_000_000,
      place_ticks: 1_000_000,
      service_ticks: 30_000_000,
    },
  };
  const decision: OfferPlanDecision = {
    schema_version: 'qoima-forecast-placement-decision-0.1.0',
    scope: 'forecast_one_candidate_test_mock',
    selection_policy: 'one_candidate_full_uncontended_paid_cost_noop_on_tie_v1',
    forecast_id: 'a'.repeat(64),
    projection_id: 'b'.repeat(64),
    stock_input_hash: 'c'.repeat(64),
    stock_inputs: { source_stock_hash: 'd'.repeat(64) },
    choices: {
      policy_id: 'test-mock-planned',
      candidates: [candidate],
      permitted_actor_ids: ['S01'],
      route_policy: 'c09-manual-small-standard-source-mode-projection-v1',
    },
    evaluations: [
      {
        candidate,
        hu: {
          hu_id: candidate.hu_id,
          sku_id: 'DEMO_113',
          archetype_id: 'STANDARD_CARTON',
          quantity_units: 12,
          gross_mass_kg: [16, 5],
          initial_owner_id: candidate.from_slot_id,
          lot_id: 'LOT-MOCK-01',
        },
        affected_offer: {
          job_id: candidate.customer.offer_id,
          sku_id: 'DEMO_113',
          port_id: 'OUT_S_EXPRESS',
          arrival_tick: 60_000_000,
          quantity_units: 12,
        },
        status: 'evaluated',
        reasons: ['NET_COST_IMPROVEMENT'],
        cost: {
          relocation: [
            { kind: 'relocation_approach', seconds: [10, 1], ticks: 10_000_000, route: { node_ids: ['n1', 'n2'], length_m: [10, 1] } },
            { kind: 'relocation_take', seconds: [1, 1], ticks: 1_000_000, route: null },
            { kind: 'relocation_carry', seconds: [12, 1], ticks: 12_000_000, route: { node_ids: ['n2', 'n3'], length_m: [12, 1] } },
            { kind: 'relocation_place', seconds: [1, 1], ticks: 1_000_000, route: null },
            { kind: 'relocation_return', seconds: [6, 1], ticks: 6_000_000, route: { node_ids: ['n3', 'n1'], length_m: [6, 1] } },
          ],
          baseline: [
            { kind: 'whole_approach', seconds: [45, 1], ticks: 45_000_000, route: { node_ids: ['n1', 'n2'], length_m: [45, 1] } },
          ],
          adapted: [
            { kind: 'whole_approach', seconds: [10, 1], ticks: 10_000_000, route: { node_ids: ['n1', 'n3'], length_m: [10, 1] } },
          ],
          baseline_ticks: 180_000_000,
          adapted_ticks: 120_000_000,
          gross_saving_ticks: 60_000_000,
          relocation_ticks: 30_000_000,
          net_saving_ticks: 30_000_000,
        },
      },
    ],
    selected: candidate,
    no_op: false,
    selection_reason: 'NET_COST_IMPROVEMENT',
    operational_admission: false,
    actual_test_stream: false,
    full_n1_acceptance: false,
  };
  const decisionBytes = Buffer.from(JSON.stringify(decision), 'utf8');
  const planId = sha256Hex(decisionBytes);
  const planningId = '1'.repeat(64);
  const result: OfferPlanResult = {
    domain: 'qoima-v3-offer-planning-api-1',
    planning_id: planningId,
    request_id: '2'.repeat(64),
    status: 'planned',
    plan_id: planId,
    semantic_bundle_id: '3'.repeat(64),
    manifest_sha256: '4'.repeat(64),
    selection_reason: 'NET_COST_IMPROVEMENT',
    unallocated_offers: 0,
    engine_calls: 0,
    operational_admission: false,
    actual_test_stream: false,
    full_n1_acceptance: false,
    files: [{ path: 'decision.json', bytes: decisionBytes.byteLength, sha256: planId }],
  };
  return { result, decisionBytes };
}

function buildNoCandidateTestMock(): { result: OfferPlanResult; decisionBytes: Buffer } {
  const decision: OfferPlanDecision = {
    schema_version: 'qoima-forecast-placement-decision-0.1.0',
    forecast_id: 'e'.repeat(64),
    projection_id: 'f'.repeat(64),
    stock_input_hash: '0'.repeat(64),
    choices: {
      policy_id: 'test-mock-no-candidate',
      candidates: [],
      permitted_actor_ids: ['S01'],
      route_policy: 'c09-manual-small-standard-source-mode-projection-v1',
    },
    evaluations: [],
    selected: null,
    no_op: true,
    selection_reason: 'NO_CANDIDATE',
    operational_admission: false,
    actual_test_stream: false,
    full_n1_acceptance: false,
  };
  const decisionBytes = Buffer.from(JSON.stringify(decision), 'utf8');
  const planId = sha256Hex(decisionBytes);
  const result: OfferPlanResult = {
    domain: 'qoima-v3-offer-planning-api-1',
    planning_id: '5'.repeat(64),
    request_id: '6'.repeat(64),
    status: 'no-op',
    plan_id: planId,
    semantic_bundle_id: '7'.repeat(64),
    manifest_sha256: '8'.repeat(64),
    selection_reason: 'NO_CANDIDATE',
    unallocated_offers: 0,
    engine_calls: 0,
    operational_admission: false,
    actual_test_stream: false,
    full_n1_acceptance: false,
    files: [{ path: 'decision.json', bytes: decisionBytes.byteLength, sha256: planId }],
  };
  return { result, decisionBytes };
}

test('1. unit: parses real evaluated-noop and infeasible-occupied fixtures with sha256 verification', async () => {
  const noop = await loadOfferPlan(noopResult.planning_id, fixtureFetcher(noopDir));
  expect(noop.sha256Verified).toBe(true);
  expect(noop.result.status).toBe('no-op');
  expect(noop.result.selection_reason).toBe('NET_COST_NOT_BETTER');
  expect(noop.result.unallocated_offers).toBe(3);
  expect(noop.result.engine_calls).toBe(0);
  expect(noop.result.operational_admission).toBe(false);
  expect(noop.decision.no_op).toBe(true);
  expect(noop.decision.selected).toBeNull();
  expect(noop.decision.evaluations).toHaveLength(1);

  const noopEval = noop.decision.evaluations[0];
  expect(noopEval.status).toBe('evaluated');
  expect(noopEval.reasons).toEqual(['NET_COST_NOT_BETTER']);
  expect(noopEval.cost).not.toBeNull();
  expect(noopEval.cost!.gross_saving_ticks).toBe(140_799_998);
  expect(noopEval.cost!.relocation_ticks).toBe(196_160_001);
  expect(noopEval.cost!.net_saving_ticks).toBe(-55_360_003);
  expect(formatRawTicks(noopEval.cost!.net_saving_ticks)).toBe('-55360003');
  expect(formatSecondsFromTicks(noopEval.cost!.net_saving_ticks, { signed: true })).toBe('−55,360 с');
  expect(canConfirmEvaluation(noop, noopEval)).toBe(false);
  expect(confirmDisabledReason(noop, noopEval)).toBe('Система не рекомендует перенос: перенос займёт больше времени, чем сэкономит (NET_COST_NOT_BETTER)');
  expect(() => createDecisionEntry(noop, 0, 'confirmed', 'should fail')).toThrow(
    'CONFIRM_NOT_ALLOWED_NOT_SELECTED',
  );
  expect(createDecisionEntry(noop, 0, 'rejected', 'ok').action).toBe('rejected');

  const inf = await loadOfferPlan(infeasibleResult.planning_id, fixtureFetcher(infeasibleDir));
  expect(inf.sha256Verified).toBe(true);
  expect(inf.result.status).toBe('infeasible');
  expect(inf.result.selection_reason).toBe('TARGET_OCCUPIED');
  expect(inf.result.unallocated_offers).toBe(3);
  expect(inf.decision.evaluations).toHaveLength(1);
  const infEval = inf.decision.evaluations[0];
  expect(infEval.status).toBe('infeasible');
  expect(infEval.reasons).toEqual(['TARGET_OCCUPIED']);
  expect(infEval.cost).toBeNull();
  expect(evaluationNullReason(infEval)).toBe('ячейка назначения занята (TARGET_OCCUPIED)');
  expect(formatSecondsFromTicks(infEval.cost)).toBe('—');
  expect(canConfirmEvaluation(inf, infEval)).toBe(false);
  expect(confirmDisabledReason(inf, infEval)).toContain('TARGET_OCCUPIED');
  expect(() => createDecisionEntry(inf, 0, 'confirmed', 'should fail')).toThrow(
    'CONFIRM_NOT_ALLOWED_FOR_STATUS',
  );

  // Selected candidate in planned mock is confirmable; a non-selected evaluated candidate in a planned plan is not.
  const plannedMock = buildPlannedTestMock();
  const planned = await loadOfferPlan(plannedMock.result.planning_id, async (url) => {
    if (url.endsWith('/result')) {
      return new Response(JSON.stringify(plannedMock.result), { status: 200 });
    }
    return new Response(new Uint8Array(plannedMock.decisionBytes), { status: 200 });
  });
  expect(canConfirmEvaluation(planned, planned.decision.evaluations[0])).toBe(true);
  expect(confirmDisabledReason(planned, planned.decision.evaluations[0])).toBeNull();
  expect(createDecisionEntry(planned, 0, 'confirmed', 'ok').action).toBe('confirmed');

  const otherEval = {
    ...planned.decision.evaluations[0],
    candidate: { ...planned.decision.evaluations[0].candidate, to_slot_id: 'v3:slot:FLEX_W:009:L1:B1' },
  };
  const plannedWithRunnerUp = {
    ...planned,
    decision: { ...planned.decision, evaluations: [planned.decision.evaluations[0], otherEval] },
  };
  expect(canConfirmEvaluation(plannedWithRunnerUp, otherEval)).toBe(false);
  expect(confirmDisabledReason(plannedWithRunnerUp, otherEval)).toContain('не выбран планом');
  expect(() => createDecisionEntry(plannedWithRunnerUp, 1, 'confirmed', 'should fail')).toThrow(
    'CONFIRM_NOT_ALLOWED_NOT_SELECTED',
  );
});

test('2. unit: NO_CANDIDATE, invalid ID (0 fetches), sha256 mismatch rejection, and JSON export envelope', async () => {
  // Invalid ID triggers 0 fetches
  let fetchCalls = 0;
  const countingFetcher = async () => {
    fetchCalls += 1;
    return new Response('{}', { status: 200 });
  };
  await expect(loadOfferPlan('../bad', countingFetcher)).rejects.toThrow('PLAN_ID_INVALID');
  await expect(loadOfferPlan('A'.repeat(64), countingFetcher)).rejects.toThrow('PLAN_ID_INVALID');
  await expect(loadOfferPlan('0'.repeat(63), countingFetcher)).rejects.toThrow('PLAN_ID_INVALID');
  expect(fetchCalls).toBe(0);

  // NO_CANDIDATE (evaluations: [])
  const noCand = buildNoCandidateTestMock();
  const loadedNoCand = await loadOfferPlan(noCand.result.planning_id, async (url) => {
    if (url.endsWith('/result')) {
      return new Response(JSON.stringify(noCand.result), { status: 200 });
    }
    return new Response(new Uint8Array(noCand.decisionBytes), { status: 200 });
  });
  expect(loadedNoCand.decision.evaluations).toEqual([]);
  expect(loadedNoCand.result.selection_reason).toBe('NO_CANDIDATE');

  // Tampered decision.json bytes (same length, different sha256) must be rejected
  const tampered = Buffer.from(noCand.decisionBytes);
  const idx = tampered.indexOf(Buffer.from('NO_CANDIDATE'));
  tampered[idx] = 'X'.charCodeAt(0);
  await expect(
    loadOfferPlan(noCand.result.planning_id, async (url) => {
      if (url.endsWith('/result')) {
        return new Response(JSON.stringify(noCand.result), { status: 200 });
      }
      return new Response(new Uint8Array(tampered), { status: 200 });
    }),
  ).rejects.toThrow('PLAN_DECISION_SHA256_MISMATCH');

  // Export envelope includes required advisory flags and hashes
  const noop = await loadOfferPlan(noopResult.planning_id, fixtureFetcher(noopDir));
  const entry = createDecisionEntry(noop, 0, 'rejected', 'чистый эффект отрицательный');
  const exported = buildAdvisoryExportPayload(noop, [entry]);
  expect(exported.schema_version).toBe(DECISION_EXPORT_SCHEMA);
  expect(exported.mode).toBe('advisory');
  expect(exported.local_only).toBe(true);
  expect(exported.commands_sent).toBe(false);
  expect(exported.plan?.planning_id).toBe(noopResult.planning_id);
  expect(exported.plan?.plan_id).toBe(noopResult.plan_id);
  expect(exported.plan?.semantic_bundle_id).toBe(noopResult.semantic_bundle_id);
  expect(exported.plan?.manifest_sha256).toBe(noopResult.manifest_sha256);
  expect(exported.decisions).toHaveLength(1);
  expect(exported.decisions[0].commands_sent).toBe(false);
  expect(exported.decisions[0].local_only).toBe(true);
});

test('3. browser e2e: offline boot, persistent banner, badge, and invalid ?plan=../bad issues 0 fetches', async ({
  page,
}) => {
  const errors: string[] = [];
  const apiRequests: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/') && !(req.method() === 'GET' && url.pathname === '/api/v3/auth/me')) {
      apiRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await routeApiDefaults(page);
  await page.goto(`${baseURL}/advisory-v3.html?plan=../bad`, { waitUntil: 'load' });
  await expect(page.locator('#adv-banner')).toBeVisible();
  await expect(page.locator('#adv-banner')).toContainText(
    'Режим: рекомендации — команды на склад не отправляются',
  );
  await expect(page.locator('#adv-status')).toHaveAttribute('data-kind', 'error');
  await expect(page.locator('#adv-status')).toContainText('64 строчных hex');
  expect(apiRequests).toEqual([]);
  expect(errors).toEqual([]);

  const badge = page.locator('[data-qoima-source]');
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveAttribute('data-qoima-source', 'run');
});

test('4. browser e2e: real evaluated-noop and infeasible-occupied fixtures render backend numbers, — + reasons, and disable Confirm on non-selected / infeasible', async ({
  page,
}) => {
  const mutatingRequests: string[] = [];
  page.on('request', (req) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method())) {
      mutatingRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await routeApiDefaults(page);
  await routeOfferPlanFixture(page, noopResult.planning_id, noopDir);
  await routeOfferPlanFixture(page, infeasibleResult.planning_id, infeasibleDir);

  // Case A: real evaluated-noop
  await page.goto(`${baseURL}/advisory-v3.html?plan=${noopResult.planning_id}`);
  await expect(page.locator('#adv-result')).toBeVisible();
  await expect(page.locator('#adv-val-status')).toHaveText('no-op');
  await expect(page.locator('#adv-val-reason')).toHaveText('NET_COST_NOT_BETTER');
  await expect(page.locator('#adv-val-unallocated')).toHaveText('3');
  await expect(page.locator('.adv-eval')).toHaveCount(1);
  await expect(page.locator('[data-ticks="-55360003"]')).toBeVisible();
  await expect(page.locator('[data-ticks="196160001"]')).toBeVisible();
  await expect(page.locator('[data-ticks="140799998"]')).toBeVisible();
  await expect(page.locator('#adv-hashes')).toContainText(noopResult.planning_id);
  await expect(page.locator('#adv-hashes')).toContainText(noopResult.plan_id);
  await expect(page.locator('#adv-hashes')).toContainText(noopResult.semantic_bundle_id);
  await expect(page.locator('#adv-hashes')).toContainText(noopResult.manifest_sha256);
  const noopCard = page.locator('.adv-eval').first();
  await expect(noopCard.locator('button[data-action="confirmed"]')).toBeDisabled();
  await expect(noopCard.locator('button[data-action="rejected"]')).toBeEnabled();
  await expect(noopCard.locator('[data-confirm-disabled-reason]')).toContainText(
    'Система не рекомендует перенос: перенос займёт больше времени, чем сэкономит (NET_COST_NOT_BETTER)',
  );

  // Case B: real infeasible-occupied -> cost cells show "—" + TARGET_OCCUPIED, Confirm disabled
  await page.goto(`${baseURL}/advisory-v3.html?plan=${infeasibleResult.planning_id}`);
  await expect(page.locator('#adv-val-status')).toHaveText('infeasible');
  await expect(page.locator('#adv-val-reason')).toHaveText('TARGET_OCCUPIED');
  const card = page.locator('.adv-eval').first();
  await expect(card).toHaveAttribute('data-eval-status', 'infeasible');
  await expect(card.locator('[data-backend-reason="TARGET_OCCUPIED"]')).toBeVisible();
  await expect(card.locator('tbody')).toContainText('—');
  await expect(card.locator('tbody')).toContainText('TARGET_OCCUPIED');
  await expect(card.locator('button[data-action="confirmed"]')).toBeDisabled();
  await expect(card.locator('button[data-action="rejected"]')).toBeEnabled();
  await expect(card.locator('[data-confirm-disabled-reason]')).toContainText('TARGET_OCCUPIED');

  expect(mutatingRequests).toEqual([]);
});

test('5. browser e2e: mocked planned flow — Confirm/Reject persist across reload, JSON export has hashes & commands_sent:false, ZERO mutating or action requests', async ({
  page,
}) => {
  const mock = buildPlannedTestMock();
  const allMutating: string[] = [];
  let postLoadRequests: string[] = [];
  let recordingActions = false;

  page.on('request', (req) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method())) {
      allMutating.push(`${req.method()} ${req.url()}`);
    }
    if (recordingActions && !req.url().startsWith('blob:')) {
      postLoadRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await routeApiDefaults(page);
  await page.route(`**/api/v3/offer-plans/${mock.result.planning_id}/**`, (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/result')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mock.result),
      });
    }
    if (pathname.endsWith(`/files/${mock.result.plan_id}`)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: mock.decisionBytes,
      });
    }
    return route.fulfill({ status: 404, body: '{}' });
  });

  await page.goto(`${baseURL}/advisory-v3.html?plan=${mock.result.planning_id}`);
  await expect(page.locator('#adv-result')).toBeVisible();
  await expect(page.locator('#adv-val-status')).toHaveText('planned');
  await expect(page.locator('#adv-val-reason')).toHaveText('NET_COST_IMPROVEMENT');
  await expect(page.locator('[data-ticks="30000000"]').first()).toBeVisible();
  await expect(page.locator('button[data-action="confirmed"][data-index="0"]')).toBeEnabled();
  await expect(page.locator('button[data-action="rejected"][data-index="0"]')).toBeEnabled();

  // Start strict zero-network-request window for Confirm, Reject, Export
  recordingActions = true;
  postLoadRequests = [];

  await page.locator('[data-reason-for="0"]').fill('Согласовано сменой A');
  await page.locator('button[data-action="confirmed"][data-index="0"]').click();
  await expect(page.locator('[data-local-decision="confirmed"]')).toContainText('Согласовано сменой A');

  await page.locator('[data-reason-for="0"]').fill('Отложено до приёмки');
  await page.locator('button[data-action="rejected"][data-index="0"]').click();
  await expect(page.locator('[data-local-decision="rejected"]')).toContainText('Отложено до приёмки');
  await expect(page.locator('#adv-log-body tr')).toHaveCount(2);

  // Export JSON download and verify payload
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#adv-export-json').click(),
  ]);
  const downloadPath = await download.path();
  expect(downloadPath).toBeTruthy();
  const exported = JSON.parse(readFileSync(downloadPath!, 'utf8')) as ReturnType<
    typeof buildAdvisoryExportPayload
  >;
  expect(exported.schema_version).toBe(DECISION_EXPORT_SCHEMA);
  expect(exported.mode).toBe('advisory');
  expect(exported.local_only).toBe(true);
  expect(exported.commands_sent).toBe(false);
  expect(exported.plan?.planning_id).toBe(mock.result.planning_id);
  expect(exported.plan?.plan_id).toBe(mock.result.plan_id);
  expect(exported.plan?.semantic_bundle_id).toBe(mock.result.semantic_bundle_id);
  expect(exported.plan?.manifest_sha256).toBe(mock.result.manifest_sha256);
  expect(exported.decisions).toHaveLength(2);
  expect(exported.decisions[0].action).toBe('confirmed');
  expect(exported.decisions[0].reason).toBe('Согласовано сменой A');
  expect(exported.decisions[1].action).toBe('rejected');
  expect(exported.decisions[1].reason).toBe('Отложено до приёмки');

  // Confirm, Reject, and Export MUST issue zero HTTP requests
  expect(postLoadRequests).toEqual([]);
  recordingActions = false;

  // Verify localStorage persistence across reload
  const storedRaw = await page.evaluate((k) => localStorage.getItem(k), DECISION_STORAGE_KEY);
  expect(storedRaw).toBeTruthy();
  await page.reload({ waitUntil: 'load' });
  await expect(page.locator('#adv-result')).toBeVisible();
  await expect(page.locator('[data-local-decision="rejected"]')).toContainText('Отложено до приёмки');
  await expect(page.locator('#adv-log-body tr')).toHaveCount(2);

  // Zero mutating HTTP requests across the entire session (including reload)
  expect(allMutating).toEqual([]);
});

test('6. layout at 1440x900: no horizontal overflow in default font AND forced wide Verdana + letter-spacing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await routeApiDefaults(page);
  await routeOfferPlanFixture(page, noopResult.planning_id, noopDir);

  await page.goto(`${baseURL}/advisory-v3.html?plan=${noopResult.planning_id}`, { waitUntil: 'load' });
  await expect(page.locator('#adv-result')).toBeVisible();

  const checkOverflow = () =>
    page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      badgeRight: document.getElementById('qs-source')?.getBoundingClientRect().right ?? 0,
      bannerRight: document.getElementById('adv-banner')?.getBoundingClientRect().right ?? 0,
    }));

  const normal = await checkOverflow();
  expect(normal.scrollWidth).toBeLessThanOrEqual(1440);
  expect(normal.scrollWidth).toBeLessThanOrEqual(normal.innerWidth);
  expect(normal.badgeRight).toBeLessThanOrEqual(1440);
  expect(normal.bannerRight).toBeLessThanOrEqual(1440);

  // Sidebar label renders inline on a single line (no block break on <code>)
  const labelBox = await page.evaluate(() => {
    const span = document.querySelector('#adv-form label span');
    const code = span?.querySelector('code');
    if (!span || !code) return null;
    const sr = span.getBoundingClientRect();
    const cr = code.getBoundingClientRect();
    return { spanHeight: sr.height, topDiff: Math.abs(cr.top - sr.top) };
  });
  expect(labelBox).not.toBeNull();
  expect(labelBox!.spanHeight).toBeLessThan(28);
  expect(labelBox!.topDiff).toBeLessThan(8);

  // Force wider Linux-CI-like metrics
  await page.addStyleTag({
    content: '* { font-family: Verdana !important; letter-spacing: .5px !important; }',
  });
  const wide = await checkOverflow();
  expect(wide.scrollWidth).toBeLessThanOrEqual(1440);
  expect(wide.scrollWidth).toBeLessThanOrEqual(wide.innerWidth);
  expect(wide.badgeRight).toBeLessThanOrEqual(1440);
  expect(wide.bannerRight).toBeLessThanOrEqual(1440);
});

test('7. shared nav: active tab bounding box is fully inside .qs-tabs on advisory-v3.html and kpi-v3.html at 1440x900 and 1366x768', async ({
  page,
}) => {
  await routeApiDefaults(page);
  await routeOfferPlanFixture(page, noopResult.planning_id, noopDir);

  const pagesToCheck = [
    `${baseURL}/advisory-v3.html?plan=${noopResult.planning_id}`,
    `${baseURL}/kpi-v3.html`,
  ];
  const viewports = [
    { width: 1440, height: 900 },
    { width: 1366, height: 768 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize(vp);
    for (const url of pagesToCheck) {
      await page.goto(url, { waitUntil: 'load' });
      if (url.includes('advisory-v3.html')) {
        await expect(page.locator('#adv-result')).toBeVisible();
      }
      await page.waitForFunction(() => {
        const nav = document.querySelector<HTMLElement>('.qs-tabs');
        const active = nav?.querySelector<HTMLElement>('a[aria-current="page"]');
        if (!nav || !active) return false;
        const nr = nav.getBoundingClientRect();
        const ar = active.getBoundingClientRect();
        return ar.width > 0 && ar.left >= nr.left - 0.5 && ar.right <= nr.right + 0.5;
      });
      const metrics = await page.evaluate(() => {
        const nav = document.querySelector<HTMLElement>('.qs-tabs')!;
        const active = nav.querySelector<HTMLElement>('a[aria-current="page"]')!;
        const nr = nav.getBoundingClientRect();
        const ar = active.getBoundingClientRect();
        return {
          navLeft: nr.left,
          navRight: nr.right,
          activeLeft: ar.left,
          activeRight: ar.right,
          activeWidth: ar.width,
          navScrollWidth: nav.scrollWidth,
          navClientWidth: nav.clientWidth,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
        };
      });
      expect(metrics.activeWidth, `${url} @ ${vp.width}x${vp.height}`).toBeGreaterThan(0);
      expect(metrics.activeLeft, `${url} @ ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(metrics.navLeft - 0.5);
      expect(metrics.activeRight, `${url} @ ${vp.width}x${vp.height}`).toBeLessThanOrEqual(metrics.navRight + 0.5);
      expect(metrics.scrollX, `${url} @ ${vp.width}x${vp.height}`).toBe(0);
      expect(metrics.scrollY, `${url} @ ${vp.width}x${vp.height}`).toBe(0);
    }
  }
});
