/**
 * Pure KPI and alert computation for one V3 coordinator run.
 *
 * No DOM, no network, no Three.js. Written as an incremental event reducer
 * (createRunKpiState -> applyCoordinatorEvent -> summarizeRunKpis) so it works
 * over a stored run up to tick T today and can be fed live events later.
 *
 * Every number comes strictly from the run's events, checkpoint, status.metrics,
 * or an explicit user-entered threshold. Missing data yields null (never 0).
 */
import {
  ROLE_BY_PREFIX,
  TICKS_PER_S,
  type CoordinatorCheckpoint,
  type CoordinatorEvent,
  type CoordinatorRunData,
} from '../twin/coordinatorRun';
import { mergedRoleWork, recordFromRun, ROLE_RU } from '../fact/factCompare';

export type Rational = { numerator: number; denominator: number };

export type StockContainerSnapshot = {
  container: { container_id?: string; owner_id: string };
  units?: unknown[];
};

export type RawCoordinatorEvent = CoordinatorEvent & {
  delta?: {
    after?: StockContainerSnapshot[];
    before?: StockContainerSnapshot[];
    unit_ids?: string[];
  } | null;
  unit_context?: {
    order_id?: string;
    port_id?: string;
    picker_id?: string;
    cart_id?: string;
    station_id?: string;
    shipper_id?: string;
    source_node?: string;
    intake_node?: string;
    output_node?: string;
  } | null;
  receipt?: {
    wait_reason?: string | null;
  } | null;
  whole_order?: {
    wait_reason?: string | null;
  } | null;
};

export type ConstraintViolation = {
  tick: number;
  actor_id: string;
  reason: string;
  intent_id?: string | null;
};

export type BackendPortMetric = {
  port_id: string;
  work_kind: string;
  cargo_class: string;
  open_ticks: number;
  service_ticks: number;
  reservation_ticks: number;
  service_fraction: Rational | null;
  reservation_fraction: Rational | null;
  completed_jobs: number;
  completed_units: number;
};

export type BackendBeltMetric = {
  admitted_carrier_ticks: number;
  mean_admitted_carriers: Rational | null;
  current_admitted_carriers: number;
  stopped_carrier_ticks: number;
  mean_stopped_carriers: Rational | null;
  stopped_scope?: string;
  current_body_occupied_cells?: number;
  physical_cell_occupancy_integral?: { available: boolean; reason?: string; value?: unknown };
  blockage_by_cause?: { available: boolean; reason?: string; value?: unknown };
};

export type BackendMaterialMetric = {
  owner_id: string;
  kind: string;
  capacity: number;
  zero_empty_unbound_ticks: number;
};

export type BackendCycleMetric = {
  samples: number;
  mean_ticks: Rational | null;
  p95_ticks: Rational | null;
};

export type BackendActorLaborMetric = {
  actor_id: string;
  primary_role: string;
  paid_ticks: number;
  assigned_wait_ticks?: number;
};

export type BackendStationMetric = {
  station_id: string;
  packed_orders: number;
  cleared_orders?: number;
  service_fraction?: Rational | null;
  bench_reserved_fraction?: Rational | null;
};

export type BackendMetricsSnapshot = {
  tick?: number;
  unit?: {
    arrived_orders: number;
    completed_orders: number;
    backlog_orders: number;
    completed_units: number;
    cycle: BackendCycleMetric;
  };
  whole?: {
    arrived_orders: number;
    completed_orders: number;
    backlog_orders: number;
    completed_units: number;
    cycle: BackendCycleMetric;
  };
  receipts?: {
    arrived_receipts: number;
    credited_receipts: number;
    credited_units: number;
    putaway_receipts?: number;
  };
  labor?: {
    actors?: BackendActorLaborMetric[];
    paid_ticks: number;
    roster_paid_fraction: Rational | null;
    available_roster_paid_fraction: Rational | null;
    paid_ticks_by_effective_role?: Record<string, number>;
    role_paid_fraction?: Record<string, Rational | null>;
  };
  role_assignment?: {
    role_ticks?: Record<string, number>;
    transition_ticks?: number;
    unavailable_ticks?: number;
  };
  resources?: {
    worker_count?: number;
    cart_count?: number;
  };
  ports?: BackendPortMetric[];
  observed?: {
    belt?: BackendBeltMetric;
    materials?: BackendMaterialMetric[];
    stations?: BackendStationMetric[];
  };
};

export type CoordinatorManifest = {
  run_id?: string;
  transport?: {
    engine_version?: string;
    schema_version?: string;
    transport_version?: string;
    run_id?: string;
    input_hash?: string;
    registry_common_hash?: string;
  };
};

export type CoordinatorStatus = {
  run_id?: string;
  native_run_id?: string;
  status?: string;
  staffing_status?: string;
  input_hash?: string;
  registry_common_hash?: string;
  request_sha256?: string;
  observation_end_tick?: number | null;
  business_complete_tick?: number | null;
  resource_drained_tick?: number | null;
  constraint_violations?: ConstraintViolation[];
  metrics?: {
    at_horizon?: BackendMetricsSnapshot;
    at_end?: BackendMetricsSnapshot;
  };
};

export type KpiThresholds = {
  maxQueue: number;
  maxGateWaitSec: number;
  maxBacklog: number;
  minSlotUnits: number;
  targetOrdersPerHour: number | null;
  targetCycleMin: number | null;
};

export const DEFAULT_THRESHOLDS: KpiThresholds = {
  maxQueue: 3,
  maxGateWaitSec: 60,
  maxBacklog: 5,
  minSlotUnits: 0,
  targetOrdersPerHour: null,
  targetCycleMin: null,
};

export const BACKEND_TO_FRONT_ROLE: Record<string, string> = {
  pick: 'picker',
  pack: 'packer',
  receive: 'receiver',
  ship: 'shipper',
  forklift: 'forklift_driver',
};

export const FRONT_TO_BACKEND_ROLE: Record<string, string> = Object.fromEntries(
  Object.entries(BACKEND_TO_FRONT_ROLE).map(([backend, front]) => [front, backend]),
);

const RECEIPT_WAIT_REASONS = new Set([
  'port_busy',
  'buffer_busy',
  'service_window',
  'slot_busy',
  'receiver_busy',
]);

const WHOLE_WAIT_REASONS = new Set([
  'port_busy',
  'buffer_busy',
  'shipped_capacity',
  'service_window',
  'shipper_busy',
]);

export function reduceFraction(numerator: number, denominator: number): Rational | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  let a = BigInt(Math.round(numerator));
  let b = BigInt(Math.round(denominator));
  if (b < 0n) {
    a = -a;
    b = -b;
  }
  const absA = a < 0n ? -a : a;
  let x = absA;
  let y = b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  const g = x === 0n ? 1n : x;
  return { numerator: Number(a / g), denominator: Number(b / g) };
}

export function rationalValue(r: Rational | null | undefined): number | null {
  if (!r || !r.denominator) return null;
  return r.numerator / r.denominator;
}

export function formatTickHms(tick: number): string {
  const totalSec = Math.max(0, Math.round(tick / TICKS_PER_S));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function normalizeThresholds(partial?: Partial<KpiThresholds> | null): KpiThresholds {
  const cleanPosNum = (v: unknown, fallback: number, min: number) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const cleanPosInt = (v: unknown, fallback: number, min: number) => Math.floor(cleanPosNum(v, fallback, min));
  const cleanOptPos = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return {
    maxQueue: cleanPosInt(partial?.maxQueue, DEFAULT_THRESHOLDS.maxQueue, 1),
    maxGateWaitSec: cleanPosNum(partial?.maxGateWaitSec, DEFAULT_THRESHOLDS.maxGateWaitSec, 0),
    maxBacklog: cleanPosInt(partial?.maxBacklog, DEFAULT_THRESHOLDS.maxBacklog, 1),
    minSlotUnits: cleanPosInt(partial?.minSlotUnits, DEFAULT_THRESHOLDS.minSlotUnits, 0),
    targetOrdersPerHour: cleanOptPos(partial?.targetOrdersPerHour),
    targetCycleMin: cleanOptPos(partial?.targetCycleMin),
  };
}

/* ---------- Incremental reducer state ---------- */

type WorkKind = 'unit_parcel' | 'whole_hu' | 'receipt';

type OrderState = {
  id: string;
  kind: 'unit' | 'whole';
  arrivedTick: number | null;
  shippedTick: number | null;
  units: number | null;
  portId: string | null;
};

type TracePoint = { tick: number; value: number };

type WaitKind = 'parcel_gate' | 'receipt_wait' | 'receipt_approach_gate' | 'whole_wait' | 'whole_buffer';

type WaitRecord = {
  kind: WaitKind;
  orderId: string;
  portId: string | null;
  reason: string;
  startTick: number;
  endTick: number | null;
};

type SlotChange = {
  tick: number;
  slotId: string;
  units: number;
};

type PortServiceOp = {
  portId: string;
  workKind: WorkKind;
  startTick: number;
  plannedEndTick: number;
  completedTick: number | null;
};

type PortCompletion = {
  tick: number;
  portId: string;
  workKind: WorkKind;
  units: number;
};

export type RunKpiState = {
  runId: string;
  checkpoint: CoordinatorCheckpoint;
  events: RawCoordinatorEvent[];
  orders: Map<string, OrderState>;
  portByOrder: Map<string, string>;
  firstEventTick: {
    parcelOutput: number;
    receipt: number;
    whole: number;
    pick: number;
  };
  outputQueueDepth: number;
  outputQueueTrace: TracePoint[];
  receiptQueueDepth: number;
  receiptQueueTrace: TracePoint[];
  backlogDepth: number;
  backlogTrace: TracePoint[];
  outputCollectedOrders: Set<string>;
  openParcelGateWait: Map<string, WaitRecord>;
  openReceiptWait: Map<string, WaitRecord>;
  openReceiptApproachWait: Map<string, WaitRecord>;
  openWholeWait: Map<string, WaitRecord>;
  openWholeBufferWait: Map<string, WaitRecord>;
  waits: WaitRecord[];
  slotChanges: SlotChange[];
  portOps: PortServiceOp[];
  openPortOpsByKey: Map<string, PortServiceOp>;
  portCompletions: PortCompletion[];
  beltAdmitted: Map<string, number>;
  beltCompleted: Map<string, number>;
  beltCurrent: number;
  beltTrace: TracePoint[];
};

export function createRunKpiState(runId: string, checkpoint: CoordinatorCheckpoint): RunKpiState {
  return {
    runId,
    checkpoint,
    events: [],
    orders: new Map(),
    portByOrder: new Map(),
    firstEventTick: {
      parcelOutput: Infinity,
      receipt: Infinity,
      whole: Infinity,
      pick: Infinity,
    },
    outputQueueDepth: 0,
    outputQueueTrace: [],
    receiptQueueDepth: 0,
    receiptQueueTrace: [],
    backlogDepth: 0,
    backlogTrace: [],
    outputCollectedOrders: new Set(),
    openParcelGateWait: new Map(),
    openReceiptWait: new Map(),
    openReceiptApproachWait: new Map(),
    openWholeWait: new Map(),
    openWholeBufferWait: new Map(),
    waits: [],
    slotChanges: [],
    portOps: [],
    openPortOpsByKey: new Map(),
    portCompletions: [],
    beltAdmitted: new Map(),
    beltCompleted: new Map(),
    beltCurrent: 0,
    beltTrace: [],
  };
}

function unitsFromShipDelta(event: RawCoordinatorEvent): number | null {
  const delta = event.delta;
  if (!delta) return null;
  if (Array.isArray(delta.unit_ids) && delta.unit_ids.length > 0) {
    return delta.unit_ids.length;
  }
  const after = delta.after;
  if (!Array.isArray(after) || after.length === 0) return null;
  const shippedEntries = after.filter((c) => c.container?.owner_id === 'shipped');
  const target = shippedEntries.length > 0 ? shippedEntries : after;
  let sum = 0;
  let hasUnitsArray = false;
  for (const entry of target) {
    if (Array.isArray(entry.units)) {
      hasUnitsArray = true;
      sum += entry.units.length;
    }
  }
  return hasUnitsArray ? sum : null;
}

function portIdFromNode(nodeId: string | null | undefined): string | null {
  if (!nodeId) return null;
  const prefix = 'v3:service:';
  return nodeId.startsWith(prefix) ? nodeId.slice(prefix.length) : nodeId;
}

function recordSlotDelta(state: RunKpiState, event: RawCoordinatorEvent): void {
  const delta = event.delta;
  if (!delta) return;
  const afterBySlot = new Map<string, number>();
  for (const entry of delta.after ?? []) {
    const owner = entry.container?.owner_id;
    if (owner && owner.startsWith('v3:slot:')) {
      afterBySlot.set(owner, (afterBySlot.get(owner) ?? 0) + (entry.units?.length ?? 0));
    }
  }
  const touchedSlots = new Set<string>(afterBySlot.keys());
  for (const entry of delta.before ?? []) {
    const owner = entry.container?.owner_id;
    if (owner && owner.startsWith('v3:slot:')) {
      touchedSlots.add(owner);
    }
  }
  for (const slotId of touchedSlots) {
    state.slotChanges.push({
      tick: event.tick,
      slotId,
      units: afterBySlot.get(slotId) ?? 0,
    });
  }
}

function markFirstEvent(state: RunKpiState, key: keyof RunKpiState['firstEventTick'], tick: number): void {
  if (tick < state.firstEventTick[key]) state.firstEventTick[key] = tick;
}

function getOrCreateOrder(state: RunKpiState, orderId: string, orderKind: 'unit' | 'whole'): OrderState {
  let ord = state.orders.get(orderId);
  if (!ord) {
    ord = {
      id: orderId,
      kind: orderKind,
      arrivedTick: null,
      shippedTick: null,
      units: null,
      portId: state.portByOrder.get(orderId) ?? null,
    };
    state.orders.set(orderId, ord);
  }
  return ord;
}

function applyOrderArrived(state: RunKpiState, orderId: string, orderKind: 'unit' | 'whole', tick: number): void {
  const ord = getOrCreateOrder(state, orderId, orderKind);
  ord.arrivedTick = tick;
  state.backlogDepth++;
  state.backlogTrace.push({ tick, value: state.backlogDepth });
}

function applyOrderShipped(
  state: RunKpiState,
  orderId: string,
  orderKind: 'unit' | 'whole',
  workKind: WorkKind,
  event: RawCoordinatorEvent,
): void {
  const ord = getOrCreateOrder(state, orderId, orderKind);
  ord.shippedTick = event.tick;
  const units = unitsFromShipDelta(event);
  if (units !== null) ord.units = units;
  state.backlogDepth = Math.max(0, state.backlogDepth - 1);
  state.backlogTrace.push({ tick: event.tick, value: state.backlogDepth });
  state.portCompletions.push({
    tick: event.tick,
    portId: ord.portId ?? state.portByOrder.get(orderId) ?? 'unknown',
    workKind,
    units: units ?? 0,
  });
}

function openWait(
  state: RunKpiState,
  map: Map<string, WaitRecord>,
  kind: WaitKind,
  orderId: string,
  portId: string | null,
  reason: string,
  tick: number,
): void {
  const rec: WaitRecord = { kind, orderId, portId, reason, startTick: tick, endTick: null };
  map.set(orderId, rec);
  state.waits.push(rec);
}

function closeWait(map: Map<string, WaitRecord>, key: string, tick: number): void {
  const open = map.get(key);
  if (!open) return;
  open.endTick = tick;
  map.delete(key);
}

function applyWaitChanged(
  state: RunKpiState,
  map: Map<string, WaitRecord>,
  kind: WaitKind,
  orderId: string,
  reason: string | null,
  allowed: Set<string>,
  tick: number,
): void {
  const prev = map.get(orderId);
  if (prev && prev.reason !== reason) {
    closeWait(map, orderId, tick);
  }
  if (reason && allowed.has(reason) && !map.has(orderId)) {
    openWait(state, map, kind, orderId, state.portByOrder.get(orderId) ?? null, reason, tick);
  }
}

/** Feed one event into the reducer state (in seq / tick order). */
export function applyCoordinatorEvent(state: RunKpiState, event: RawCoordinatorEvent): RunKpiState {
  state.events.push(event);

  const kind = event.kind;
  const orderId = event.order_id;

  if (kind === 'unit_context_bound' && event.unit_context?.order_id && event.unit_context?.port_id) {
    state.portByOrder.set(event.unit_context.order_id, event.unit_context.port_id);
    const ord = state.orders.get(event.unit_context.order_id);
    if (ord) ord.portId = event.unit_context.port_id;
  }

  /* ---- Unit orders ---- */
  if (kind === 'order_arrived' && orderId) {
    applyOrderArrived(state, orderId, 'unit', event.tick);
  } else if (kind === 'shipped' && orderId) {
    markFirstEvent(state, 'parcelOutput', event.tick);
    applyOrderShipped(state, orderId, 'unit', 'unit_parcel', event);
  }

  /* ---- Whole-HU orders ---- */
  if (kind.startsWith('whole_')) {
    markFirstEvent(state, 'whole', event.tick);
  }
  if (kind === 'whole_arrived' && orderId) {
    applyOrderArrived(state, orderId, 'whole', event.tick);
  } else if (kind === 'whole_admitted' && orderId) {
    closeWait(state.openWholeWait, orderId, event.tick);
  } else if (kind === 'whole_shipped' && orderId) {
    applyOrderShipped(state, orderId, 'whole', 'whole_hu', event);
  } else if (kind === 'whole_wait_changed' && orderId) {
    applyWaitChanged(
      state,
      state.openWholeWait,
      'whole_wait',
      orderId,
      event.whole_order?.wait_reason ?? null,
      WHOLE_WAIT_REASONS,
      event.tick,
    );
  }

  /* ---- Receipts ---- */
  if (kind.startsWith('receipt_')) {
    markFirstEvent(state, 'receipt', event.tick);
  }
  if (kind === 'receipt_arrived' && orderId) {
    state.receiptQueueDepth++;
    state.receiptQueueTrace.push({ tick: event.tick, value: state.receiptQueueDepth });
  } else if (kind === 'receipt_admitted' && orderId) {
    state.receiptQueueDepth = Math.max(0, state.receiptQueueDepth - 1);
    state.receiptQueueTrace.push({ tick: event.tick, value: state.receiptQueueDepth });
    closeWait(state.openReceiptWait, orderId, event.tick);
  } else if (kind === 'receipt_credited' && orderId) {
    state.portCompletions.push({
      tick: event.tick,
      portId: state.portByOrder.get(orderId) ?? 'unknown',
      workKind: 'receipt',
      units: unitsFromShipDelta(event) ?? 0,
    });
  } else if (kind === 'receipt_wait_changed' && orderId) {
    applyWaitChanged(
      state,
      state.openReceiptWait,
      'receipt_wait',
      orderId,
      event.receipt?.wait_reason ?? null,
      RECEIPT_WAIT_REASONS,
      event.tick,
    );
  }

  /* ---- Parcel output queue ---- */
  if (kind === 'output_ready') {
    markFirstEvent(state, 'parcelOutput', event.tick);
    state.outputQueueDepth++;
    state.outputQueueTrace.push({ tick: event.tick, value: state.outputQueueDepth });
  } else if (kind === 'output_collected') {
    markFirstEvent(state, 'parcelOutput', event.tick);
    state.outputQueueDepth = Math.max(0, state.outputQueueDepth - 1);
    state.outputQueueTrace.push({ tick: event.tick, value: state.outputQueueDepth });
    if (orderId) state.outputCollectedOrders.add(orderId);
  }

  /* ---- Pick-face slot stock ---- */
  if (kind === 'picked' || kind === 'whole_picked') {
    markFirstEvent(state, 'pick', event.tick);
    recordSlotDelta(state, event);
  } else if (kind === 'receipt_putaway') {
    recordSlotDelta(state, event);
  }

  /* ---- Operations: port service & gate waits ---- */
  if (kind === 'operation_started' && event.operation) {
    const op = event.operation;
    if (op.kind === 'shipping_service' || op.kind === 'whole_service' || op.kind === 'receipt_service') {
      if (op.kind === 'shipping_service') markFirstEvent(state, 'parcelOutput', event.tick);
      if (op.kind === 'whole_service') markFirstEvent(state, 'whole', event.tick);
      if (op.kind === 'receipt_service') markFirstEvent(state, 'receipt', event.tick);
      const workKind: WorkKind =
        op.kind === 'shipping_service' ? 'unit_parcel' : op.kind === 'whole_service' ? 'whole_hu' : 'receipt';
      const pId = (orderId ? state.portByOrder.get(orderId) : null) ?? portIdFromNode(op.source_node) ?? 'unknown';
      if (orderId && !state.portByOrder.has(orderId)) state.portByOrder.set(orderId, pId);
      const rec: PortServiceOp = {
        portId: pId,
        workKind,
        startTick: event.tick,
        plannedEndTick: op.planned_end_tick,
        completedTick: null,
      };
      state.portOps.push(rec);
      if (event.actor_id) {
        state.openPortOpsByKey.set(`${event.actor_id}|${op.start_tick}`, rec);
      }
      if (orderId) {
        if (op.kind === 'shipping_service') closeWait(state.openParcelGateWait, orderId, event.tick);
        if (op.kind === 'receipt_service') {
          closeWait(state.openReceiptApproachWait, orderId, event.tick);
          closeWait(state.openReceiptWait, orderId, event.tick);
        }
        if (op.kind === 'whole_service') closeWait(state.openWholeWait, orderId, event.tick);
      }
    } else if (op.kind === 'whole_pick_buffer' && orderId) {
      closeWait(state.openWholeBufferWait, orderId, event.tick);
      closeWait(state.openWholeWait, orderId, event.tick);
    }
  } else if (kind === 'operation_completed' && event.operation) {
    const op = event.operation;
    if (event.actor_id) {
      const openOp = state.openPortOpsByKey.get(`${event.actor_id}|${op.start_tick}`);
      if (openOp) {
        openOp.completedTick = event.tick;
        state.openPortOpsByKey.delete(`${event.actor_id}|${op.start_tick}`);
      }
    }
    if (op.kind === 'carry' && orderId) {
      const boundPort = state.portByOrder.get(orderId) ?? null;
      const isPortCarry =
        state.outputCollectedOrders.has(orderId) ||
        (boundPort !== null && op.target_node.endsWith(':' + boundPort)) ||
        op.target_node.includes(':OUT_');
      if (isPortCarry) {
        markFirstEvent(state, 'parcelOutput', event.tick);
        openWait(
          state,
          state.openParcelGateWait,
          'parcel_gate',
          orderId,
          boundPort ?? portIdFromNode(op.target_node),
          'shipping_gate_wait',
          event.tick,
        );
      }
    } else if (op.kind === 'receipt_approach' && orderId) {
      markFirstEvent(state, 'receipt', event.tick);
      openWait(
        state,
        state.openReceiptApproachWait,
        'receipt_approach_gate',
        orderId,
        state.portByOrder.get(orderId) ?? portIdFromNode(op.target_node),
        'receipt_gate_wait',
        event.tick,
      );
    } else if (op.kind === 'whole_place_buffer' && orderId) {
      markFirstEvent(state, 'whole', event.tick);
      openWait(
        state,
        state.openWholeBufferWait,
        'whole_buffer',
        orderId,
        state.portByOrder.get(orderId) ?? null,
        'whole_buffer_wait',
        event.tick,
      );
    }
  }

  /* ---- Belt carriers ---- */
  const beltEv = event.belt_event;
  if (beltEv) {
    if (beltEv.kind === 'admitted' && !state.beltAdmitted.has(beltEv.job_id)) {
      state.beltAdmitted.set(beltEv.job_id, event.tick);
      state.beltCurrent++;
      state.beltTrace.push({ tick: event.tick, value: state.beltCurrent });
    } else if (
      beltEv.kind === 'completed' &&
      state.beltAdmitted.has(beltEv.job_id) &&
      !state.beltCompleted.has(beltEv.job_id)
    ) {
      state.beltCompleted.set(beltEv.job_id, event.tick);
      state.beltCurrent = Math.max(0, state.beltCurrent - 1);
      state.beltTrace.push({ tick: event.tick, value: state.beltCurrent });
    }
  }

  return state;
}

/** Pure helper: reduce all events with tick <= upToTick into a fresh RunKpiState. */
export function reduceEvents(
  runId: string,
  checkpoint: CoordinatorCheckpoint,
  events: readonly RawCoordinatorEvent[],
  upToTick?: number | null,
): RunKpiState {
  const state = createRunKpiState(runId, checkpoint);
  const cutoff = typeof upToTick === 'number' && Number.isFinite(upToTick) ? upToTick : Infinity;
  for (const ev of events) {
    if (ev.tick <= cutoff) {
      applyCoordinatorEvent(state, ev);
    }
  }
  return state;
}

/* ---------- Summary, KPIs, Alerts, Intervals ---------- */

export type CycleSummary = {
  samples: number;
  meanTicks: Rational | null;
  p95Ticks: Rational | null;
  meanMin: number | null;
  p95Min: number | null;
  reasonIfNull: string | null;
};

export type RoleUtilRow = {
  role: string;
  label: string;
  rosterCount: number;
  workSec: number;
  rosterFraction: number | null;
  effectiveRoleFraction: Rational | null;
  effectiveRoleValue: number | null;
  effectiveRoleReason?: string | null;
};

export type PortOccupancyRow = {
  portId: string;
  workKind: string;
  cargoClass: string | null;
  openTicks: number;
  serviceTicks: number;
  reservationTicks: number;
  serviceFraction: Rational | null;
  reservationFraction: Rational | null;
  completedJobs: number;
  completedUnits: number;
  source: 'status' | 'events';
};

export type BeltSummary = {
  admittedCarrierTicks: number;
  meanAdmittedCarriers: Rational | null;
  currentAdmittedCarriers: number;
  peakAdmittedCarriers: number;
  stoppedCarrierTicks: number | null;
  meanStoppedCarriers: Rational | null;
  stoppedScope: string | null;
  unavailableNotes: string[];
};

export type IntervalRow = {
  startSec: number;
  endSec: number;
  arrived: number;
  shipped: number;
  shippedPerHour: number | null;
  cycleMeanMin: number | null;
};

export type AlertEpisode = {
  group: 'constraint' | 'gate' | 'backlog' | 'slot';
  subtype: string;
  title: string;
  startTick: number;
  endTick: number;
  startHms: string;
  endHms: string;
  ongoing: boolean;
  measuredValue: number;
  measuredText: string;
  thresholdText: string;
  detail: string;
};

export type AlertCheckStatus = {
  key: string;
  label: string;
  evaluable: boolean;
  reason: string | null;
  episodeCount: number;
};

export type AlertGroupSummary = {
  group: 'constraint' | 'gate' | 'backlog' | 'slot';
  title: string;
  caveat: string | null;
  checks: AlertCheckStatus[];
  episodes: AlertEpisode[];
};

export type RunKpiReport = {
  runId: string;
  horizonTick: number;
  horizonSec: number;
  horizonHms: string;
  businessCompleteTick: number | null;
  hasStatus: boolean;
  hasMatchingStatusMetrics: boolean;
  thresholds: KpiThresholds;
  orders: {
    arrived: number;
    shipped: number;
    backlog: number;
    arrivedPerHour: number | null;
    shippedPerHour: number | null;
    completedUnits: number;
    unitArrived: number;
    unitShipped: number;
    unitCompletedUnits: number;
    wholeArrived: number;
    wholeShipped: number;
    wholeCompletedUnits: number;
  };
  cycle: CycleSummary;
  unitCycle: CycleSummary;
  roles: RoleUtilRow[];
  ports: PortOccupancyRow[];
  belt: BeltSummary;
  materialsExhausted: { ownerId: string; kind: string; zeroTicks: number; zeroSec: number }[];
  intervals: {
    bucketSec: number;
    rows: IntervalRow[];
  };
  alerts: {
    totalEpisodes: number;
    groups: AlertGroupSummary[];
    episodes: AlertEpisode[];
  };
};

export function computeCycleSummary(cycleTicks: readonly number[]): CycleSummary {
  const n = cycleTicks.length;
  if (n === 0) {
    return {
      samples: 0,
      meanTicks: null,
      p95Ticks: null,
      meanMin: null,
      p95Min: null,
      reasonIfNull: 'нет отгруженных заказов с известным временем поступления',
    };
  }
  const ordered = [...cycleTicks].sort((a, b) => a - b);
  const sum = ordered.reduce((acc, v) => acc + v, 0);
  const meanTicks = reduceFraction(sum, n)!;
  // Exact linear interpolation at index 0.95 * (n - 1) = 19 * (n - 1) / 20, matching coordinator_metrics_values.py.
  const scaledIdx = 19 * (n - 1);
  const lower = Math.floor(scaledIdx / 20);
  const rem = scaledIdx - lower * 20;
  const upper = Math.min(lower + 1, n - 1);
  const p95Num = ordered[lower] * 20 + rem * (ordered[upper] - ordered[lower]);
  const p95Ticks = reduceFraction(p95Num, 20)!;
  return {
    samples: n,
    meanTicks,
    p95Ticks,
    meanMin: rationalValue(meanTicks)! / (60 * TICKS_PER_S),
    p95Min: rationalValue(p95Ticks)! / (60 * TICKS_PER_S),
    reasonIfNull: null,
  };
}

function extractSeriesEpisodes(
  trace: readonly TracePoint[],
  horizonTick: number,
  isTriggered: (v: number) => boolean,
  pickExtremum: (a: number, b: number) => number,
): { startTick: number; endTick: number; extremum: number; ongoing: boolean }[] {
  const settled: TracePoint[] = [];
  for (const pt of trace) {
    if (pt.tick > horizonTick) continue;
    if (settled.length > 0 && settled[settled.length - 1].tick === pt.tick) {
      settled[settled.length - 1] = pt;
    } else {
      settled.push(pt);
    }
  }
  const episodes: { startTick: number; endTick: number; extremum: number; ongoing: boolean }[] = [];
  let active: { startTick: number; extremum: number } | null = null;
  for (const pt of settled) {
    if (isTriggered(pt.value)) {
      if (!active) {
        active = { startTick: pt.tick, extremum: pt.value };
      } else {
        active.extremum = pickExtremum(active.extremum, pt.value);
      }
    } else if (active) {
      episodes.push({ startTick: active.startTick, endTick: pt.tick, extremum: active.extremum, ongoing: false });
      active = null;
    }
  }
  if (active) {
    episodes.push({ startTick: active.startTick, endTick: horizonTick, extremum: active.extremum, ongoing: true });
  }
  return episodes;
}

function extractSlotEpisodes(
  changes: readonly SlotChange[],
  minSlotUnits: number,
  horizonTick: number,
): { slotId: string; startTick: number; endTick: number; minUnits: number; ongoing: boolean }[] {
  const bySlot = new Map<string, TracePoint[]>();
  for (const ch of changes) {
    if (ch.tick > horizonTick) continue;
    const list = bySlot.get(ch.slotId) ?? [];
    list.push({ tick: ch.tick, value: ch.units });
    bySlot.set(ch.slotId, list);
  }
  const out: { slotId: string; startTick: number; endTick: number; minUnits: number; ongoing: boolean }[] = [];
  for (const [slotId, pts] of [...bySlot.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    for (const ep of extractSeriesEpisodes(pts, horizonTick, (v) => v <= minSlotUnits, Math.min)) {
      out.push({ slotId, startTick: ep.startTick, endTick: ep.endTick, minUnits: ep.extremum, ongoing: ep.ongoing });
    }
  }
  return out.sort((a, b) => a.startTick - b.startTick || a.slotId.localeCompare(b.slotId));
}

function pushThresholdEpisodes(
  target: AlertEpisode[],
  trace: readonly TracePoint[],
  threshold: number,
  horizonTick: number,
  meta: {
    group: AlertEpisode['group'];
    subtype: string;
    title: string;
    unit: string;
    detail: string;
  },
): number {
  const eps = extractSeriesEpisodes(trace, horizonTick, (v) => v >= threshold, Math.max);
  for (const ep of eps) {
    target.push({
      group: meta.group,
      subtype: meta.subtype,
      title: meta.title,
      startTick: ep.startTick,
      endTick: ep.endTick,
      startHms: formatTickHms(ep.startTick),
      endHms: formatTickHms(ep.endTick),
      ongoing: ep.ongoing,
      measuredValue: ep.extremum,
      measuredText: `пик ${ep.extremum} ${meta.unit}`,
      thresholdText: `≥ ${threshold} ${meta.unit} (порог пользователя)`,
      detail: meta.detail,
    });
  }
  return eps.length;
}

function hasOverlappingWait(
  waits: readonly WaitRecord[],
  primaryKind: WaitKind,
  orderId: string,
  startTick: number,
  endTick: number,
  horizonTick: number,
): boolean {
  for (const p of waits) {
    if (p.kind !== primaryKind || p.orderId !== orderId || p.startTick > horizonTick) continue;
    const pEnd = p.endTick !== null && p.endTick <= horizonTick ? p.endTick : horizonTick;
    if (p.startTick < endTick && pEnd > startTick) return true;
  }
  return false;
}

function pushWaitEpisodes(
  target: AlertEpisode[],
  waits: readonly WaitRecord[],
  horizonTick: number,
  maxGateWaitSec: number,
  kinds: readonly WaitKind[],
  meta: {
    subtype: (w: WaitRecord) => string;
    title: string;
    detail: (w: WaitRecord) => string;
    suppressFallback?: { fallback: WaitKind; primary: WaitKind };
  },
): number {
  let count = 0;
  for (const w of waits) {
    if (!kinds.includes(w.kind) || w.startTick > horizonTick) continue;
    const endTick = w.endTick !== null && w.endTick <= horizonTick ? w.endTick : horizonTick;
    if (
      meta.suppressFallback &&
      w.kind === meta.suppressFallback.fallback &&
      hasOverlappingWait(waits, meta.suppressFallback.primary, w.orderId, w.startTick, endTick, horizonTick)
    ) {
      continue;
    }
    const durSec = (endTick - w.startTick) / TICKS_PER_S;
    if (durSec > maxGateWaitSec) {
      count++;
      target.push({
        group: 'gate',
        subtype: meta.subtype(w),
        title: meta.title,
        startTick: w.startTick,
        endTick,
        startHms: formatTickHms(w.startTick),
        endHms: formatTickHms(endTick),
        ongoing: w.endTick === null || w.endTick > horizonTick,
        measuredValue: durSec,
        measuredText: `${durSec.toFixed(1)} с`,
        thresholdText: `> ${maxGateWaitSec} с (порог пользователя)`,
        detail: meta.detail(w),
      });
    }
  }
  return count;
}

const WAIT_REASON_RU: Record<string, string> = {
  shipping_gate_wait: 'ожидание ворот отгрузки посылок',
  receipt_gate_wait: 'ожидание ворот приёмки после подъезда',
  whole_buffer_wait: 'ожидание в буфере отгрузки целых ГЕ',
  port_busy: 'ворота заняты (port_busy)',
  buffer_busy: 'буфер занят (buffer_busy)',
  service_window: 'вне окна работы ворот (service_window)',
  slot_busy: 'ячейка занята (slot_busy)',
  receiver_busy: 'приёмщик занят (receiver_busy)',
  shipped_capacity: 'лимит ёмкости отгрузки (shipped_capacity)',
  shipper_busy: 'отгрузчик занят (shipper_busy)',
};

const VIOLATION_RU: Record<string, string> = {
  RESTORATION_DEADLINE_MISSED: 'Нарушен дедлайн возврата сотрудника на основную роль',
  PRIMARY_BREAK_NOT_CLEAN: 'Перерыв начат при незавершённой задаче',
};

const WORK_KIND_RU: Record<string, string> = {
  unit_parcel: 'Посылки (unit)',
  whole_hu: 'Целые ГЕ (whole-HU)',
  receipt: 'Приёмка (receipt)',
};

export function workKindLabel(kind: string): string {
  return WORK_KIND_RU[kind] ?? kind;
}

export function roleFromActorId(actorId: string): string {
  return ROLE_BY_PREFIX[actorId[0]] ?? 'other';
}

export type ComputeRunKpisOptions = {
  status?: CoordinatorStatus | null;
  thresholds?: Partial<KpiThresholds> | null;
  bucketSec?: number;
  upToTick?: number | null;
};

/** Summarize an incrementally reduced RunKpiState into KPIs, alerts, and interval series. */
export function summarizeRunKpis(
  state: RunKpiState,
  horizonTick: number,
  options: ComputeRunKpisOptions = {},
): RunKpiReport {
  const status = options.status ?? null;
  const thresholds = normalizeThresholds(options.thresholds);
  const bucketSec = options.bucketSec && options.bucketSec > 0 ? options.bucketSec : 900;
  const H = Math.max(0, Math.round(horizonTick));
  const horizonSec = H / TICKS_PER_S;
  const horizonHours = horizonSec / 3600;
  const backendHorizon = status?.metrics?.at_horizon ?? null;
  const statusMatchesHorizon =
    backendHorizon !== null && (backendHorizon.tick === undefined || backendHorizon.tick === H);

  /* ---- Orders & cycle (strictly filtered to <= H) ---- */
  const allOrders = [...state.orders.values()];
  let unitArrived = 0;
  let unitShipped = 0;
  let unitCompletedUnits = 0;
  let wholeArrived = 0;
  let wholeShipped = 0;
  let wholeCompletedUnits = 0;
  const unitCycles: number[] = [];
  const allCycles: number[] = [];

  for (const o of allOrders) {
    const arrivedIn = o.arrivedTick !== null && o.arrivedTick <= H;
    const shippedIn = o.shippedTick !== null && o.shippedTick <= H;
    if (arrivedIn) {
      if (o.kind === 'unit') unitArrived++;
      else wholeArrived++;
    }
    if (shippedIn) {
      if (o.kind === 'unit') {
        unitShipped++;
        unitCompletedUnits += o.units ?? 0;
      } else {
        wholeShipped++;
        wholeCompletedUnits += o.units ?? 0;
      }
      if (o.arrivedTick !== null) {
        const dt = o.shippedTick! - o.arrivedTick;
        if (dt >= 0) {
          allCycles.push(dt);
          if (o.kind === 'unit') unitCycles.push(dt);
        }
      }
    }
  }
  const arrivedTotal = unitArrived + wholeArrived;
  const shippedTotal = unitShipped + wholeShipped;
  const backlogTotal = Math.max(0, arrivedTotal - shippedTotal);
  const completedUnitsTotal = unitCompletedUnits + wholeCompletedUnits;
  const cycle = computeCycleSummary(allCycles);
  const unitCycle = computeCycleSummary(unitCycles);

  /* ---- Utilisation by role (roster from recordFromRun + backend effective role) ---- */
  const slicedRun: CoordinatorRunData = {
    run_id: state.runId,
    horizon_tick: H,
    events: state.events.filter((e) => e.tick <= H),
    checkpoint: state.checkpoint,
  };
  const shiftRec = recordFromRun(slicedRun);

  const roleSet = new Set<string>();
  for (const s of shiftRec.staff) if (s.role !== 'transition') roleSet.add(s.role);
  for (const w of shiftRec.work) if (w.role !== 'transition') roleSet.add(w.role);
  const effectiveMap = statusMatchesHorizon ? backendHorizon?.labor?.role_paid_fraction ?? null : null;
  if (effectiveMap) {
    for (const bk of Object.keys(effectiveMap)) {
      if (bk === 'transition') continue;
      roleSet.add(BACKEND_TO_FRONT_ROLE[bk] ?? bk);
    }
  }
  const canonicalOrder = ['picker', 'packer', 'receiver', 'shipper', 'forklift_driver'];
  const rolesOrdered = [...roleSet].sort((a, b) => {
    const ia = canonicalOrder.indexOf(a);
    const ib = canonicalOrder.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });

  const effectiveNullReason = (backendKey: string): string => {
    if (!status) return 'ответ status не загружен';
    if (!statusMatchesHorizon) return 'status.metrics.at_horizon отсутствует или не совпадает с окном';
    if (!effectiveMap || !(backendKey in effectiveMap)) return 'нет данных роли в status.metrics';
    return 'знаменатель равен 0 в status.metrics';
  };

  const roles: RoleUtilRow[] = rolesOrdered.map((role) => {
    const actors = new Set([
      ...shiftRec.staff.filter((x) => x.role === role && x.actor).map((x) => x.actor),
      ...shiftRec.work.filter((x) => x.role === role && x.actor).map((x) => x.actor),
    ]);
    const rosterCount = actors.size;
    const workSec = mergedRoleWork(shiftRec.work, role, 0, horizonSec);
    const rosterFraction = rosterCount > 0 && horizonSec > 0 ? workSec / (rosterCount * horizonSec) : null;
    const backendKey = FRONT_TO_BACKEND_ROLE[role] ?? role;
    const effFrac = effectiveMap && backendKey in effectiveMap ? effectiveMap[backendKey] ?? null : null;
    const effVal = rationalValue(effFrac);
    return {
      role,
      label: ROLE_RU[role] ?? role,
      rosterCount,
      workSec,
      rosterFraction,
      effectiveRoleFraction: effFrac,
      effectiveRoleValue: effVal,
      effectiveRoleReason: effVal === null ? effectiveNullReason(backendKey) : null,
    };
  });

  const transitionWorkSec = mergedRoleWork(shiftRec.work, 'transition', 0, horizonSec);
  if ((effectiveMap && effectiveMap.transition) || transitionWorkSec > 0) {
    const transFrac = effectiveMap?.transition ?? null;
    const transVal = rationalValue(transFrac);
    const backendTransTicks = statusMatchesHorizon ? backendHorizon?.labor?.paid_ticks_by_effective_role?.transition : undefined;
    roles.push({
      role: 'transition',
      label: ROLE_RU.transition,
      rosterCount: 0,
      workSec: backendTransTicks !== undefined ? backendTransTicks / TICKS_PER_S : transitionWorkSec,
      rosterFraction: null,
      effectiveRoleFraction: transFrac,
      effectiveRoleValue: transVal,
      effectiveRoleReason: transVal === null ? effectiveNullReason('transition') : null,
    });
  }

  /* ---- Ports / gates occupancy (filtered to <= H) ---- */
  type EventPortAgg = {
    portId: string;
    workKind: WorkKind;
    serviceTicks: number;
    completedJobs: number;
    completedUnits: number;
  };
  const eventPortAgg = new Map<string, EventPortAgg>();
  const getEventPortRow = (portId: string, workKind: WorkKind): EventPortAgg => {
    const key = `${portId}|${workKind}`;
    let row = eventPortAgg.get(key);
    if (!row) {
      row = { portId, workKind, serviceTicks: 0, completedJobs: 0, completedUnits: 0 };
      eventPortAgg.set(key, row);
    }
    return row;
  };

  for (const op of state.portOps) {
    if (op.startTick >= H) continue;
    const end = Math.min(H, op.completedTick ?? op.plannedEndTick);
    getEventPortRow(op.portId, op.workKind).serviceTicks += Math.max(0, end - op.startTick);
  }
  for (const pc of state.portCompletions) {
    if (pc.tick > H) continue;
    const row = getEventPortRow(pc.portId, pc.workKind);
    row.completedJobs++;
    row.completedUnits += pc.units;
  }

  let ports: PortOccupancyRow[];
  if (statusMatchesHorizon && Array.isArray(backendHorizon?.ports) && backendHorizon.ports.length > 0) {
    ports = backendHorizon.ports.map((p) => ({
      portId: p.port_id,
      workKind: p.work_kind,
      cargoClass: p.cargo_class ?? null,
      openTicks: p.open_ticks,
      serviceTicks: p.service_ticks,
      reservationTicks: p.reservation_ticks,
      serviceFraction: p.service_fraction,
      reservationFraction: p.reservation_fraction,
      completedJobs: p.completed_jobs,
      completedUnits: p.completed_units,
      source: 'status',
    }));
  } else {
    ports = [...eventPortAgg.values()]
      .sort((a, b) => a.portId.localeCompare(b.portId) || a.workKind.localeCompare(b.workKind))
      .map((p) => ({
        portId: p.portId,
        workKind: p.workKind,
        cargoClass: null,
        openTicks: H,
        serviceTicks: p.serviceTicks,
        reservationTicks: p.workKind === 'whole_hu' ? 0 : p.serviceTicks,
        serviceFraction: H > 0 ? reduceFraction(p.serviceTicks, H) : null,
        reservationFraction: p.workKind === 'whole_hu' ? null : H > 0 ? reduceFraction(p.serviceTicks, H) : null,
        completedJobs: p.completedJobs,
        completedUnits: p.completedUnits,
        source: 'events',
      }));
  }

  /* ---- Belt load (filtered to <= H) ---- */
  let admittedCarrierTicks = 0;
  let currentAdmittedCarriers = 0;
  for (const [jobId, admitTick] of state.beltAdmitted.entries()) {
    if (admitTick > H) continue;
    const compTick = state.beltCompleted.get(jobId);
    const end = compTick !== undefined && compTick <= H ? compTick : H;
    if (compTick === undefined || compTick > H) currentAdmittedCarriers++;
    admittedCarrierTicks += Math.max(0, end - admitTick);
  }
  let peakAdmittedCarriers = 0;
  for (const pt of state.beltTrace) {
    if (pt.tick > H) continue;
    if (pt.value > peakAdmittedCarriers) peakAdmittedCarriers = pt.value;
  }

  const backendBelt = statusMatchesHorizon ? backendHorizon?.observed?.belt ?? null : null;
  const unavailableNotes: string[] = [];
  if (backendBelt?.physical_cell_occupancy_integral && !backendBelt.physical_cell_occupancy_integral.available) {
    unavailableNotes.push(
      `Занятость физических ячеек ленты недоступна в V3 (${backendBelt.physical_cell_occupancy_integral.reason ?? 'нет журнала пересечений'})`,
    );
  }
  if (backendBelt?.blockage_by_cause && !backendBelt.blockage_by_cause.available) {
    unavailableNotes.push(
      `Разбивка блокировок ленты по причинам недоступна в V3 (${backendBelt.blockage_by_cause.reason ?? 'счётчик не классифицирует причины'})`,
    );
  }
  const belt: BeltSummary = {
    admittedCarrierTicks: backendBelt ? backendBelt.admitted_carrier_ticks : admittedCarrierTicks,
    meanAdmittedCarriers: backendBelt
      ? backendBelt.mean_admitted_carriers
      : H > 0
        ? reduceFraction(admittedCarrierTicks, H)
        : null,
    currentAdmittedCarriers: backendBelt ? backendBelt.current_admitted_carriers : currentAdmittedCarriers,
    peakAdmittedCarriers,
    stoppedCarrierTicks: backendBelt ? backendBelt.stopped_carrier_ticks : null,
    meanStoppedCarriers: backendBelt ? backendBelt.mean_stopped_carriers : null,
    stoppedScope: backendBelt?.stopped_scope ?? null,
    unavailableNotes,
  };

  /* ---- Material pool zero-empty-unbound observations ---- */
  const materialsExhausted = (statusMatchesHorizon ? backendHorizon?.observed?.materials ?? [] : [])
    .filter((m) => m.kind === 'material' && m.zero_empty_unbound_ticks > 0)
    .map((m) => ({
      ownerId: m.owner_id,
      kind: m.kind,
      zeroTicks: m.zero_empty_unbound_ticks,
      zeroSec: m.zero_empty_unbound_ticks / TICKS_PER_S,
    }));

  /* ---- Interval series (exact integer tick bucketing, tick <= H) ---- */
  const bucketTicks = Math.max(1, Math.round(bucketSec * TICKS_PER_S));
  const bucketCount = H > 0 ? Math.ceil(H / bucketTicks) : 1;
  const bucketAtTick = (tick: number | null) =>
    tick === null || tick < 0 || tick > H ? -1 : Math.min(bucketCount - 1, Math.floor(tick / bucketTicks));

  const arrivedB = Array<number>(bucketCount).fill(0);
  const shippedB = Array<number>(bucketCount).fill(0);
  const cycleSumB = Array<number>(bucketCount).fill(0);
  const cycleNB = Array<number>(bucketCount).fill(0);

  for (const o of allOrders) {
    const ai = bucketAtTick(o.arrivedTick);
    if (ai >= 0) arrivedB[ai]++;
    const si = bucketAtTick(o.shippedTick);
    if (si >= 0) {
      shippedB[si]++;
      if (o.arrivedTick !== null) {
        const dt = o.shippedTick! - o.arrivedTick;
        if (dt >= 0) {
          cycleSumB[si] += dt / (60 * TICKS_PER_S);
          cycleNB[si]++;
        }
      }
    }
  }

  const intervalRows: IntervalRow[] = Array.from({ length: bucketCount }, (_, i) => {
    const startSec = i * bucketSec;
    const endSec = Math.min(horizonSec, startSec + bucketSec);
    const durH = Math.max(0, endSec - startSec) / 3600;
    return {
      startSec,
      endSec,
      arrived: arrivedB[i],
      shipped: shippedB[i],
      shippedPerHour: durH > 0 ? shippedB[i] / durH : null,
      cycleMeanMin: cycleNB[i] > 0 ? cycleSumB[i] / cycleNB[i] : null,
    };
  });

  /* ---- Alerts ---- */
  // 0. Exact backend constraint violations
  const constraintEpisodes: AlertEpisode[] = [];
  const constraintChecks: AlertCheckStatus[] = [];
  if (!status) {
    constraintChecks.push({
      key: 'constraint_violations',
      label: 'Нарушения ограничений расчёта (constraint_violations)',
      evaluable: false,
      reason: 'нет ответа status от API прогона',
      episodeCount: 0,
    });
  } else {
    const violations = status.constraint_violations ?? [];
    for (const v of violations) {
      if (v.tick > H) continue;
      const t = formatTickHms(v.tick);
      const actorRole = ROLE_RU[roleFromActorId(v.actor_id)] ?? roleFromActorId(v.actor_id);
      constraintEpisodes.push({
        group: 'constraint',
        subtype: v.reason,
        title: VIOLATION_RU[v.reason] ?? v.reason,
        startTick: v.tick,
        endTick: v.tick,
        startHms: t,
        endHms: t,
        ongoing: false,
        measuredValue: 1,
        measuredText: `${v.actor_id} · ${v.reason}`,
        thresholdText: 'жёсткое ограничение V3 (0 допустимо)',
        detail: v.intent_id
          ? `Сотрудник ${v.actor_id} (${actorRole}), намерение ${v.intent_id}`
          : `Сотрудник ${v.actor_id} (${actorRole})`,
      });
    }
    constraintChecks.push({
      key: 'constraint_violations',
      label: 'Нарушения ограничений расчёта (constraint_violations)',
      evaluable: true,
      reason: null,
      episodeCount: constraintEpisodes.length,
    });
  }

  // 1. Gate & output queue alerts
  const gateEpisodes: AlertEpisode[] = [];
  const gateChecks: AlertCheckStatus[] = [];

  // 1a. Parcel output queue & shipping gate wait
  if (state.firstEventTick.parcelOutput > H) {
    gateChecks.push({
      key: 'parcel_output',
      label: 'Очередь выдачи и ворота отгрузки посылок',
      evaluable: false,
      reason: 'в этом прогоне нет событий выдачи и отгрузки посылок',
      episodeCount: 0,
    });
  } else {
    const parcelCount =
      pushThresholdEpisodes(gateEpisodes, state.outputQueueTrace, thresholds.maxQueue, H, {
        group: 'gate',
        subtype: 'output_queue',
        title: 'Очередь посылок на выдаче конвейера',
        unit: 'шт.',
        detail: 'output_ready − output_collected',
      }) +
      pushWaitEpisodes(gateEpisodes, state.waits, H, thresholds.maxGateWaitSec, ['parcel_gate'], {
        subtype: () => 'parcel_gate_wait',
        title: 'Ожидание на воротах отгрузки посылок',
        detail: (w) => `Заказ ${w.orderId}${w.portId ? ` · ворота ${w.portId}` : ''}`,
      });
    gateChecks.push({
      key: 'parcel_output',
      label: 'Очередь выдачи и ворота отгрузки посылок',
      evaluable: true,
      reason: null,
      episodeCount: parcelCount,
    });
  }

  // 1b. Receipt queue & gate wait
  if (state.firstEventTick.receipt > H) {
    gateChecks.push({
      key: 'receipt_gate',
      label: 'Очередь и ворота приёмки',
      evaluable: false,
      reason: 'в этом прогоне нет событий приёмки',
      episodeCount: 0,
    });
  } else {
    const recCount =
      pushThresholdEpisodes(gateEpisodes, state.receiptQueueTrace, thresholds.maxQueue, H, {
        group: 'gate',
        subtype: 'receipt_queue',
        title: 'Очередь непринятых поставок на приёмке',
        unit: 'шт.',
        detail: 'receipt_arrived − receipt_admitted',
      }) +
      pushWaitEpisodes(
        gateEpisodes,
        state.waits,
        H,
        thresholds.maxGateWaitSec,
        ['receipt_wait', 'receipt_approach_gate'],
        {
          subtype: (w) => w.kind,
          title: 'Ожидание на воротах приёмки',
          detail: (w) => `Поставка ${w.orderId} · ${WAIT_REASON_RU[w.reason] ?? w.reason}`,
          suppressFallback: { fallback: 'receipt_approach_gate', primary: 'receipt_wait' },
        },
      );
    gateChecks.push({
      key: 'receipt_gate',
      label: 'Очередь и ворота приёмки',
      evaluable: true,
      reason: null,
      episodeCount: recCount,
    });
  }

  // 1c. Whole-HU gate & buffer wait
  if (state.firstEventTick.whole > H) {
    gateChecks.push({
      key: 'whole_gate',
      label: 'Ворота и буфер отгрузки целых ГЕ (whole-HU)',
      evaluable: false,
      reason: 'в этом прогоне нет событий отгрузки целых ГЕ',
      episodeCount: 0,
    });
  } else {
    const wholeCount = pushWaitEpisodes(
      gateEpisodes,
      state.waits,
      H,
      thresholds.maxGateWaitSec,
      ['whole_wait', 'whole_buffer'],
      {
        subtype: (w) => w.kind,
        title: 'Ожидание на отгрузке целой ГЕ',
        detail: (w) => `Заказ ${w.orderId} · ${WAIT_REASON_RU[w.reason] ?? w.reason}`,
        suppressFallback: { fallback: 'whole_buffer', primary: 'whole_wait' },
      },
    );
    gateChecks.push({
      key: 'whole_gate',
      label: 'Ворота и буфер отгрузки целых ГЕ (whole-HU)',
      evaluable: true,
      reason: null,
      episodeCount: wholeCount,
    });
  }
  gateEpisodes.sort((a, b) => a.startTick - b.startTick || a.endTick - b.endTick);

  // 2. Backlog (WIP) and optional user targets
  const backlogEpisodes: AlertEpisode[] = [];
  const backlogChecks: AlertCheckStatus[] = [];

  if (arrivedTotal === 0) {
    backlogChecks.push({
      key: 'wip_backlog',
      label: 'Незавершённые заказы в работе (backlog)',
      evaluable: false,
      reason: 'в этом прогоне нет событий поступления заказов',
      episodeCount: 0,
    });
  } else {
    const backlogCount = pushThresholdEpisodes(backlogEpisodes, state.backlogTrace, thresholds.maxBacklog, H, {
      group: 'backlog',
      subtype: 'wip_backlog',
      title: 'Накопление незавершённых заказов (backlog)',
      unit: 'зак.',
      detail: 'arrived(t) − shipped(t)',
    });
    backlogChecks.push({
      key: 'wip_backlog',
      label: 'Незавершённые заказы в работе (backlog)',
      evaluable: true,
      reason: null,
      episodeCount: backlogCount,
    });
  }

  const shippedPerHour = horizonHours > 0 ? shippedTotal / horizonHours : null;
  if (thresholds.targetOrdersPerHour === null) {
    backlogChecks.push({
      key: 'target_orders_per_hour',
      label: 'Пользовательская цель по темпу отгрузки (зак./ч)',
      evaluable: false,
      reason: 'выключено — задайте цель в порогах',
      episodeCount: 0,
    });
  } else if (shippedPerHour === null) {
    backlogChecks.push({
      key: 'target_orders_per_hour',
      label: 'Пользовательская цель по темпу отгрузки (зак./ч)',
      evaluable: false,
      reason: 'нулевая длительность окна наблюдения',
      episodeCount: 0,
    });
  } else {
    let rateHits = 0;
    if (shippedPerHour < thresholds.targetOrdersPerHour) {
      rateHits = 1;
      backlogEpisodes.push({
        group: 'backlog',
        subtype: 'target_orders_per_hour',
        title: 'Темп отгрузки ниже пользовательской цели',
        startTick: 0,
        endTick: H,
        startHms: formatTickHms(0),
        endHms: formatTickHms(H),
        ongoing: false,
        measuredValue: shippedPerHour,
        measuredText: `${shippedPerHour.toFixed(1)} зак./ч`,
        thresholdText: `≥ ${thresholds.targetOrdersPerHour} зак./ч (цель пользователя)`,
        detail: `Отгружено ${shippedTotal} зак. за ${formatTickHms(H)}`,
      });
    }
    backlogChecks.push({
      key: 'target_orders_per_hour',
      label: 'Пользовательская цель по темпу отгрузки (зак./ч)',
      evaluable: true,
      reason: null,
      episodeCount: rateHits,
    });
  }

  if (thresholds.targetCycleMin === null) {
    backlogChecks.push({
      key: 'target_cycle_min',
      label: 'Пользовательский порог времени цикла заказа (мин)',
      evaluable: false,
      reason: 'выключено — задайте порог цикла в настройках',
      episodeCount: 0,
    });
  } else if (allCycles.length === 0) {
    backlogChecks.push({
      key: 'target_cycle_min',
      label: 'Пользовательский порог времени цикла заказа (мин)',
      evaluable: false,
      reason: 'нет отгруженных заказов для оценки цикла',
      episodeCount: 0,
    });
  } else {
    let cycleHits = 0;
    for (const o of allOrders) {
      if (o.arrivedTick === null || o.shippedTick === null || o.shippedTick > H) continue;
      const cMin = (o.shippedTick - o.arrivedTick) / (60 * TICKS_PER_S);
      if (cMin > thresholds.targetCycleMin) {
        cycleHits++;
        backlogEpisodes.push({
          group: 'backlog',
          subtype: 'target_cycle_min',
          title: 'Превышен пользовательский порог цикла заказа',
          startTick: o.arrivedTick,
          endTick: o.shippedTick,
          startHms: formatTickHms(o.arrivedTick),
          endHms: formatTickHms(o.shippedTick),
          ongoing: false,
          measuredValue: cMin,
          measuredText: `${cMin.toFixed(2)} мин`,
          thresholdText: `≤ ${thresholds.targetCycleMin} мин (порог пользователя)`,
          detail: `Заказ ${o.id}`,
        });
      }
    }
    backlogChecks.push({
      key: 'target_cycle_min',
      label: 'Пользовательский порог времени цикла заказа (мин)',
      evaluable: true,
      reason: null,
      episodeCount: cycleHits,
    });
  }
  backlogEpisodes.sort((a, b) => a.startTick - b.startTick || a.endTick - b.endTick);

  // 3. Pick-face low stock (slot remaining units <= minSlotUnits)
  const slotEpisodes: AlertEpisode[] = [];
  const slotChecks: AlertCheckStatus[] = [];

  if (state.firstEventTick.pick > H) {
    slotChecks.push({
      key: 'slot_low_stock',
      label: 'Остаток в ячейках отбора по событиям picked / whole_picked',
      evaluable: false,
      reason: 'в этом прогоне нет событий отбора из ячеек',
      episodeCount: 0,
    });
  } else {
    const eps = extractSlotEpisodes(state.slotChanges, thresholds.minSlotUnits, H);
    for (const ep of eps) {
      slotEpisodes.push({
        group: 'slot',
        subtype: 'slot_low_stock',
        title: `Остаток в ячейке ${ep.slotId} ≤ порога`,
        startTick: ep.startTick,
        endTick: ep.endTick,
        startHms: formatTickHms(ep.startTick),
        endHms: formatTickHms(ep.endTick),
        ongoing: ep.ongoing,
        measuredValue: ep.minUnits,
        measuredText: `остаток ${ep.minUnits} шт.`,
        thresholdText: `≤ ${thresholds.minSlotUnits} шт. (порог пользователя)`,
        detail: `Ячейка ${ep.slotId} (по delta.after)`,
      });
    }
    slotChecks.push({
      key: 'slot_low_stock',
      label: 'Остаток в ячейках отбора по событиям picked / whole_picked',
      evaluable: true,
      reason: null,
      episodeCount: eps.length,
    });
  }

  const groups: AlertGroupSummary[] = [
    {
      group: 'constraint',
      title: 'Нарушения ограничений модели V3',
      caveat: 'Точные системные нарушения из status.constraint_violations — без пользовательского порога.',
      checks: constraintChecks,
      episodes: constraintEpisodes,
    },
    {
      group: 'gate',
      title: 'Очередь на воротах и выдача',
      caveat: 'В расчёте V3 нет внешней очереди грузовиков на дворе — оцениваются внутренние очереди заданий и ожидание на воротах.',
      checks: gateChecks,
      episodes: gateEpisodes,
    },
    {
      group: 'backlog',
      title: 'Незавершённые заказы (backlog) и пользовательская цель',
      caveat: 'В расчёте V3 нет планового графика и дедлайнов заказов — вместо «отставания от плана» показывается backlog (WIP) и опциональная цель пользователя.',
      checks: backlogChecks,
      episodes: backlogEpisodes,
    },
    {
      group: 'slot',
      title: 'Остаток в ячейке отбора ≤ порога',
      caveat: 'В расчёте V3 нет норм min/max и задач автопополнения — отслеживается фактический остаток в ячейках после отбора относительно порога пользователя.',
      checks: slotChecks,
      episodes: slotEpisodes,
    },
  ];

  const allEpisodes = groups.flatMap((g) => g.episodes);

  return {
    runId: state.runId,
    horizonTick: H,
    horizonSec,
    horizonHms: formatTickHms(H),
    businessCompleteTick: status?.business_complete_tick ?? null,
    hasStatus: status !== null,
    hasMatchingStatusMetrics: statusMatchesHorizon,
    thresholds,
    orders: {
      arrived: arrivedTotal,
      shipped: shippedTotal,
      backlog: backlogTotal,
      arrivedPerHour: horizonHours > 0 ? arrivedTotal / horizonHours : null,
      shippedPerHour,
      completedUnits: completedUnitsTotal,
      unitArrived,
      unitShipped,
      unitCompletedUnits,
      wholeArrived,
      wholeShipped,
      wholeCompletedUnits,
    },
    cycle,
    unitCycle,
    roles,
    ports,
    belt,
    materialsExhausted,
    intervals: {
      bucketSec,
      rows: intervalRows,
    },
    alerts: {
      totalEpisodes: allEpisodes.length,
      groups,
      episodes: allEpisodes,
    },
  };
}

/** One-shot helper over a stored CoordinatorRunData (internally uses the incremental reducer). */
export function computeRunKpis(
  run: CoordinatorRunData,
  options: ComputeRunKpisOptions = {},
): RunKpiReport {
  const events = run.events as RawCoordinatorEvent[];
  const defaultHorizon =
    run.horizon_tick ??
    options.status?.observation_end_tick ??
    events.reduce((max, e) => Math.max(max, e.tick), 0);
  const horizonTick =
    typeof options.upToTick === 'number' && Number.isFinite(options.upToTick)
      ? Math.max(0, Math.round(options.upToTick))
      : defaultHorizon;
  const state = reduceEvents(run.run_id, run.checkpoint, events, horizonTick);
  return summarizeRunKpis(state, horizonTick, options);
}
