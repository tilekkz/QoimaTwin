/**
 * Pure A/B comparison of two V3 coordinator runs over KPIs and input comparability.
 *
 * No DOM, no network, no Three.js. Reuses computeRunKpis from runKpis.ts directly
 * (zero duplicated KPI math) and inspects only real fields present in V3 backend
 * responses (manifest, status, checkpoint, event journal).
 */
import { ROLE_BY_PREFIX, TICKS_PER_S, type CoordinatorRunData } from '../twin/coordinatorRun';
import { ROLE_RU } from '../fact/factCompare';
import {
  computeRunKpis,
  formatTickHms,
  rationalValue,
  workKindLabel,
  type AlertGroupSummary,
  type CoordinatorManifest,
  type CoordinatorStatus,
  type KpiThresholds,
  type PortOccupancyRow,
  type Rational,
  type RawCoordinatorEvent,
  type RoleUtilRow,
  type RunKpiReport,
} from './runKpis';

export type CompareRunInput = {
  run: CoordinatorRunData;
  status?: CoordinatorStatus | null;
  manifest?: CoordinatorManifest | null;
};

export type CompareRunsOptions = {
  thresholds?: Partial<KpiThresholds> | null;
  bucketSec?: number;
};

export type ComparabilityIssueKind = 'horizon' | 'orders' | 'receipts' | 'engine' | 'status';

export type ComparabilityIssue = {
  kind: ComparabilityIssueKind;
  shortReason: string;
  message: string;
};

export type ComparabilityResult = {
  comparable: boolean;
  issues: ComparabilityIssue[];
  shortSummary: string | null;
  sameInputHash: boolean | null;
};

export type VariantDifference = {
  kind: string;
  label: string;
  detail: string;
};

export type CompareKpiGroup = 'orders' | 'cycle' | 'roles' | 'ports' | 'belt' | 'alerts';
export type CompareUnit = 'int' | 'rate' | 'min' | 'pct' | 'carriers';
export type CompareDirection = 'higher-better' | 'lower-better' | 'neutral';
export type CompareSentiment = 'better' | 'worse' | 'neutral';

export type CompareKpiRow = {
  key: string;
  group: CompareKpiGroup;
  groupLabel: string;
  label: string;
  unit: CompareUnit;
  direction: CompareDirection;
  valueA: number | null;
  subA: string | null;
  reasonA: string | null;
  valueB: number | null;
  subB: string | null;
  reasonB: string | null;
  delta: number | null;
  deltaReason: string | null;
  deltaPct: number | null;
  deltaPctReason: string | null;
  sentiment: CompareSentiment;
};

export type CompareRunsReport = {
  runA: RunKpiReport;
  runB: RunKpiReport;
  comparability: ComparabilityResult;
  variantDifferences: VariantDifference[];
  rows: CompareKpiRow[];
};

const GROUP_LABELS: Record<CompareKpiGroup, string> = {
  orders: 'Заказы и пропускная способность',
  cycle: 'Цикл заказа',
  roles: 'Загрузка по ролям',
  ports: 'Занятость ворот (портов)',
  belt: 'Нагрузка конвейера (ленты)',
  alerts: 'Эпизоды алертов по группам',
};

const CANONICAL_ROLES = ['picker', 'packer', 'receiver', 'shipper', 'forklift_driver'];

function fmtSecPlain(tick: number): string {
  const sec = tick / TICKS_PER_S;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(2);
}

function fmtRational(r: Rational | null | undefined): string | null {
  return r ? `${r.numerator}/${r.denominator}` : null;
}

function shortNode(node: string): string {
  return node.startsWith('v3:service:') ? node.slice('v3:service:'.length) : node;
}

function listPreview(items: readonly string[], limit = 5): string {
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')} и ещё ${items.length - limit}`;
}

type OrderRelease = {
  key: string;
  id: string;
  kind: 'unit' | 'whole';
  releaseTick: number;
};

function extractOrders(events: readonly RawCoordinatorEvent[], horizonTick: number): Map<string, OrderRelease> {
  const map = new Map<string, OrderRelease>();
  for (const ev of events) {
    if (ev.tick > horizonTick || !ev.order_id) continue;
    if (ev.kind === 'order_arrived' || ev.kind === 'whole_arrived') {
      const kind = ev.kind === 'order_arrived' ? 'unit' : 'whole';
      const key = `${kind}:${ev.order_id}`;
      if (!map.has(key)) {
        map.set(key, { key, id: ev.order_id, kind, releaseTick: ev.tick });
      }
    }
  }
  return map;
}

function extractReceipts(events: readonly RawCoordinatorEvent[], horizonTick: number): Map<string, number> {
  const map = new Map<string, number>();
  for (const ev of events) {
    if (ev.tick > horizonTick || !ev.order_id) continue;
    if (ev.kind === 'receipt_arrived' && !map.has(ev.order_id)) {
      map.set(ev.order_id, ev.tick);
    }
  }
  return map;
}

function getInputHash(input: CompareRunInput): string | null {
  return input.status?.input_hash ?? input.manifest?.transport?.input_hash ?? null;
}

function getRegistryHash(input: CompareRunInput): string | null {
  return input.status?.registry_common_hash ?? input.manifest?.transport?.registry_common_hash ?? null;
}

function getEngineVersion(input: CompareRunInput): string | null {
  return input.manifest?.transport?.engine_version ?? null;
}

/** Assess whether two runs share the same DES horizon, demand, and execution preconditions. */
export function assessComparability(
  inputA: CompareRunInput,
  reportA: RunKpiReport,
  inputB: CompareRunInput,
  reportB: RunKpiReport,
): ComparabilityResult {
  const issues: ComparabilityIssue[] = [];

  // 1. Horizon
  if (reportA.horizonTick !== reportB.horizonTick) {
    issues.push({
      kind: 'horizon',
      shortReason: 'разный горизонт',
      message: `разный горизонт: ${fmtSecPlain(reportA.horizonTick)} с и ${fmtSecPlain(reportB.horizonTick)} с`,
    });
  }

  // 2. Order set and release ticks
  const ordersA = extractOrders(inputA.run.events as RawCoordinatorEvent[], reportA.horizonTick);
  const ordersB = extractOrders(inputB.run.events as RawCoordinatorEvent[], reportB.horizonTick);
  const onlyInA: string[] = [];
  const onlyInB: string[] = [];
  const tickDiffs: string[] = [];

  for (const [key, ordA] of ordersA) {
    const ordB = ordersB.get(key);
    if (!ordB) {
      onlyInA.push(ordA.id);
    } else if (ordA.releaseTick !== ordB.releaseTick) {
      tickDiffs.push(`${ordA.id} (${formatTickHms(ordA.releaseTick)} и ${formatTickHms(ordB.releaseTick)})`);
    }
  }
  for (const [key, ordB] of ordersB) {
    if (!ordersA.has(key)) onlyInB.push(ordB.id);
  }

  if (onlyInA.length > 0 || onlyInB.length > 0) {
    const parts: string[] = [];
    if (onlyInA.length > 0) parts.push(`только в A: ${listPreview(onlyInA.sort())}`);
    if (onlyInB.length > 0) parts.push(`только в B: ${listPreview(onlyInB.sort())}`);
    const head =
      ordersA.size !== ordersB.size
        ? `разный набор заказов: ${ordersA.size} и ${ordersB.size}`
        : `разный состав заказов (${ordersA.size} и ${ordersB.size})`;
    issues.push({
      kind: 'orders',
      shortReason: 'разный набор заказов',
      message: `${head} (${parts.join('; ')})`,
    });
  }
  if (tickDiffs.length > 0) {
    issues.push({
      kind: 'orders',
      shortReason: 'разное время поступления заказов',
      message: `разное время поступления заказов: ${listPreview(tickDiffs.sort())}`,
    });
  }

  // 3. Receipts set and release ticks (only flagged if receipts differ)
  const recA = extractReceipts(inputA.run.events as RawCoordinatorEvent[], reportA.horizonTick);
  const recB = extractReceipts(inputB.run.events as RawCoordinatorEvent[], reportB.horizonTick);
  const recOnlyA = [...recA.keys()].filter((id) => !recB.has(id)).sort();
  const recOnlyB = [...recB.keys()].filter((id) => !recA.has(id)).sort();
  const recTickDiffs: string[] = [];
  for (const [id, tA] of recA) {
    const tB = recB.get(id);
    if (tB !== undefined && tB !== tA) {
      recTickDiffs.push(`${id} (${formatTickHms(tA)} и ${formatTickHms(tB)})`);
    }
  }
  if (recOnlyA.length > 0 || recOnlyB.length > 0) {
    issues.push({
      kind: 'receipts',
      shortReason: 'разный набор приёмок',
      message: `разный набор приёмок: ${recA.size} и ${recB.size}`,
    });
  }
  if (recTickDiffs.length > 0) {
    issues.push({
      kind: 'receipts',
      shortReason: 'разное время поступления приёмок',
      message: `разное время поступления приёмок: ${listPreview(recTickDiffs.sort())}`,
    });
  }

  // 4. Engine version (if exposed in both manifests)
  const engA = getEngineVersion(inputA);
  const engB = getEngineVersion(inputB);
  if (engA && engB && engA !== engB) {
    issues.push({
      kind: 'engine',
      shortReason: 'разная версия движка',
      message: `разная версия движка: ${engA} и ${engB}`,
    });
  }

  // 5. Run completion status (if exposed in both statuses, e.g. complete vs partial)
  const stA = inputA.status?.status ?? null;
  const stB = inputB.status?.status ?? null;
  if (stA && stB && stA !== stB) {
    issues.push({
      kind: 'status',
      shortReason: 'разный статус прогона',
      message: `разный статус прогона: ${stA} и ${stB}`,
    });
  }

  const hashA = getInputHash(inputA);
  const hashB = getInputHash(inputB);
  const sameInputHash = hashA !== null && hashB !== null ? hashA === hashB : null;
  const shortReasons = [...new Set(issues.map((i) => i.shortReason))];

  return {
    comparable: issues.length === 0,
    issues,
    shortSummary: shortReasons.length > 0 ? shortReasons.join('; ') : null,
    sameInputHash,
  };
}

function roleCountsFromCheckpoint(run: CoordinatorRunData): Map<string, number> {
  const counts = new Map<string, number>();
  for (const w of run.checkpoint.workers) {
    const role = ROLE_BY_PREFIX[w.actor_id[0]] ?? 'other';
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  return counts;
}

function activeActors(input: CompareRunInput, horizonTick: number): string[] {
  const actors = input.status?.metrics?.at_horizon?.labor?.actors;
  if (Array.isArray(actors)) {
    return actors
      .filter((a) => a.paid_ticks > 0)
      .map((a) => a.actor_id)
      .sort();
  }
  const set = new Set<string>();
  for (const ev of input.run.events) {
    if (ev.tick <= horizonTick && ev.kind === 'operation_started' && ev.actor_id) {
      set.add(ev.actor_id);
    }
  }
  return [...set].sort();
}

function extractUnitBindings(
  events: readonly RawCoordinatorEvent[],
  horizonTick: number,
): Map<string, NonNullable<RawCoordinatorEvent['unit_context']>> {
  const map = new Map<string, NonNullable<RawCoordinatorEvent['unit_context']>>();
  for (const ev of events) {
    if (ev.tick > horizonTick) continue;
    if (ev.kind === 'unit_context_bound' && ev.unit_context?.order_id) {
      map.set(ev.unit_context.order_id, ev.unit_context);
    }
  }
  return map;
}

function extractRoleIntents(events: readonly RawCoordinatorEvent[], horizonTick: number): string[] {
  const set = new Set<string>();
  for (const ev of events) {
    if (ev.tick <= horizonTick && ev.role_view?.intent_id) {
      set.add(`${ev.role_view.intent_id} (${ev.role_view.actor_id})`);
    }
  }
  return [...set].sort();
}

/** Summarize real variant differences between A and B using only fields exposed by the backend. */
export function extractVariantDifferences(
  inputA: CompareRunInput,
  reportA: RunKpiReport,
  inputB: CompareRunInput,
  reportB: RunKpiReport,
): VariantDifference[] {
  const diffs: VariantDifference[] = [];

  // 1. Staff headcount (total and per role from checkpoint)
  const workersA = inputA.run.checkpoint.workers;
  const workersB = inputB.run.checkpoint.workers;
  const rcA = roleCountsFromCheckpoint(inputA.run);
  const rcB = roleCountsFromCheckpoint(inputB.run);
  const allRoles = [...new Set([...rcA.keys(), ...rcB.keys()])];
  const roleChanges: string[] = [];
  for (const role of allRoles) {
    const a = rcA.get(role) ?? 0;
    const b = rcB.get(role) ?? 0;
    if (a !== b) roleChanges.push(`${ROLE_RU[role] ?? role}: ${a} → ${b}`);
  }
  if (workersA.length !== workersB.length || roleChanges.length > 0) {
    diffs.push({
      kind: 'staffing',
      label: 'Штат персонала',
      detail:
        roleChanges.length > 0
          ? `всего ${workersA.length} → ${workersB.length} (${roleChanges.join(', ')})`
          : `всего ${workersA.length} → ${workersB.length}`,
    });
  }

  // 2. Worker starting positions (checkpoint.workers)
  const posA = new Map(workersA.map((w) => [w.actor_id, w.node]));
  const posB = new Map(workersB.map((w) => [w.actor_id, w.node]));
  const posChanges: string[] = [];
  for (const [actorId, nodeA] of [...posA.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const nodeB = posB.get(actorId);
    if (nodeB !== undefined && nodeB !== nodeA) {
      posChanges.push(`${actorId}: ${shortNode(nodeA)} → ${shortNode(nodeB)}`);
    }
  }
  if (posChanges.length > 0) {
    diffs.push({
      kind: 'worker_homes',
      label: 'Стартовые позиции персонала',
      detail: listPreview(posChanges, 8),
    });
  }

  // 3. Active workers
  const actA = activeActors(inputA, reportA.horizonTick);
  const actB = activeActors(inputB, reportB.horizonTick);
  if (actA.join(',') !== actB.join(',')) {
    diffs.push({
      kind: 'active_actors',
      label: 'Задействованные сотрудники',
      detail: `A: ${actA.length} (${actA.join(', ') || 'нет'}) → B: ${actB.length} (${actB.join(', ') || 'нет'})`,
    });
  }

  // 4. Staff registry hash
  const regA = getRegistryHash(inputA);
  const regB = getRegistryHash(inputB);
  if (regA && regB && regA !== regB) {
    diffs.push({
      kind: 'registry',
      label: 'Реестр персонала',
      detail: `изменён (registry_common_hash: ${regA.slice(0, 8)} → ${regB.slice(0, 8)})`,
    });
  }

  // 5. Unavailability & role transitions
  const raA = reportA.hasMatchingStatusMetrics ? inputA.status?.metrics?.at_horizon?.role_assignment : undefined;
  const raB = reportB.hasMatchingStatusMetrics ? inputB.status?.metrics?.at_horizon?.role_assignment : undefined;
  if (
    raA?.unavailable_ticks !== undefined &&
    raB?.unavailable_ticks !== undefined &&
    raA.unavailable_ticks !== raB.unavailable_ticks
  ) {
    diffs.push({
      kind: 'unavailability',
      label: 'Перерывы / недоступность персонала',
      detail: `${fmtSecPlain(raA.unavailable_ticks)} с → ${fmtSecPlain(raB.unavailable_ticks)} с`,
    });
  }
  const intentsA = extractRoleIntents(inputA.run.events as RawCoordinatorEvent[], reportA.horizonTick);
  const intentsB = extractRoleIntents(inputB.run.events as RawCoordinatorEvent[], reportB.horizonTick);
  if (intentsA.join(',') !== intentsB.join(',')) {
    diffs.push({
      kind: 'role_transfers',
      label: 'Переводы между ролями',
      detail: `A: ${intentsA.length ? intentsA.join(', ') : 'нет'} → B: ${intentsB.length ? intentsB.join(', ') : 'нет'}`,
    });
  }

  // 6. Carts (checkpoint.carts)
  const cartsA = inputA.run.checkpoint.carts;
  const cartsB = inputB.run.checkpoint.carts;
  const cartSigA = cartsA.map((c) => `${c.cart_id}@${shortNode(c.node)}`).sort().join(',');
  const cartSigB = cartsB.map((c) => `${c.cart_id}@${shortNode(c.node)}`).sort().join(',');
  if (cartSigA !== cartSigB) {
    diffs.push({
      kind: 'carts',
      label: 'Тележки',
      detail: `A: ${cartsA.length} (${cartsA.map((c) => c.cart_id).join(', ') || 'нет'}) → B: ${cartsB.length} (${cartsB.map((c) => c.cart_id).join(', ') || 'нет'})`,
    });
  }

  // 7. Order bindings (unit_context_bound)
  const bindA = extractUnitBindings(inputA.run.events as RawCoordinatorEvent[], reportA.horizonTick);
  const bindB = extractUnitBindings(inputB.run.events as RawCoordinatorEvent[], reportB.horizonTick);
  const bindDiffs: string[] = [];
  const fieldLabels: [keyof NonNullable<RawCoordinatorEvent['unit_context']>, string][] = [
    ['picker_id', 'комплектовщик'],
    ['cart_id', 'тележка'],
    ['station_id', 'станция'],
    ['shipper_id', 'отгрузчик'],
    ['port_id', 'ворота'],
    ['source_node', 'источник'],
  ];
  for (const [orderId, ctxA] of [...bindA.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ctxB = bindB.get(orderId);
    if (!ctxB) continue;
    const changes: string[] = [];
    for (const [field, label] of fieldLabels) {
      if (ctxA[field] && ctxB[field] && ctxA[field] !== ctxB[field]) {
        changes.push(`${label} ${shortNode(ctxA[field]!)} → ${shortNode(ctxB[field]!)}`);
      }
    }
    if (changes.length > 0) bindDiffs.push(`${orderId}: ${changes.join(', ')}`);
  }
  if (bindDiffs.length > 0) {
    diffs.push({
      kind: 'order_bindings',
      label: 'Назначения заказов',
      detail: listPreview(bindDiffs, 6),
    });
  }

  // 8. Packing stations used (status.metrics.at_horizon.observed.stations)
  const stA = reportA.hasMatchingStatusMetrics
    ? (inputA.status?.metrics?.at_horizon?.observed?.stations ?? [])
        .filter((s) => s.packed_orders > 0)
        .map((s) => `${s.station_id} (${s.packed_orders})`)
        .sort()
    : [];
  const stB = reportB.hasMatchingStatusMetrics
    ? (inputB.status?.metrics?.at_horizon?.observed?.stations ?? [])
        .filter((s) => s.packed_orders > 0)
        .map((s) => `${s.station_id} (${s.packed_orders})`)
        .sort()
    : [];
  if ((stA.length > 0 || stB.length > 0) && stA.join(',') !== stB.join(',')) {
    diffs.push({
      kind: 'stations',
      label: 'Активные станции упаковки',
      detail: `A: ${stA.join(', ') || 'нет'} → B: ${stB.join(', ') || 'нет'}`,
    });
  }

  // 9. Ports list / open_ticks
  const portsSigA = reportA.ports.map((p) => `${p.portId}:${p.workKind}:${p.openTicks}`).sort().join(',');
  const portsSigB = reportB.ports.map((p) => `${p.portId}:${p.workKind}:${p.openTicks}`).sort().join(',');
  if (portsSigA !== portsSigB) {
    const fmtPorts = (ps: PortOccupancyRow[]) =>
      ps.length ? ps.map((p) => `${p.portId} (${workKindLabel(p.workKind)})`).join(', ') : 'нет';
    diffs.push({
      kind: 'ports',
      label: 'Ворота (порты)',
      detail: `A: ${fmtPorts(reportA.ports)} → B: ${fmtPorts(reportB.ports)}`,
    });
  }

  // 10. Input hash summary when no structural diff was captured above
  const hashA = getInputHash(inputA);
  const hashB = getInputHash(inputB);
  if (diffs.length === 0 && hashA && hashB) {
    if (hashA === hashB) {
      diffs.push({
        kind: 'identical_inputs',
        label: 'Входные данные',
        detail: `идентичны (input_hash ${hashA.slice(0, 12)})`,
      });
    } else {
      diffs.push({
        kind: 'input_hash',
        label: 'Параметры расчёта',
        detail: `input_hash различается (${hashA.slice(0, 8)} → ${hashB.slice(0, 8)}); состав штата, стартовых позиций и привязок заказов совпадает`,
      });
    }
  }

  return diffs;
}

const COMPARE_UNIT_DISPLAY: Record<
  CompareUnit,
  { scale: number; digits: number; valueSuffix: string; deltaSuffix: string }
> = {
  int: { scale: 1, digits: 0, valueSuffix: '', deltaSuffix: '' },
  rate: { scale: 1, digits: 1, valueSuffix: '', deltaSuffix: '' },
  min: { scale: 1, digits: 2, valueSuffix: ' мин', deltaSuffix: ' мин' },
  pct: { scale: 100, digits: 1, valueSuffix: ' %', deltaSuffix: ' п.п.' },
  carriers: { scale: 1, digits: 3, valueSuffix: '', deltaSuffix: '' },
};

const DELTA_PCT_DISPLAY = { scale: 100, digits: 1, suffix: ' %' } as const;

function formatAbsFixedRu(absValue: number, digits: number): string {
  return absValue.toLocaleString('ru-RU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function isFormattedZero(absFormatted: string): boolean {
  return !/[1-9]/.test(absFormatted);
}

function formatSignedScaled(
  value: number,
  scale: number,
  digits: number,
  suffix: string,
): { text: string; isZero: boolean } {
  const absFormatted = formatAbsFixedRu(Math.abs(value) * scale, digits);
  if (isFormattedZero(absFormatted)) {
    return { text: `${absFormatted}${suffix}`, isZero: true };
  }
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return { text: `${sign}${absFormatted}${suffix}`, isZero: false };
}

function resolveSentiment(
  value: number,
  isZero: boolean,
  direction: CompareDirection,
  comparable: boolean,
): CompareSentiment {
  if (!comparable || isZero || direction === 'neutral') return 'neutral';
  if (direction === 'higher-better') return value > 0 ? 'better' : 'worse';
  return value < 0 ? 'better' : 'worse';
}

export type FormattedCompareDelta = {
  text: string;
  sentiment: CompareSentiment;
  isZero: boolean;
};

/** Format a comparison value at its unit's display precision; values rounding to 0 render without a sign. */
export function formatCompareValue(value: number, unit: CompareUnit): string {
  const { scale, digits, valueSuffix } = COMPARE_UNIT_DISPLAY[unit];
  const absFormatted = formatAbsFixedRu(Math.abs(value) * scale, digits);
  const sign = value < 0 && !isFormattedZero(absFormatted) ? '−' : '';
  return `${sign}${absFormatted}${valueSuffix}`;
}

/** Format a B−A delta at display precision; values rounding to 0 render unsigned and neutral. */
export function formatCompareDelta(
  delta: number,
  unit: CompareUnit,
  direction: CompareDirection = 'neutral',
  comparable = true,
): FormattedCompareDelta {
  const { scale, digits, deltaSuffix } = COMPARE_UNIT_DISPLAY[unit];
  const { text, isZero } = formatSignedScaled(delta, scale, digits, deltaSuffix);
  return { text, sentiment: resolveSentiment(delta, isZero, direction, comparable), isZero };
}

/** Format a relative Δ % at display precision; values rounding to 0 render unsigned and neutral. */
export function formatCompareDeltaPct(
  deltaPct: number,
  direction: CompareDirection = 'neutral',
  comparable = true,
): FormattedCompareDelta {
  const { text, isZero } = formatSignedScaled(
    deltaPct,
    DELTA_PCT_DISPLAY.scale,
    DELTA_PCT_DISPLAY.digits,
    DELTA_PCT_DISPLAY.suffix,
  );
  return { text, sentiment: resolveSentiment(deltaPct, isZero, direction, comparable), isZero };
}

function computeSentiment(
  delta: number | null,
  unit: CompareUnit,
  direction: CompareDirection,
  comparable: boolean,
): CompareSentiment {
  if (!comparable || delta === null || !Number.isFinite(delta) || direction === 'neutral') return 'neutral';
  return formatCompareDelta(delta, unit, direction, comparable).sentiment;
}

function makeRow(params: {
  key: string;
  group: CompareKpiGroup;
  label: string;
  unit: CompareUnit;
  direction: CompareDirection;
  valueA: number | null;
  subA?: string | null;
  reasonA?: string | null;
  valueB: number | null;
  subB?: string | null;
  reasonB?: string | null;
  comparable: boolean;
  incomparableReason: string | null;
}): CompareKpiRow {
  const { valueA, valueB, comparable, incomparableReason, direction } = params;
  const bothPresent = valueA !== null && valueB !== null && Number.isFinite(valueA) && Number.isFinite(valueB);
  const delta = bothPresent ? valueB - valueA : null;
  const deltaReason = bothPresent
    ? null
    : valueA === null && valueB === null
      ? (params.reasonA ?? params.reasonB ?? 'нет данных в обоих прогонах')
      : 'нет данных в одном из прогонов';

  let deltaPct: number | null = null;
  let deltaPctReason: string | null = null;
  if (!bothPresent) {
    deltaPctReason = deltaReason;
  } else if (!comparable) {
    deltaPctReason = incomparableReason ?? 'прогоны несопоставимы';
  } else if (valueA === 0) {
    deltaPctReason = 'базовое значение A = 0';
  } else {
    deltaPct = delta! / Math.abs(valueA);
  }

  return {
    key: params.key,
    group: params.group,
    groupLabel: GROUP_LABELS[params.group],
    label: params.label,
    unit: params.unit,
    direction,
    valueA,
    subA: params.subA ?? null,
    reasonA: params.reasonA ?? null,
    valueB,
    subB: params.subB ?? null,
    reasonB: params.reasonB ?? null,
    delta,
    deltaReason,
    deltaPct,
    deltaPctReason,
    sentiment: computeSentiment(delta, params.unit, direction, comparable),
  };
}

function roleOrderIndex(role: string): number {
  if (role === 'transition') return 1000;
  const idx = CANONICAL_ROLES.indexOf(role);
  return idx >= 0 ? idx : 500;
}

function rosterNullReason(role: RoleUtilRow | undefined, horizonSec: number): string {
  if (!role) return 'роль отсутствует в прогоне';
  if (role.role === 'transition') return 'не считается для переходов';
  if (horizonSec <= 0) return 'нулевое окно наблюдения';
  return 'нет сотрудников в штате';
}

function effectiveNullReason(role: RoleUtilRow | undefined, report: RunKpiReport): string {
  if (!role) return 'роль отсутствует в прогоне';
  if (role.effectiveRoleReason) return role.effectiveRoleReason;
  if (!report.hasStatus) return 'ответ status не загружен';
  if (!report.hasMatchingStatusMetrics) return 'status.metrics.at_horizon отсутствует или не совпадает с окном';
  return 'знаменатель равен 0 в status.metrics';
}

function portFractionNullReason(
  port: PortOccupancyRow | undefined,
  report: RunKpiReport,
  kind: 'service' | 'reservation',
): string {
  if (!port) return 'ворота отсутствуют в прогоне';
  if (kind === 'reservation' && port.source === 'events' && port.workKind === 'whole_hu') {
    return 'не вычисляется без status для whole-HU';
  }
  if (port.openTicks <= 0) return 'open_ticks = 0 (ворота не открыты в окне)';
  if (port.source === 'events' && report.horizonSec <= 0) return 'нулевое окно наблюдения';
  return 'нет данных в status.metrics';
}

function beltStoppedNullReason(report: RunKpiReport): string {
  if (!report.hasStatus) return 'доступно только из status.metrics.at_horizon.observed.belt';
  if (!report.hasMatchingStatusMetrics) return 'status.metrics.at_horizon отсутствует или не совпадает с окном';
  return 'нет данных observed.belt или нулевое окно';
}

function alertGroupCount(group: AlertGroupSummary | undefined): { value: number | null; reason: string | null } {
  if (!group) return { value: null, reason: 'группа алертов отсутствует' };
  const evaluable = group.checks.some((c) => c.evaluable);
  if (!evaluable) {
    return { value: null, reason: group.checks.find((c) => !c.evaluable)?.reason ?? 'нет данных для проверки' };
  }
  return { value: group.episodes.length, reason: null };
}

/** Compare two V3 coordinator runs reusing computeRunKpis for each run. */
export function compareRuns(
  inputA: CompareRunInput,
  inputB: CompareRunInput,
  options: CompareRunsOptions = {},
): CompareRunsReport {
  const reportA = computeRunKpis(inputA.run, {
    status: inputA.status ?? null,
    thresholds: options.thresholds,
    bucketSec: options.bucketSec,
  });
  const reportB = computeRunKpis(inputB.run, {
    status: inputB.status ?? null,
    thresholds: options.thresholds,
    bucketSec: options.bucketSec,
  });

  const comparability = assessComparability(inputA, reportA, inputB, reportB);
  const variantDifferences = extractVariantDifferences(inputA, reportA, inputB, reportB);
  const { comparable, shortSummary: incReason } = comparability;
  const rows: CompareKpiRow[] = [];

  // 1. Orders & throughput
  rows.push(
    makeRow({
      key: 'orders_arrived',
      group: 'orders',
      label: 'Поступило заказов',
      unit: 'int',
      direction: 'neutral',
      valueA: reportA.orders.arrived,
      valueB: reportB.orders.arrived,
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'orders_shipped',
      group: 'orders',
      label: 'Отгружено заказов',
      unit: 'int',
      direction: 'higher-better',
      valueA: reportA.orders.shipped,
      subA: `единиц: ${reportA.orders.completedUnits}`,
      valueB: reportB.orders.shipped,
      subB: `единиц: ${reportB.orders.completedUnits}`,
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'orders_backlog',
      group: 'orders',
      label: 'В работе на конец окна (backlog)',
      unit: 'int',
      direction: 'lower-better',
      valueA: reportA.orders.backlog,
      valueB: reportB.orders.backlog,
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'orders_shipped_per_hour',
      group: 'orders',
      label: 'Темп отгрузки (зак./ч)',
      unit: 'rate',
      direction: 'higher-better',
      valueA: reportA.orders.shippedPerHour,
      reasonA: 'нулевое окно наблюдения',
      valueB: reportB.orders.shippedPerHour,
      reasonB: 'нулевое окно наблюдения',
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'orders_arrived_per_hour',
      group: 'orders',
      label: 'Темп поступления (зак./ч)',
      unit: 'rate',
      direction: 'neutral',
      valueA: reportA.orders.arrivedPerHour,
      reasonA: 'нулевое окно наблюдения',
      valueB: reportB.orders.arrivedPerHour,
      reasonB: 'нулевое окно наблюдения',
      comparable,
      incomparableReason: incReason,
    }),
  );

  // 2. Cycle time (mean & P95 with n)
  rows.push(
    makeRow({
      key: 'cycle_mean',
      group: 'cycle',
      label: 'Цикл заказа, средний (мин)',
      unit: 'min',
      direction: 'lower-better',
      valueA: reportA.cycle.meanMin,
      subA: reportA.cycle.samples > 0 ? `n = ${reportA.cycle.samples}` : null,
      reasonA: reportA.cycle.reasonIfNull,
      valueB: reportB.cycle.meanMin,
      subB: reportB.cycle.samples > 0 ? `n = ${reportB.cycle.samples}` : null,
      reasonB: reportB.cycle.reasonIfNull,
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'cycle_p95',
      group: 'cycle',
      label: 'Цикл заказа, P95 (мин)',
      unit: 'min',
      direction: 'lower-better',
      valueA: reportA.cycle.p95Min,
      subA: reportA.cycle.samples > 0 ? `n = ${reportA.cycle.samples}` : null,
      reasonA: reportA.cycle.reasonIfNull,
      valueB: reportB.cycle.p95Min,
      subB: reportB.cycle.samples > 0 ? `n = ${reportB.cycle.samples}` : null,
      reasonB: reportB.cycle.reasonIfNull,
      comparable,
      incomparableReason: incReason,
    }),
  );

  // 3. Role utilisation (both roster from events and backend effective role)
  const rolesA = new Map(reportA.roles.map((r) => [r.role, r]));
  const rolesB = new Map(reportB.roles.map((r) => [r.role, r]));
  const roleKeys = [...new Set([...rolesA.keys(), ...rolesB.keys()])].sort(
    (a, b) => roleOrderIndex(a) - roleOrderIndex(b) || a.localeCompare(b),
  );
  for (const roleKey of roleKeys) {
    const rA = rolesA.get(roleKey);
    const rB = rolesB.get(roleKey);
    const roleLabel = rA?.label ?? rB?.label ?? ROLE_RU[roleKey] ?? roleKey;
    if (roleKey !== 'transition') {
      rows.push(
        makeRow({
          key: `role_roster:${roleKey}`,
          group: 'roles',
          label: `${roleLabel} — штат (из событий)`,
          unit: 'pct',
          direction: 'neutral',
          valueA: rA?.rosterFraction ?? null,
          subA: rA && rA.rosterCount > 0 ? `штат ${rA.rosterCount}` : null,
          reasonA: rosterNullReason(rA, reportA.horizonSec),
          valueB: rB?.rosterFraction ?? null,
          subB: rB && rB.rosterCount > 0 ? `штат ${rB.rosterCount}` : null,
          reasonB: rosterNullReason(rB, reportB.horizonSec),
          comparable,
          incomparableReason: incReason,
        }),
      );
    }
    rows.push(
      makeRow({
        key: `role_effective:${roleKey}`,
        group: 'roles',
        label: `${roleLabel} — эффективная роль (status)`,
        unit: 'pct',
        direction: 'neutral',
        valueA: rA?.effectiveRoleValue ?? null,
        subA: fmtRational(rA?.effectiveRoleFraction),
        reasonA: effectiveNullReason(rA, reportA),
        valueB: rB?.effectiveRoleValue ?? null,
        subB: fmtRational(rB?.effectiveRoleFraction),
        reasonB: effectiveNullReason(rB, reportB),
        comparable,
        incomparableReason: incReason,
      }),
    );
  }

  // 4. Port service & reservation fractions
  const portKey = (p: PortOccupancyRow) => `${p.portId}|${p.workKind}`;
  const portsA = new Map(reportA.ports.map((p) => [portKey(p), p]));
  const portsB = new Map(reportB.ports.map((p) => [portKey(p), p]));
  const allPortKeys = [...new Set([...portsA.keys(), ...portsB.keys()])].sort((a, b) => a.localeCompare(b));
  for (const pk of allPortKeys) {
    const pA = portsA.get(pk);
    const pB = portsB.get(pk);
    const ref = pA ?? pB!;
    const portPrefix = `${ref.portId} (${workKindLabel(ref.workKind)})`;
    rows.push(
      makeRow({
        key: `port_service:${ref.portId}:${ref.workKind}`,
        group: 'ports',
        label: `${portPrefix} — обслуживание`,
        unit: 'pct',
        direction: 'neutral',
        valueA: rationalValue(pA?.serviceFraction),
        subA: fmtRational(pA?.serviceFraction),
        reasonA: portFractionNullReason(pA, reportA, 'service'),
        valueB: rationalValue(pB?.serviceFraction),
        subB: fmtRational(pB?.serviceFraction),
        reasonB: portFractionNullReason(pB, reportB, 'service'),
        comparable,
        incomparableReason: incReason,
      }),
      makeRow({
        key: `port_reservation:${ref.portId}:${ref.workKind}`,
        group: 'ports',
        label: `${portPrefix} — резервирование`,
        unit: 'pct',
        direction: 'neutral',
        valueA: rationalValue(pA?.reservationFraction),
        subA: fmtRational(pA?.reservationFraction),
        reasonA: portFractionNullReason(pA, reportA, 'reservation'),
        valueB: rationalValue(pB?.reservationFraction),
        subB: fmtRational(pB?.reservationFraction),
        reasonB: portFractionNullReason(pB, reportB, 'reservation'),
        comparable,
        incomparableReason: incReason,
      }),
    );
  }

  // 5. Belt load
  rows.push(
    makeRow({
      key: 'belt_mean_admitted',
      group: 'belt',
      label: 'Среднее носителей на ленте',
      unit: 'carriers',
      direction: 'neutral',
      valueA: rationalValue(reportA.belt.meanAdmittedCarriers),
      subA: fmtRational(reportA.belt.meanAdmittedCarriers),
      reasonA: 'нулевое окно наблюдения',
      valueB: rationalValue(reportB.belt.meanAdmittedCarriers),
      subB: fmtRational(reportB.belt.meanAdmittedCarriers),
      reasonB: 'нулевое окно наблюдения',
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'belt_peak_admitted',
      group: 'belt',
      label: 'Пик носителей на ленте',
      unit: 'int',
      direction: 'neutral',
      valueA: reportA.belt.peakAdmittedCarriers,
      valueB: reportB.belt.peakAdmittedCarriers,
      comparable,
      incomparableReason: incReason,
    }),
    makeRow({
      key: 'belt_mean_stopped',
      group: 'belt',
      label: 'Среднее остановленных носителей на ленте',
      unit: 'carriers',
      direction: 'lower-better',
      valueA: rationalValue(reportA.belt.meanStoppedCarriers),
      subA: fmtRational(reportA.belt.meanStoppedCarriers),
      reasonA: beltStoppedNullReason(reportA),
      valueB: rationalValue(reportB.belt.meanStoppedCarriers),
      subB: fmtRational(reportB.belt.meanStoppedCarriers),
      reasonB: beltStoppedNullReason(reportB),
      comparable,
      incomparableReason: incReason,
    }),
  );

  // 6. Alert episode counts per alert group
  const groupsA = new Map(reportA.alerts.groups.map((g) => [g.group, g]));
  const groupsB = new Map(reportB.alerts.groups.map((g) => [g.group, g]));
  for (const grpKey of ['constraint', 'gate', 'backlog', 'slot'] as const) {
    const gA = groupsA.get(grpKey);
    const gB = groupsB.get(grpKey);
    const cA = alertGroupCount(gA);
    const cB = alertGroupCount(gB);
    rows.push(
      makeRow({
        key: `alert_group:${grpKey}`,
        group: 'alerts',
        label: gA?.title ?? gB?.title ?? grpKey,
        unit: 'int',
        direction: 'lower-better',
        valueA: cA.value,
        reasonA: cA.reason,
        valueB: cB.value,
        reasonB: cB.reason,
        comparable,
        incomparableReason: incReason,
      }),
    );
  }

  return {
    runA: reportA,
    runB: reportB,
    comparability,
    variantDifferences,
    rows,
  };
}
