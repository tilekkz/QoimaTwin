/**
 * Pure client/model/storage helpers for the V3 Advisory Offer-Planning screen.
 * Strictly read-only toward the backend (GET /result and GET /files/{sha256} only);
 * operator confirmations/rejections live exclusively in localStorage and local JSON exports.
 */
import { TICKS_PER_S } from '../twin/coordinatorRun';
import { apiFetch } from '../auth/session';

export { TICKS_PER_S };

export const PLAN_ID_RE = /^[0-9a-f]{64}$/;
export const DECISION_STORAGE_KEY = 'qoima.v3.advisory.decisions.v1';
export const DECISION_EXPORT_SCHEMA = 'qoima.v3.advisory-log.v1';

export type RationalPair = [number, number];
export type OfferPlanStatus = 'planned' | 'no-op' | 'infeasible';
export type EvaluationStatus = 'evaluated' | 'infeasible' | 'not_evaluable';
export type AdvisoryDecisionAction = 'confirmed' | 'rejected';

export interface OfferPlanFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface OfferPlanResult {
  domain: string;
  planning_id: string;
  request_id: string;
  status: OfferPlanStatus;
  plan_id: string;
  semantic_bundle_id: string;
  manifest_sha256: string;
  selection_reason: string;
  unallocated_offers: number;
  engine_calls: 0;
  operational_admission: false;
  actual_test_stream: false;
  full_n1_acceptance: false;
  files: OfferPlanFileEntry[];
}

export interface PlacementActor {
  actor_id: string;
  home_node_id: string;
  speed_m_s: RationalPair;
  max_gross_kg: RationalPair;
}

export interface PlacementCustomer {
  offer_id: string;
  port_id: string;
  buffer_choice: string;
  pickup_ticks: number;
  place_ticks: number;
  service_ticks: number;
}

export interface PlacementCandidate {
  hu_id: string;
  from_slot_id: string;
  to_slot_id: string;
  actor: PlacementActor;
  take_ticks: number;
  place_ticks: number;
  customer: PlacementCustomer | null;
}

export interface PlacementRoute {
  mode?: string;
  node_ids: string[];
  length_m?: RationalPair;
  cost_m?: RationalPair;
}

export interface PlacementOperation {
  kind: string;
  seconds: RationalPair;
  ticks: number;
  route: PlacementRoute | null;
}

export interface PlacementCost {
  relocation: PlacementOperation[];
  baseline: PlacementOperation[];
  adapted: PlacementOperation[];
  relocation_ticks: number;
  baseline_ticks: number;
  adapted_ticks: number;
  gross_saving_ticks: number;
  net_saving_ticks: number;
}

export interface StockHU {
  hu_id: string;
  sku_id: string;
  archetype_id: string;
  quantity_units: number;
  gross_mass_kg: RationalPair;
  initial_owner_id: string | null;
  lot_id: string | null;
}

export interface AffectedOffer {
  job_id: string;
  sku_id: string;
  port_id: string;
  arrival_tick: number;
  quantity_units: number;
}

export interface PlacementEvaluation {
  candidate: PlacementCandidate;
  hu: StockHU | null;
  affected_offer: AffectedOffer | null;
  status: EvaluationStatus;
  reasons: string[];
  cost: PlacementCost | null;
}

export interface OfferPlanDecision {
  schema_version: string;
  scope?: string;
  selection_policy?: string;
  forecast_id: string;
  projection_id: string;
  stock_input_hash: string;
  stock_inputs?: {
    source_stock_hash?: string;
    [key: string]: unknown;
  };
  choices: {
    policy_id: string;
    candidates: PlacementCandidate[];
    permitted_actor_ids: string[];
    route_policy: string;
    [key: string]: unknown;
  };
  evaluations: PlacementEvaluation[];
  selected: PlacementCandidate | null;
  no_op: boolean;
  selection_reason: string;
  operational_admission: false;
  actual_test_stream: false;
  full_n1_acceptance: false;
}

export interface LoadedOfferPlan {
  result: OfferPlanResult;
  decision: OfferPlanDecision;
  decisionFile: OfferPlanFileEntry;
  sha256Verified: boolean;
  sourceStockHash: string | null;
}

export interface AdvisoryDecisionEntry {
  entry_id: string;
  recorded_at: string;
  action: AdvisoryDecisionAction;
  reason: string;
  planning_id: string;
  request_id: string;
  plan_id: string;
  semantic_bundle_id: string;
  manifest_sha256: string;
  plan_status: OfferPlanStatus;
  selection_reason: string;
  evaluation_index: number;
  evaluation_status: EvaluationStatus;
  evaluation_reasons: string[];
  hu_id: string;
  from_slot_id: string;
  to_slot_id: string;
  actor_id: string;
  offer_id: string | null;
  net_saving_ticks: number | null;
  relocation_ticks: number | null;
  mode: 'advisory';
  local_only: true;
  commands_sent: false;
}

export interface AdvisoryExportPlanMeta {
  planning_id: string;
  request_id: string;
  plan_id: string;
  semantic_bundle_id: string;
  manifest_sha256: string;
  status: OfferPlanStatus;
  selection_reason: string;
  unallocated_offers: number;
  engine_calls: 0;
  operational_admission: false;
  actual_test_stream: false;
  full_n1_acceptance: false;
  forecast_id: string;
  projection_id: string;
  stock_input_hash: string;
  source_stock_hash: string | null;
  sha256_verified: boolean;
  files: OfferPlanFileEntry[];
}

export interface AdvisoryExportPayload {
  schema_version: typeof DECISION_EXPORT_SCHEMA;
  exported_at: string;
  mode: 'advisory';
  local_only: true;
  commands_sent: false;
  plan: AdvisoryExportPlanMeta | null;
  decisions: AdvisoryDecisionEntry[];
}

export type Fetcher = (url: string) => Promise<Response>;

export function isValidPlanId(value: string): boolean {
  return PLAN_ID_RE.test(value);
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validateOfferPlanResult(raw: unknown, requestedPlanningId: string): OfferPlanResult {
  if (!isObject(raw)) throw Error('PLAN_RESULT_INVALID');
  const planningId = raw.planning_id;
  if (typeof planningId !== 'string' || !isValidPlanId(planningId) || planningId !== requestedPlanningId) {
    throw Error('PLAN_ID_MISMATCH');
  }
  const planId = raw.plan_id;
  const requestId = raw.request_id;
  const semanticId = raw.semantic_bundle_id;
  const manifestSha = raw.manifest_sha256;
  if (
    typeof planId !== 'string' ||
    !isValidPlanId(planId) ||
    typeof requestId !== 'string' ||
    !isValidPlanId(requestId) ||
    typeof semanticId !== 'string' ||
    !isValidPlanId(semanticId) ||
    typeof manifestSha !== 'string' ||
    !isValidPlanId(manifestSha)
  ) {
    throw Error('PLAN_HASH_INVALID');
  }
  const status = raw.status;
  if (status !== 'planned' && status !== 'no-op' && status !== 'infeasible') {
    throw Error('PLAN_STATUS_INVALID');
  }
  if (typeof raw.selection_reason !== 'string' || !raw.selection_reason) {
    throw Error('PLAN_RESULT_INVALID');
  }
  if (typeof raw.unallocated_offers !== 'number' || !Number.isInteger(raw.unallocated_offers) || raw.unallocated_offers < 0) {
    throw Error('PLAN_RESULT_INVALID');
  }
  if (
    raw.engine_calls !== 0 ||
    raw.operational_admission !== false ||
    raw.actual_test_stream !== false ||
    raw.full_n1_acceptance !== false
  ) {
    throw Error('PLAN_INVARIANT_MISMATCH');
  }
  if (!Array.isArray(raw.files)) {
    throw Error('PLAN_FILES_INVALID');
  }
  const files: OfferPlanFileEntry[] = raw.files.map((entry) => {
    if (
      !isObject(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' ||
      !isValidPlanId(entry.sha256)
    ) {
      throw Error('PLAN_FILES_INVALID');
    }
    return { path: entry.path, bytes: entry.bytes, sha256: entry.sha256 };
  });
  const decisionEntry = files.find((f) => f.path === 'decision.json');
  if (!decisionEntry || decisionEntry.sha256 !== planId) {
    throw Error('PLAN_DECISION_HASH_MISMATCH');
  }
  return {
    domain: typeof raw.domain === 'string' ? raw.domain : 'qoima-v3-offer-planning-api-1',
    planning_id: planningId,
    request_id: requestId,
    status,
    plan_id: planId,
    semantic_bundle_id: semanticId,
    manifest_sha256: manifestSha,
    selection_reason: raw.selection_reason,
    unallocated_offers: raw.unallocated_offers,
    engine_calls: 0,
    operational_admission: false,
    actual_test_stream: false,
    full_n1_acceptance: false,
    files,
  };
}

export function validateOfferPlanDecision(raw: unknown, result: OfferPlanResult): OfferPlanDecision {
  if (!isObject(raw)) throw Error('PLAN_DECISION_INVALID');
  if (!Array.isArray(raw.evaluations)) throw Error('PLAN_DECISION_INVALID');
  if (
    raw.operational_admission !== false ||
    raw.actual_test_stream !== false ||
    raw.full_n1_acceptance !== false
  ) {
    throw Error('PLAN_INVARIANT_MISMATCH');
  }
  if (raw.selection_reason !== result.selection_reason) {
    throw Error('PLAN_DECISION_LINKAGE_MISMATCH');
  }
  const expectedNoOp = result.status !== 'planned';
  if (raw.no_op !== expectedNoOp) {
    throw Error('PLAN_DECISION_LINKAGE_MISMATCH');
  }
  const hasSelected = raw.selected !== null && raw.selected !== undefined;
  if (hasSelected !== (result.status === 'planned')) {
    throw Error('PLAN_DECISION_LINKAGE_MISMATCH');
  }
  return raw as unknown as OfferPlanDecision;
}

/**
 * Loads a stored offer-planning result and its linked decision.json artifact.
 * Validates the 64-hex planning_id before issuing any network request and verifies
 * plan_id === files[decision.json].sha256 === sha256(decision bytes).
 */
export async function loadOfferPlan(
  planningId: string,
  fetcher: Fetcher = apiFetch,
  base = '/api/v3/offer-plans',
): Promise<LoadedOfferPlan> {
  if (!isValidPlanId(planningId)) {
    throw RangeError('PLAN_ID_INVALID');
  }
  const root = `${base}/${planningId}`;
  const resResult = await fetcher(`${root}/result`);
  if (!resResult.ok) {
    throw Error(`PLAN_HTTP_${resResult.status}:${root}/result`);
  }
  const resultJson: unknown = await resResult.json();
  const result = validateOfferPlanResult(resultJson, planningId);
  const decisionFile = result.files.find((f) => f.path === 'decision.json')!;

  const resDecision = await fetcher(`${root}/files/${decisionFile.sha256}`);
  if (!resDecision.ok) {
    throw Error(`PLAN_HTTP_${resDecision.status}:${root}/files/${decisionFile.sha256}`);
  }
  const rawBuffer = await resDecision.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  if (rawBytes.byteLength !== decisionFile.bytes) {
    throw Error('PLAN_DECISION_BYTES_MISMATCH');
  }
  const actualSha = await sha256HexBytes(rawBytes);
  if (actualSha !== null && actualSha !== result.plan_id) {
    throw Error('PLAN_DECISION_SHA256_MISMATCH');
  }

  let decisionJson: unknown;
  try {
    decisionJson = JSON.parse(new TextDecoder('utf-8').decode(rawBytes));
  } catch {
    throw Error('PLAN_DECISION_INVALID');
  }
  const decision = validateOfferPlanDecision(decisionJson, result);
  const sourceStockHash =
    typeof decision.stock_inputs?.source_stock_hash === 'string'
      ? decision.stock_inputs.source_stock_hash
      : null;

  return {
    result,
    decision,
    decisionFile,
    sha256Verified: actualSha !== null && actualSha === result.plan_id,
    sourceStockHash,
  };
}

export function candidatesMatch(a: PlacementCandidate, b: PlacementCandidate): boolean {
  return (
    a.hu_id === b.hu_id &&
    a.from_slot_id === b.from_slot_id &&
    a.to_slot_id === b.to_slot_id &&
    a.actor.actor_id === b.actor.actor_id &&
    a.take_ticks === b.take_ticks &&
    a.place_ticks === b.place_ticks &&
    (a.customer?.offer_id ?? null) === (b.customer?.offer_id ?? null)
  );
}

export function isSelectedEvaluation(loaded: LoadedOfferPlan, ev: PlacementEvaluation): boolean {
  const selected = loaded.decision.selected;
  return (
    loaded.result.status === 'planned' &&
    !loaded.decision.no_op &&
    selected !== null &&
    candidatesMatch(selected, ev.candidate)
  );
}

export function canConfirmEvaluation(loaded: LoadedOfferPlan, ev: PlacementEvaluation): boolean {
  return isSelectedEvaluation(loaded, ev) && ev.status === 'evaluated' && ev.cost !== null;
}

export function confirmDisabledReason(loaded: LoadedOfferPlan, ev: PlacementEvaluation): string | null {
  if (canConfirmEvaluation(loaded, ev)) return null;
  if (ev.status !== 'evaluated' || ev.cost === null) {
    return `Система не рекомендует перенос (${ev.status}): ${evaluationNullReason(ev)}`;
  }
  if (loaded.result.status !== 'planned' || loaded.decision.no_op || loaded.decision.selected === null) {
    const code = (ev.reasons.length > 0 ? ev.reasons : [loaded.result.selection_reason]).map(reasonText).join(', ');
    return `Система не рекомендует перенос: ${code}`;
  }
  return 'Система не рекомендует этот перенос: кандидат не выбран планом';
}

export function evaluationNullReason(ev: PlacementEvaluation): string {
  return ev.reasons.length > 0 ? ev.reasons.map(reasonText).join(', ') : 'причина не указана бэкендом';
}

export function rationalPairValue(pair: RationalPair | null | undefined): number | null {
  if (!pair || !Array.isArray(pair) || pair.length !== 2) return null;
  const [num, den] = pair;
  if (typeof num !== 'number' || typeof den !== 'number' || !Number.isFinite(num) || !Number.isFinite(den) || den === 0) {
    return null;
  }
  return num / den;
}

export function formatRationalPair(pair: RationalPair | null | undefined, digits = 2): string {
  const val = rationalPairValue(pair);
  if (val === null) return '—';
  const abs = Math.abs(val).toLocaleString('ru-RU', {
    minimumFractionDigits: pair![1] === 1 ? 0 : digits,
    maximumFractionDigits: digits,
  });
  const formatted = val < 0 && /[1-9]/.test(abs) ? `−${abs}` : abs;
  return pair![1] === 1 ? formatted : `${formatted} (${pair![0]}/${pair![1]})`;
}

export function formatSecondsFromTicks(
  ticks: number | null | undefined,
  options: { signed?: boolean; digits?: number } = {},
): string {
  if (ticks === null || ticks === undefined || !Number.isFinite(ticks)) return '—';
  const digits = options.digits ?? 3;
  const sec = ticks / TICKS_PER_S;
  const abs = Math.abs(sec).toLocaleString('ru-RU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const nonZero = /[1-9]/.test(abs);
  if (sec < 0 && nonZero) return `−${abs} с`;
  if (options.signed && sec > 0 && nonZero) return `+${abs} с`;
  return `${abs} с`;
}

export function formatRawTicks(ticks: number | null | undefined): string {
  if (ticks === null || ticks === undefined || !Number.isFinite(ticks)) return '—';
  return String(ticks === 0 ? 0 : Math.trunc(ticks));
}

export function planStatusLabel(status: OfferPlanStatus): string {
  if (status === 'planned') return 'Есть выгодный перенос';
  if (status === 'infeasible') return 'Перенос невозможен';
  return 'Переносить не нужно';
}

const REASON_RU: Record<string, string> = {
  NET_COST_IMPROVEMENT: 'экономия больше затрат на перенос',
  NET_COST_NOT_BETTER: 'перенос займёт больше времени, чем сэкономит',
  TARGET_OCCUPIED: 'ячейка назначения занята',
  TARGET_OR_RECEIPT_SLOT_RESERVED: 'ячейка назначения зарезервирована',
  MANUAL_ACTOR_MASS_LIMIT: 'груз слишком тяжёлый для ручного переноса',
  HANDLER_UNAVAILABLE: 'нет свободного исполнителя',
  MISSING_DIRECTED_ROUTE: 'нет маршрута до ячейки',
  NO_CANDIDATE: 'подходящих перемещений нет',
};
/** Plain words first, the backend's own code after them; an unknown code is shown as it is. */
export function reasonText(code: string): string {
  return REASON_RU[code] ? `${REASON_RU[code]} (${code})` : code;
}

export function evaluationStatusLabel(status: EvaluationStatus): string {
  if (status === 'evaluated') return 'evaluated · рассчитано';
  if (status === 'infeasible') return 'infeasible · физически недопустимо';
  return 'not_evaluable · не поддаётся оценке';
}

export function parseStoredDecisions(raw: string | null): AdvisoryDecisionEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is AdvisoryDecisionEntry =>
        isObject(item) &&
        typeof item.entry_id === 'string' &&
        typeof item.recorded_at === 'string' &&
        (item.action === 'confirmed' || item.action === 'rejected') &&
        typeof item.planning_id === 'string' &&
        typeof item.plan_id === 'string' &&
        typeof item.evaluation_index === 'number' &&
        typeof item.hu_id === 'string',
    );
  } catch {
    return [];
  }
}

export function createDecisionEntry(
  loaded: LoadedOfferPlan,
  evaluationIndex: number,
  action: AdvisoryDecisionAction,
  reason: string,
  now: Date = new Date(),
): AdvisoryDecisionEntry {
  const ev = loaded.decision.evaluations[evaluationIndex];
  if (!ev) {
    throw RangeError('EVALUATION_INDEX_OUT_OF_RANGE');
  }
  if (action === 'confirmed' && !canConfirmEvaluation(loaded, ev)) {
    if (ev.status !== 'evaluated' || ev.cost === null) {
      throw Error('CONFIRM_NOT_ALLOWED_FOR_STATUS');
    }
    throw Error('CONFIRM_NOT_ALLOWED_NOT_SELECTED');
  }
  const recordedAt = now.toISOString();
  const suffix = Math.random().toString(36).slice(2, 8);
  return {
    entry_id: `${loaded.result.planning_id.slice(0, 8)}-${evaluationIndex}-${now.getTime()}-${suffix}`,
    recorded_at: recordedAt,
    action,
    reason: reason.trim(),
    planning_id: loaded.result.planning_id,
    request_id: loaded.result.request_id,
    plan_id: loaded.result.plan_id,
    semantic_bundle_id: loaded.result.semantic_bundle_id,
    manifest_sha256: loaded.result.manifest_sha256,
    plan_status: loaded.result.status,
    selection_reason: loaded.result.selection_reason,
    evaluation_index: evaluationIndex,
    evaluation_status: ev.status,
    evaluation_reasons: [...ev.reasons],
    hu_id: ev.candidate.hu_id,
    from_slot_id: ev.candidate.from_slot_id,
    to_slot_id: ev.candidate.to_slot_id,
    actor_id: ev.candidate.actor.actor_id,
    offer_id: ev.affected_offer?.job_id ?? ev.candidate.customer?.offer_id ?? null,
    net_saving_ticks: ev.cost?.net_saving_ticks ?? null,
    relocation_ticks: ev.cost?.relocation_ticks ?? null,
    mode: 'advisory',
    local_only: true,
    commands_sent: false,
  };
}

export function latestDecisionForItem(
  entries: readonly AdvisoryDecisionEntry[],
  planningId: string,
  planId: string,
  evaluationIndex: number,
): AdvisoryDecisionEntry | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.planning_id === planningId && e.plan_id === planId && e.evaluation_index === evaluationIndex) {
      return e;
    }
  }
  return null;
}

export function buildAdvisoryExportPayload(
  loaded: LoadedOfferPlan | null,
  entries: readonly AdvisoryDecisionEntry[],
  now: Date = new Date(),
): AdvisoryExportPayload {
  return {
    schema_version: DECISION_EXPORT_SCHEMA,
    exported_at: now.toISOString(),
    mode: 'advisory',
    local_only: true,
    commands_sent: false,
    plan: loaded
      ? {
          planning_id: loaded.result.planning_id,
          request_id: loaded.result.request_id,
          plan_id: loaded.result.plan_id,
          semantic_bundle_id: loaded.result.semantic_bundle_id,
          manifest_sha256: loaded.result.manifest_sha256,
          status: loaded.result.status,
          selection_reason: loaded.result.selection_reason,
          unallocated_offers: loaded.result.unallocated_offers,
          engine_calls: 0,
          operational_admission: false,
          actual_test_stream: false,
          full_n1_acceptance: false,
          forecast_id: loaded.decision.forecast_id,
          projection_id: loaded.decision.projection_id,
          stock_input_hash: loaded.decision.stock_input_hash,
          source_stock_hash: loaded.sourceStockHash,
          sha256_verified: loaded.sha256Verified,
          files: loaded.result.files.map((f) => ({ ...f })),
        }
      : null,
    decisions: entries.map((e) => ({ ...e, evaluation_reasons: [...e.evaluation_reasons] })),
  };
}
