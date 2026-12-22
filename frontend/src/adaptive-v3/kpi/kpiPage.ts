/**
 * «KPI смены и алерты»: controller for one or two stored V3 coordinator runs (?run=<A>&runB=<B>).
 * Loads each run via loadCoordinatorRun + captures manifest and status.metrics with zero extra requests,
 * delegates all math to runKpis.ts and compareKpis.ts, persists user thresholds in localStorage,
 * and renders single-run KPIs, A/B comparison table, and SVG interval chart.
 */
import { SAMPLE_RUN_A, SAMPLE_RUN_B } from '../auth/samples';
import './kpi.css';
import { loadCoordinatorRun, TICKS_PER_S, type CoordinatorRunData } from '../twin/coordinatorRun';
import { apiFetch } from '../auth/session';
import { setDataSource } from '../shell/sourceBadge';
import {
  computeRunKpis,
  DEFAULT_THRESHOLDS,
  formatTickHms,
  normalizeThresholds,
  rationalValue,
  workKindLabel,
  type CoordinatorManifest,
  type CoordinatorStatus,
  type KpiThresholds,
  type Rational,
  type RunKpiReport,
} from './runKpis';
import {
  compareRuns,
  formatCompareDelta,
  formatCompareDeltaPct,
  formatCompareValue,
  type CompareKpiRow,
  type CompareRunsReport,
  type CompareUnit,
} from './compareKpis';

const STORAGE_KEY = 'qoima.v3.kpi.thresholds.v1';
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const runInput = $<HTMLInputElement>('kpi-run');
const runBInput = $<HTMLInputElement>('kpi-run-b');
const bucketSel = $<HTMLSelectElement>('kpi-bucket');
const metricSel = $<HTMLSelectElement>('kpi-chart-metric');
const statusEl = $('kpi-status');

const thInputs = {
  maxQueue: $<HTMLInputElement>('th-queue'),
  maxGateWaitSec: $<HTMLInputElement>('th-gate-wait'),
  maxBacklog: $<HTMLInputElement>('th-backlog'),
  minSlotUnits: $<HTMLInputElement>('th-slot'),
  targetOrdersPerHour: $<HTMLInputElement>('th-rate'),
  targetCycleMin: $<HTMLInputElement>('th-cycle'),
};

function setStatus(text: string, kind: 'ok' | 'error' | 'busy' = 'ok') {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

/* ---------- threshold persistence ---------- */
function loadSavedThresholds(): KpiThresholds {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THRESHOLDS };
    return normalizeThresholds(JSON.parse(raw) as Partial<KpiThresholds>);
  } catch {
    return { ...DEFAULT_THRESHOLDS };
  }
}

function saveThresholds(th: KpiThresholds): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(th));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

function writeThresholdInputs(th: KpiThresholds): void {
  thInputs.maxQueue.value = String(th.maxQueue);
  thInputs.maxGateWaitSec.value = String(th.maxGateWaitSec);
  thInputs.maxBacklog.value = String(th.maxBacklog);
  thInputs.minSlotUnits.value = String(th.minSlotUnits);
  thInputs.targetOrdersPerHour.value = th.targetOrdersPerHour === null ? '' : String(th.targetOrdersPerHour);
  thInputs.targetCycleMin.value = th.targetCycleMin === null ? '' : String(th.targetCycleMin);
  updateDefaultTags(th);
}

function readThresholdInputs(): KpiThresholds {
  return normalizeThresholds({
    maxQueue: thInputs.maxQueue.value === '' ? undefined : Number(thInputs.maxQueue.value),
    maxGateWaitSec: thInputs.maxGateWaitSec.value === '' ? undefined : Number(thInputs.maxGateWaitSec.value),
    maxBacklog: thInputs.maxBacklog.value === '' ? undefined : Number(thInputs.maxBacklog.value),
    minSlotUnits: thInputs.minSlotUnits.value === '' ? undefined : Number(thInputs.minSlotUnits.value),
    targetOrdersPerHour: thInputs.targetOrdersPerHour.value.trim() === '' ? null : Number(thInputs.targetOrdersPerHour.value),
    targetCycleMin: thInputs.targetCycleMin.value.trim() === '' ? null : Number(thInputs.targetCycleMin.value),
  });
}

function isThresholdRawInvalid(key: keyof KpiThresholds, raw: string): boolean {
  const trimmed = raw.trim();
  if (key === 'targetOrdersPerHour' || key === 'targetCycleMin') {
    if (trimmed === '') return false;
    const n = Number(trimmed);
    return !Number.isFinite(n) || n <= 0;
  }
  if (trimmed === '') return true;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return true;
  if (key === 'maxQueue' || key === 'maxBacklog') return n < 1 || !Number.isInteger(n);
  if (key === 'minSlotUnits') return n < 0 || !Number.isInteger(n);
  return n < 0;
}

function updateDefaultTags(th: KpiThresholds): void {
  const specs: { key: keyof KpiThresholds; defText: string }[] = [
    { key: 'maxQueue', defText: `по умолчанию: ${DEFAULT_THRESHOLDS.maxQueue}` },
    { key: 'maxGateWaitSec', defText: `по умолчанию: ${DEFAULT_THRESHOLDS.maxGateWaitSec} с` },
    { key: 'maxBacklog', defText: `по умолчанию: ${DEFAULT_THRESHOLDS.maxBacklog}` },
    { key: 'minSlotUnits', defText: `по умолчанию: ${DEFAULT_THRESHOLDS.minSlotUnits}` },
    { key: 'targetOrdersPerHour', defText: 'по умолчанию: выкл.' },
    { key: 'targetCycleMin', defText: 'по умолчанию: выкл.' },
  ];
  for (const { key, defText } of specs) {
    const input = thInputs[key];
    const invalid = isThresholdRawInvalid(key, input.value);
    if (invalid) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    const tag = document.querySelector<HTMLElement>(`[data-default-tag="${key}"]`);
    if (!tag) continue;
    if (invalid) {
      const applied = th[key] === null ? 'выкл.' : String(th[key]);
      tag.dataset.modified = 'false';
      tag.dataset.invalid = 'true';
      tag.textContent = `некорректно — применяется: ${applied}`;
      continue;
    }
    delete tag.dataset.invalid;
    const modified = th[key] !== DEFAULT_THRESHOLDS[key];
    tag.dataset.modified = String(modified);
    tag.textContent = modified ? `изменено (${defText})` : defText;
  }
}

/* ---------- state & loading ---------- */
type LoadedRun = {
  run: CoordinatorRunData;
  status: CoordinatorStatus | null;
  manifest: CoordinatorManifest | null;
};

let loadedA: LoadedRun | null = null;
let loadedB: LoadedRun | null = null;
let currentReport: RunKpiReport | null = null;
let currentComparison: CompareRunsReport | null = null;
let thresholds: KpiThresholds = loadSavedThresholds();
let loadToken = 0;

writeThresholdInputs(thresholds);

async function fetchRunPayload(trimmed: string): Promise<LoadedRun> {
  const statusUrl = `/api/v3/coordinator-runs/${trimmed}`;
  const manifestUrl = `${statusUrl}/manifest`;
  let status: CoordinatorStatus | null = null;
  let manifest: CoordinatorManifest | null = null;
  const run = await loadCoordinatorRun(trimmed, async (url) => {
    const res = await apiFetch(url);
    if (res.ok && (url === statusUrl || url === manifestUrl)) {
      try {
        const body = await res.clone().json();
        if (url === statusUrl) status = body as CoordinatorStatus;
        else manifest = body as CoordinatorManifest;
      } catch {
        if (url === statusUrl) status = null;
        else manifest = null;
      }
    }
    return res;
  });
  return { run, status, manifest };
}

function friendlyLoadError(e: unknown, id: string, label: string): string {
  const msg = (e as Error).message;
  if (msg === 'RUN_ID_INVALID') return `ID прогона${label}: только латиница, цифры, «_» и «-».`;
  if (msg.startsWith('RUN_HTTP_404')) return `Прогон${label} «${id}» не найден.`;
  if (msg.startsWith('RUN_HTTP_')) return `API ответил ошибкой (${msg.split(':')[0].slice(9)}) для прогона${label}.`;
  return 'API недоступен. Запустите бэкенд и повторите.';
}

async function loadRuns(idA: string, idB = ''): Promise<void> {
  const trimmedA = idA.trim();
  const trimmedB = idB.trim();
  const mine = ++loadToken;
  if (!trimmedA) {
    setStatus('Укажите ID прогона.', 'error');
    return;
  }
  if (!RUN_ID_RE.test(trimmedA)) {
    setStatus('ID прогона: только латиница, цифры, «_» и «-».', 'error');
    return;
  }
  if (trimmedB && !RUN_ID_RE.test(trimmedB)) {
    setStatus('ID прогона B: только латиница, цифры, «_» и «-».', 'error');
    return;
  }
  setStatus(trimmedB ? 'Загружаем прогоны A и B…' : 'Загружаем прогон…', 'busy');
  try {
    let nextA: LoadedRun;
    let nextB: LoadedRun | null = null;
    if (!trimmedB) {
      try {
        nextA = await fetchRunPayload(trimmedA);
      } catch (e) {
        if (mine !== loadToken) return;
        setStatus(friendlyLoadError(e, trimmedA, ''), 'error');
        return;
      }
    } else if (trimmedB === trimmedA) {
      try {
        nextA = await fetchRunPayload(trimmedA);
        nextB = nextA;
      } catch (e) {
        if (mine !== loadToken) return;
        setStatus(friendlyLoadError(e, trimmedA, ' A'), 'error');
        return;
      }
    } else {
      const [resA, resB] = await Promise.allSettled([
        fetchRunPayload(trimmedA),
        fetchRunPayload(trimmedB),
      ]);
      if (mine !== loadToken) return;
      if (resA.status === 'rejected') {
        setStatus(friendlyLoadError(resA.reason, trimmedA, ' A'), 'error');
        return;
      }
      if (resB.status === 'rejected') {
        setStatus(friendlyLoadError(resB.reason, trimmedB, ' B'), 'error');
        return;
      }
      nextA = resA.value;
      nextB = resB.value;
    }
    if (mine !== loadToken) return;
    loadedA = nextA;
    loadedB = nextB;

    const url = new URL(location.href);
    let urlChanged = false;
    if (url.searchParams.get('run') !== trimmedA) {
      url.searchParams.set('run', trimmedA);
      urlChanged = true;
    }
    if (trimmedB) {
      if (url.searchParams.get('runB') !== trimmedB) {
        url.searchParams.set('runB', trimmedB);
        urlChanged = true;
      }
    } else if (url.searchParams.has('runB')) {
      url.searchParams.delete('runB');
      urlChanged = true;
    }
    if (urlChanged) {
      history.replaceState(null, '', url.toString());
    }

    if (nextB) {
      const badge = setDataSource('run', 'A и B');
      badge.title = `Расчёт · прогоны ${trimmedA.slice(0, 8)} и ${trimmedB.slice(0, 8)}. ${badge.title}`;
    } else {
      const badge = setDataSource('run', `прогон ${trimmedA.slice(0, 8)}`);
      badge.title = `Расчёт · прогон ${trimmedA}. ${badge.title}`;
    }
    recomputeAndRender();

    if (currentComparison) {
      const c = currentComparison;
      const cmpNote = c.comparability.comparable
        ? 'прогоны сопоставимы'
        : `ограниченная сопоставимость (${c.comparability.shortSummary})`;
      setStatus(
        `Сравнение A (${trimmedA.slice(0, 12)}) и B (${trimmedB.slice(0, 12)}): ${cmpNote}.`,
      );
    } else {
      const r = currentReport!;
      setStatus(
        `Загружен прогон ${trimmedA.slice(0, 12)}: окно ${r.horizonHms}, заказов ${r.orders.arrived} поступило / ${r.orders.shipped} отгружено${nextA.status ? '' : ' (ответ status недоступен — показаны данные из журнала событий)'}.`,
      );
    }
  } catch (e) {
    if (mine !== loadToken) return;
    setStatus(friendlyLoadError(e, trimmedA, ''), 'error');
  }
}

function recomputeAndRender(): void {
  if (!loadedA) return;
  const bucketSec = Number(bucketSel.value) || 900;
  if (loadedB) {
    currentComparison = compareRuns(loadedA, loadedB, { thresholds, bucketSec });
    currentReport = currentComparison.runA;
    render(currentReport, currentComparison);
  } else {
    currentComparison = null;
    currentReport = computeRunKpis(loadedA.run, {
      status: loadedA.status,
      thresholds,
      bucketSec,
    });
    render(currentReport, null);
  }
}

/* ---------- formatting ---------- */
const fmtNum = (v: number | null | undefined, digits = 1) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v).toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return v < 0 && /[1-9]/.test(abs) ? `−${abs}` : abs;
};

const fmtInt = (v: number | null | undefined) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const rounded = Math.round(v);
  return (rounded === 0 ? 0 : rounded).toLocaleString('ru-RU');
};

const fmtPct = (frac: number | null | undefined) =>
  frac === null || frac === undefined || !Number.isFinite(frac) ? '—' : `${fmtNum(frac * 100, 1)} %`;

const fmtRational = (r: Rational | null | undefined) => (r ? `${r.numerator}/${r.denominator}` : '—');

const fmtDurSec = (sec: number) => {
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m} мин ${rem} с` : `${rem} с`;
};

const fmtIntervalClock = (sec: number) => {
  const t = Math.max(0, Math.round(sec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

const dashHtml = (reason: string) => `—<span class="kpi-subcell">${esc(reason)}</span>`;

function renderCompareCell(val: number | null, sub: string | null, reason: string | null, unit: CompareUnit): string {
  if (val === null || !Number.isFinite(val)) return dashHtml(reason ?? 'нет данных');
  const main = formatCompareValue(val, unit);
  return sub ? `${esc(main)}<span class="kpi-subcell">${esc(sub)}</span>` : esc(main);
}

function renderComparison(cmp: CompareRunsReport | null): void {
  const wrap = $('kpi-compare');
  const singleLabel = $('kpi-single-label');
  if (!cmp) {
    wrap.hidden = true;
    singleLabel.hidden = true;
    return;
  }
  wrap.hidden = false;
  singleLabel.hidden = false;

  const badge = $('kpi-cmp-badge');
  if (cmp.comparability.comparable) {
    badge.dataset.kind = 'ok';
    badge.textContent = 'Сопоставимый прогон (одинаковый горизонт и заказы)';
  } else {
    badge.dataset.kind = 'unavailable';
    badge.textContent = 'Ограниченная сопоставимость';
  }

  const banner = $('kpi-cmp-banner');
  if (!cmp.comparability.comparable) {
    banner.hidden = false;
    $('kpi-cmp-issues').innerHTML = cmp.comparability.issues
      .map((issue) => `<li data-issue-kind="${esc(issue.kind)}">${esc(issue.message)}</li>`)
      .join('');
  } else {
    banner.hidden = true;
    $('kpi-cmp-issues').innerHTML = '';
  }

  const diffWrap = $('kpi-cmp-diff');
  if (cmp.variantDifferences.length > 0) {
    diffWrap.hidden = false;
    $('kpi-cmp-diff-list').innerHTML = cmp.variantDifferences
      .map((d) => `<li data-diff-kind="${esc(d.kind)}"><strong>${esc(d.label)}:</strong> ${esc(d.detail)}</li>`)
      .join('');
  } else {
    diffWrap.hidden = true;
    $('kpi-cmp-diff-list').innerHTML = '';
  }

  $('kpi-cmp-col-a').textContent = `A · ${cmp.runA.runId.slice(0, 8)}`;
  $('kpi-cmp-col-b').textContent = `B · ${cmp.runB.runId.slice(0, 8)}`;

  const grouped: string[] = [];
  let lastGroup: CompareKpiRow['group'] | null = null;
  for (const row of cmp.rows) {
    if (row.group !== lastGroup) {
      lastGroup = row.group;
      grouped.push(`<tr class="kpi-cmp-group"><th colspan="5">${esc(row.groupLabel)}</th></tr>`);
    }
    const cellA = renderCompareCell(row.valueA, row.subA, row.reasonA, row.unit);
    const cellB = renderCompareCell(row.valueB, row.subB, row.reasonB, row.unit);
    const deltaFmt =
      row.delta !== null
        ? formatCompareDelta(row.delta, row.unit, row.direction, cmp.comparability.comparable)
        : null;
    const cellDelta = deltaFmt ? esc(deltaFmt.text) : dashHtml(row.deltaReason ?? 'нет данных');
    const deltaSentiment = deltaFmt ? deltaFmt.sentiment : 'neutral';
    const deltaPctFmt =
      row.deltaPct !== null
        ? formatCompareDeltaPct(row.deltaPct, row.direction, cmp.comparability.comparable)
        : null;
    const cellPct = deltaPctFmt ? esc(deltaPctFmt.text) : dashHtml(row.deltaPctReason ?? 'нет данных');
    const pctSentiment = deltaPctFmt && (!deltaFmt || !deltaFmt.isZero) ? deltaPctFmt.sentiment : 'neutral';
    grouped.push(`<tr data-kpi-row="${esc(row.key)}">
      <th scope="row">${esc(row.label)}</th>
      <td class="n" data-col="a">${cellA}</td>
      <td class="n" data-col="b">${cellB}</td>
      <td class="n kpi-delta" data-col="delta" data-sentiment="${esc(deltaSentiment)}">${cellDelta}</td>
      <td class="n kpi-delta" data-col="delta-pct" data-sentiment="${esc(pctSentiment)}">${cellPct}</td>
    </tr>`);
  }
  $('kpi-cmp-body').innerHTML = grouped.join('');
}

/* ---------- render ---------- */
function render(r: RunKpiReport, cmp: CompareRunsReport | null): void {
  $('kpi-empty').hidden = true;
  $('kpi-result').hidden = false;

  const link3dA = $<HTMLAnchorElement>('kpi-3d');
  const link3dB = $<HTMLAnchorElement>('kpi-3d-b');
  const link3dAB = $<HTMLAnchorElement>('kpi-3d-ab');
  if (cmp) {
    $('kpi-window').textContent =
      `A: ${cmp.runA.runId.slice(0, 12)} (00:00:00–${cmp.runA.horizonHms}) · B: ${cmp.runB.runId.slice(0, 12)} (00:00:00–${cmp.runB.horizonHms}) · интервал ${Math.round(r.intervals.bucketSec / 60)} мин`;
    link3dA.textContent = 'Открыть A в 3D';
    link3dA.href = `twin-v3.html?run=${encodeURIComponent(cmp.runA.runId)}`;
    link3dB.hidden = false;
    link3dB.textContent = 'Открыть B в 3D';
    link3dB.href = `twin-v3.html?run=${encodeURIComponent(cmp.runB.runId)}`;
    link3dAB.hidden = false;
    link3dAB.textContent = 'Открыть A/B в 3D';
    link3dAB.href = `twin-v3.html?run=${encodeURIComponent(cmp.runA.runId)}&runB=${encodeURIComponent(cmp.runB.runId)}&mode=side`;
  } else {
    const completePart =
      r.businessCompleteTick !== null ? ` · бизнес-завершение ${formatTickHms(r.businessCompleteTick)}` : '';
    $('kpi-window').textContent = `Окно 00:00:00–${r.horizonHms}${completePart} · интервал ${Math.round(r.intervals.bucketSec / 60)} мин · прогон ${r.runId}`;
    link3dA.textContent = 'Открыть в 3D';
    link3dA.href = `twin-v3.html?run=${encodeURIComponent(r.runId)}`;
    link3dB.hidden = true;
    link3dAB.hidden = true;
  }
  $<HTMLAnchorElement>('kpi-fact').href = `fact-v3.html?run=${encodeURIComponent(r.runId)}`;

  renderComparison(cmp);

  const shortA = r.runId.slice(0, 8);
  const runASuffix = cmp ? ` — прогон A (${shortA})` : '';
  const intervalsSuffix = cmp ? ` — A (${shortA}) и B (${cmp.runB.runId.slice(0, 8)})` : '';
  $('kpi-single-label').textContent = cmp
    ? `Детализация базового прогона A (${shortA})`
    : 'Детализация базового прогона A';
  $('kpi-cards').setAttribute('aria-label', `Сводные KPI${runASuffix}`);
  $('kpi-alerts-heading').textContent = `Алерты и ограничения модели${runASuffix}`;
  $('kpi-materials-summary').innerHTML =
    `Наблюдения по пулам тары и упаковки (<code>observed.materials</code>)${esc(runASuffix)}`;
  $('kpi-intervals-summary').textContent = `Таблица по интервалам${intervalsSuffix}`;
  $('kpi-roles-heading').textContent = `Загрузка по ролям${runASuffix}`;
  $('kpi-ports-heading').textContent = `Занятость ворот (портов)${runASuffix}`;
  $('kpi-belt-heading').textContent = `Нагрузка конвейера (ленты)${runASuffix}`;

  // 1. Summary KPI cards
  $('kpi-val-arrived').textContent = fmtInt(r.orders.arrived);
  $('kpi-sub-arrived').textContent =
    r.orders.arrivedPerHour !== null
      ? `${fmtNum(r.orders.arrivedPerHour, 1)} зак./ч · в работе на конец окна: ${fmtInt(r.orders.backlog)}`
      : '— (нулевое окно наблюдения)';

  $('kpi-val-shipped').textContent = fmtInt(r.orders.shipped);
  $('kpi-sub-shipped').textContent =
    r.orders.shippedPerHour !== null
      ? `${fmtNum(r.orders.shippedPerHour, 1)} зак./ч · отгружено единиц: ${fmtInt(r.orders.completedUnits)}`
      : `отгружено единиц: ${fmtInt(r.orders.completedUnits)} · темп: — (нулевое окно)`;

  if (r.cycle.samples > 0 && r.cycle.meanMin !== null && r.cycle.p95Min !== null) {
    $('kpi-val-cycle').textContent = `${fmtNum(r.cycle.meanMin, 2)} / ${fmtNum(r.cycle.p95Min, 2)} мин`;
    $('kpi-sub-cycle').textContent = `n = ${fmtInt(r.cycle.samples)} · P95 по индексу 0,95·(n−1)`;
  } else {
    $('kpi-val-cycle').textContent = '—';
    $('kpi-sub-cycle').textContent = r.cycle.reasonIfNull ?? 'нет данных';
  }

  const alertCard = document.querySelector<HTMLElement>('[data-kpi="alerts"]')!;
  const allChecks = r.alerts.groups.flatMap((g) => g.checks);
  const evaluableTotal = allChecks.filter((c) => c.evaluable).length;
  const constraintGroup = r.alerts.groups.find((g) => g.group === 'constraint');
  const constraintEvaluable = constraintGroup?.checks.some((c) => c.evaluable) ?? false;
  const constraintReason = constraintGroup?.checks.find((c) => !c.evaluable)?.reason ?? 'нет ответа status';
  const thresholdEvaluable = r.alerts.groups
    .filter((g) => g.group !== 'constraint')
    .some((g) => g.checks.some((c) => c.evaluable));
  const sysCount = constraintGroup?.episodes.length ?? 0;
  const thCount = r.alerts.totalEpisodes - sysCount;

  if (evaluableTotal === 0) {
    alertCard.dataset.alertActive = 'false';
    $('kpi-val-alerts').textContent = '—';
    $('kpi-sub-alerts').textContent =
      `системных нарушений: — (${constraintReason}) · по порогам: — (нет событий для проверки)`;
  } else {
    alertCard.dataset.alertActive = String(r.alerts.totalEpisodes > 0);
    $('kpi-val-alerts').textContent = fmtInt(r.alerts.totalEpisodes);
    const sysPart = constraintEvaluable
      ? `системных нарушений: ${sysCount}`
      : `системных нарушений: — (${constraintReason})`;
    const thPart = thresholdEvaluable
      ? `по порогам: ${thCount}`
      : 'по порогам: — (нет событий для проверки)';
    $('kpi-sub-alerts').textContent = `${sysPart} · ${thPart}`;
  }

  // 2. Alerts
  const badge = $('kpi-alerts-badge');
  if (evaluableTotal === 0) {
    badge.dataset.kind = 'unavailable';
    badge.textContent = '— (проверки невычислимы)';
  } else if (r.alerts.totalEpisodes > 0) {
    badge.dataset.kind = 'alert';
    badge.textContent = `Срабатываний: ${r.alerts.totalEpisodes}`;
  } else {
    badge.dataset.kind = 'ok';
    badge.textContent = 'Превышений по проверенным событиям нет';
  }

  $('kpi-alerts-list').innerHTML = r.alerts.groups
    .map((g) => {
      const groupEvaluable = g.checks.some((c) => c.evaluable);
      const groupUnavailableReason = g.checks.find((c) => !c.evaluable)?.reason ?? 'нет данных для проверки';
      const checksHtml = g.checks
        .map((c) => {
          const state = !c.evaluable ? 'unavailable' : c.episodeCount > 0 ? 'alert' : 'ok';
          const text = !c.evaluable
            ? `${c.label}: — (${c.reason})`
            : c.episodeCount > 0
              ? `${c.label}: ${c.episodeCount} эп.`
              : `${c.label}: превышений нет (0)`;
          return `<li class="kpi-check" data-state="${state}">${esc(text)}</li>`;
        })
        .join('');
      const epTable =
        g.episodes.length > 0
          ? `<div class="kpi-table-wrap"><table class="kpi-table">
              <thead><tr><th>Интервал (от старта)</th><th>Алерт</th><th class="n">Измерено</th><th>Порог</th></tr></thead>
              <tbody>${g.episodes
                .map(
                  (ep) => `<tr data-alert-subtype="${esc(ep.subtype)}">
                    <td class="kpi-ep-time">${esc(ep.startHms)}–${esc(ep.endHms)}${ep.ongoing ? ' <span class="kpi-subcell">активен на конце окна</span>' : ''}</td>
                    <td><strong>${esc(ep.title)}</strong><span class="kpi-subcell">${esc(ep.detail)}</span></td>
                    <td class="n">${esc(ep.measuredText)}</td>
                    <td>${esc(ep.thresholdText)}</td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table></div>`
          : '';
      const headSummary = !groupEvaluable
        ? `— (${groupUnavailableReason})`
        : g.episodes.length > 0
          ? `эпизодов: ${g.episodes.length}`
          : '0 эпизодов';
      return `<article class="kpi-alert-group" data-alert-group="${esc(g.group)}" data-has-alerts="${g.episodes.length > 0}" data-evaluable="${groupEvaluable}">
        <div class="kpi-alert-group-head">
          <h3>${esc(g.title)}</h3>
          <span class="kpi-muted">${esc(headSummary)}</span>
        </div>
        ${g.caveat ? `<p class="kpi-alert-caveat">${esc(g.caveat)}</p>` : ''}
        <ul class="kpi-check-list">${checksHtml}</ul>
        ${epTable}
      </article>`;
    })
    .join('');

  // Optional material pool exhaustion summary from status.metrics.observed.materials
  const matWrap = $('kpi-materials-wrap');
  if (r.materialsExhausted.length > 0) {
    matWrap.hidden = false;
    $('kpi-materials-body').innerHTML = r.materialsExhausted
      .map(
        (m) =>
          `<tr><th scope="row">${esc(m.ownerId)}</th><td class="n">${esc(fmtDurSec(m.zeroSec))} (${esc(formatTickHms(m.zeroTicks))})</td></tr>`,
      )
      .join('');
  } else {
    matWrap.hidden = true;
  }

  // 3. Interval chart & table
  renderChart(r, cmp);
  if (cmp) {
    $('kpi-intervals-head').innerHTML = `<tr>
      <th>Интервал</th>
      <th class="n">Отгр. A</th>
      <th class="n">Отгр. B</th>
      <th class="n">Темп A, зак./ч</th>
      <th class="n">Темп B, зак./ч</th>
      <th class="n">Цикл A, мин</th>
      <th class="n">Цикл B, мин</th>
    </tr>`;
    const rowsA = cmp.runA.intervals.rows;
    const rowsB = cmp.runB.intervals.rows;
    const count = Math.max(rowsA.length, rowsB.length);
    const bucketSec = cmp.runA.intervals.bucketSec;
    $('kpi-intervals').innerHTML = Array.from({ length: count }, (_, i) => {
      const a = rowsA[i] ?? null;
      const b = rowsB[i] ?? null;
      const startSec = a?.startSec ?? b?.startSec ?? i * bucketSec;
      const endSec = Math.max(a?.endSec ?? startSec, b?.endSec ?? startSec);
      const cell = (v: number | null, fmt: (x: number) => string, missingSide: string, nullReason: string) =>
        v !== null ? fmt(v) : dashHtml(missingSide ? `вне горизонта ${missingSide}` : nullReason);
      return `<tr>
        <th scope="row">${fmtIntervalClock(startSec)}–${fmtIntervalClock(endSec)}</th>
        <td class="n">${a ? fmtInt(a.shipped) : dashHtml('вне горизонта A')}</td>
        <td class="n">${b ? fmtInt(b.shipped) : dashHtml('вне горизонта B')}</td>
        <td class="n">${cell(a?.shippedPerHour ?? null, (x) => fmtNum(x, 1), a ? '' : 'A', 'нулевое окно интервала')}</td>
        <td class="n">${cell(b?.shippedPerHour ?? null, (x) => fmtNum(x, 1), b ? '' : 'B', 'нулевое окно интервала')}</td>
        <td class="n">${cell(a?.cycleMeanMin ?? null, (x) => fmtNum(x, 2), a ? '' : 'A', 'нет отгруженных заказов')}</td>
        <td class="n">${cell(b?.cycleMeanMin ?? null, (x) => fmtNum(x, 2), b ? '' : 'B', 'нет отгруженных заказов')}</td>
      </tr>`;
    }).join('');
  } else {
    $('kpi-intervals-head').innerHTML = `<tr>
      <th>Интервал</th>
      <th class="n">Поступило</th>
      <th class="n">Отгружено</th>
      <th class="n">Темп отгр., зак./ч</th>
      <th class="n">Цикл ср., мин</th>
    </tr>`;
    $('kpi-intervals').innerHTML = r.intervals.rows
      .map(
        (row) => `<tr>
          <th scope="row">${fmtIntervalClock(row.startSec)}–${fmtIntervalClock(row.endSec)}</th>
          <td class="n">${fmtInt(row.arrived)}</td>
          <td class="n">${fmtInt(row.shipped)}</td>
          <td class="n">${row.shippedPerHour !== null ? fmtNum(row.shippedPerHour, 1) : dashHtml('нулевое окно интервала')}</td>
          <td class="n">${row.cycleMeanMin !== null ? fmtNum(row.cycleMeanMin, 2) : dashHtml('нет отгруженных заказов')}</td>
        </tr>`,
      )
      .join('');
  }

  // 4. Role utilisation
  $('kpi-roles').innerHTML = r.roles.length
    ? r.roles
        .map((role) => {
          const effReason =
            role.effectiveRoleReason ??
            (!r.hasStatus
              ? 'ответ status не загружен'
              : !r.hasMatchingStatusMetrics
                ? 'status.metrics.at_horizon отсутствует или не совпадает с окном'
                : 'знаменатель равен 0 в status.metrics');
          const effVal =
            role.effectiveRoleValue !== null
              ? `${fmtPct(role.effectiveRoleValue)}<span class="kpi-subcell">${esc(fmtRational(role.effectiveRoleFraction))} · по данным расчёта, эффективная роль</span>`
              : dashHtml(effReason);
          const rosterCountVal =
            role.rosterCount > 0
              ? fmtInt(role.rosterCount)
              : dashHtml(role.role === 'transition' ? 'переход без отдельного штата' : 'нет сотрудников в штате');
          const rosterVal =
            role.rosterFraction !== null
              ? fmtPct(role.rosterFraction)
              : dashHtml(
                  role.role === 'transition'
                    ? 'не считается для переходов'
                    : r.horizonSec <= 0
                      ? 'нулевое окно наблюдения'
                      : 'нет сотрудников в штате',
                );
          return `<tr data-role="${esc(role.role)}">
            <th scope="row">${esc(role.label)}</th>
            <td class="n">${rosterCountVal}</td>
            <td class="n">${fmtDurSec(role.workSec)}</td>
            <td class="n">${rosterVal}</td>
            <td class="n">${effVal}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="5" class="kpi-muted">— (нет данных о персонале в контрольной точке и событиях)</td></tr>';

  // 5. Ports / gates occupancy
  const portSourceStatus = r.ports.some((p) => p.source === 'status');
  $('kpi-ports-note').textContent = portSourceStatus
    ? 'Источник: status.metrics.at_horizon.ports (доли от open_ticks — фактического времени открытых окон ворот).'
    : r.ports.length > 0
      ? 'Источник: журнал событий (status не загружен; знаменатель — длительность окна наблюдения).'
      : 'В прогоне нет зафиксированной работы на воротах.';

  $('kpi-ports').innerHTML = r.ports.length
    ? r.ports
        .map((p) => {
          const svcReason =
            p.openTicks <= 0
              ? 'open_ticks = 0 (ворота не открыты в окне)'
              : p.source === 'events' && r.horizonSec <= 0
                ? 'нулевое окно наблюдения'
                : 'нет данных в status.metrics';
          const resReason =
            p.source === 'events' && p.workKind === 'whole_hu'
              ? 'не вычисляется без status для whole-HU'
              : p.openTicks <= 0
                ? 'open_ticks = 0 (ворота не открыты в окне)'
                : p.source === 'events' && r.horizonSec <= 0
                  ? 'нулевое окно наблюдения'
                  : 'нет данных в status.metrics';
          const svc =
            p.serviceFraction !== null
              ? `${fmtPct(rationalValue(p.serviceFraction))}<span class="kpi-subcell">${esc(fmtRational(p.serviceFraction))}</span>`
              : dashHtml(svcReason);
          const res =
            p.reservationFraction !== null
              ? `${fmtPct(rationalValue(p.reservationFraction))}<span class="kpi-subcell">${esc(fmtRational(p.reservationFraction))}</span>`
              : dashHtml(resReason);
          return `<tr data-port="${esc(p.portId)}">
            <th scope="row">${esc(p.portId)}${p.cargoClass ? `<span class="kpi-subcell">${esc(p.cargoClass)}</span>` : ''}</th>
            <td>${esc(workKindLabel(p.workKind))}</td>
            <td class="n">${svc}</td>
            <td class="n">${res}</td>
            <td class="n">${fmtInt(p.completedJobs)} / ${fmtInt(p.completedUnits)}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="5" class="kpi-muted">— (нет событий обслуживания на воротах)</td></tr>';

  // 6. Belt load
  const meanBelt = rationalValue(r.belt.meanAdmittedCarriers);
  const meanStopped = rationalValue(r.belt.meanStoppedCarriers);
  const stoppedShare =
    r.belt.stoppedCarrierTicks !== null && r.belt.admittedCarrierTicks > 0
      ? r.belt.stoppedCarrierTicks / r.belt.admittedCarrierTicks
      : null;
  const stoppedNullReason = !r.hasStatus
    ? 'доступно только из status.metrics.at_horizon.observed.belt'
    : !r.hasMatchingStatusMetrics
      ? 'status.metrics.at_horizon отсутствует или не совпадает с окном'
      : 'нет данных observed.belt или нулевое окно';

  const beltRows: [string, string][] = [
    [
      'Среднее носителей на ленте',
      meanBelt !== null
        ? `${fmtNum(meanBelt, 3)}<span class="kpi-subcell">${esc(fmtRational(r.belt.meanAdmittedCarriers))} · носителей·с: ${fmtNum(r.belt.admittedCarrierTicks / TICKS_PER_S, 1)}</span>`
        : dashHtml('нулевое окно наблюдения'),
    ],
    ['Пик одновременно на ленте', `${fmtInt(r.belt.peakAdmittedCarriers)} шт.`],
    ['На ленте на конце окна', `${fmtInt(r.belt.currentAdmittedCarriers)} шт.`],
    [
      'Среднее остановленных носителей',
      meanStopped !== null
        ? `${fmtNum(meanStopped, 3)}<span class="kpi-subcell">${esc(fmtRational(r.belt.meanStoppedCarriers))}${stoppedShare !== null ? ` · доля от времени на ленте: ${fmtPct(stoppedShare)}` : ''}</span>`
        : dashHtml(stoppedNullReason),
    ],
  ];
  $('kpi-belt').innerHTML = beltRows
    .map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td class="n">${v}</td></tr>`)
    .join('');

  const beltNotes = [...r.belt.unavailableNotes];
  if (r.belt.stoppedScope) {
    beltNotes.unshift(`Область счётчика остановок: ${r.belt.stoppedScope}`);
  }
  $('kpi-belt-notes').innerHTML = beltNotes.map((n) => `<li>${esc(n)}</li>`).join('');
}

/* ---------- SVG chart (single or paired bars, 4px rounded tops, 2px gap, one Y axis from 0) ---------- */
const NS = 'http://www.w3.org/2000/svg';

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

function renderChart(r: RunKpiReport, cmp: CompareRunsReport | null): void {
  const mode = metricSel.value as 'throughput' | 'shipped' | 'shipped_rate' | 'cycle';
  const svg = $('kpi-svg') as unknown as SVGSVGElement;
  const tip = $('kpi-tip');
  const legend = $('kpi-chart-legend');
  const subtitle = $('kpi-chart-subtitle');

  const unit = mode === 'shipped_rate' ? 'зак./ч' : mode === 'cycle' ? 'мин' : 'шт.';
  const digits = mode === 'cycle' ? 2 : mode === 'shipped_rate' ? 1 : 0;
  const nullReason = mode === 'cycle' ? 'нет отгруженных заказов' : 'нулевое окно интервала';
  const fmtVal = (v: number | null, fallbackReason = nullReason) =>
    v === null ? `— (${fallbackReason})` : `${fmtNum(v, digits)} ${unit}`;

  const pickVal = (row: RunKpiReport['intervals']['rows'][number] | null): number | null => {
    if (!row) return null;
    if (mode === 'throughput' || mode === 'shipped') return row.shipped;
    if (mode === 'shipped_rate') return row.shippedPerHour;
    return row.cycleMeanMin;
  };

  let n: number;
  let labels: string[];
  let startClocks: string[];
  let barLeft: (number | null)[];
  let barRight: (number | null)[] | null;
  let leftCls: string;
  let rightCls: string;
  let ariaLabels: string[];
  let tipHtmls: string[];

  if (cmp) {
    const rowsA = cmp.runA.intervals.rows;
    const rowsB = cmp.runB.intervals.rows;
    const bucketSec = cmp.runA.intervals.bucketSec;
    n = Math.max(rowsA.length, rowsB.length);
    const shortA = cmp.runA.runId.slice(0, 8);
    const shortB = cmp.runB.runId.slice(0, 8);
    const metricTitle =
      mode === 'throughput' ? 'Отгружено (шт.)' : (metricSel.selectedOptions[0]?.textContent ?? '');
    subtitle.textContent = `Сравнение A и B · ${metricTitle} · интервал ${Math.round(bucketSec / 60)} мин · ${n} интерв.`;
    legend.innerHTML =
      `<span><i class="k-a"></i>A (${esc(shortA)})</span><span><i class="k-b"></i>B (${esc(shortB)})</span>`;

    labels = [];
    startClocks = [];
    barLeft = [];
    barRight = [];
    leftCls = 'b-a';
    rightCls = 'b-b';
    ariaLabels = [];
    tipHtmls = [];

    for (let i = 0; i < n; i++) {
      const a = rowsA[i] ?? null;
      const b = rowsB[i] ?? null;
      const startSec = a?.startSec ?? b?.startSec ?? i * bucketSec;
      const endSec = Math.max(a?.endSec ?? startSec, b?.endSec ?? startSec);
      const lbl = `${fmtIntervalClock(startSec)}–${fmtIntervalClock(endSec)}`;
      const vA = pickVal(a);
      const vB = pickVal(b);
      labels.push(lbl);
      startClocks.push(fmtIntervalClock(startSec));
      barLeft.push(vA);
      barRight.push(vB);

      const textA = a
        ? mode === 'throughput'
          ? `отгр. ${fmtVal(vA)}, поступ. ${fmtInt(a.arrived)} шт.`
          : fmtVal(vA)
        : '— (вне горизонта A)';
      const textB = b
        ? mode === 'throughput'
          ? `отгр. ${fmtVal(vB)}, поступ. ${fmtInt(b.arrived)} шт.`
          : fmtVal(vB)
        : '— (вне горизонта B)';
      ariaLabels.push(`${lbl}: A ${textA}, B ${textB}`);
      tipHtmls.push(
        `<b>${esc(lbl)}</b><span><i class="k-a"></i>A: ${esc(textA)}</span><span><i class="k-b"></i>B: ${esc(textB)}</span>`,
      );
    }
  } else {
    const rows = r.intervals.rows;
    const paired = mode === 'throughput';
    n = rows.length;
    subtitle.textContent = `Интервал ${Math.round(r.intervals.bucketSec / 60)} мин · ${rows.length} интерв.`;
    legend.innerHTML = paired
      ? '<span><i class="k-b"></i>Поступило</span><span><i class="k-a"></i>Отгружено</span>'
      : `<span><i class="k-a"></i>${esc(metricSel.selectedOptions[0]?.textContent ?? '')}</span>`;

    labels = rows.map((row) => `${fmtIntervalClock(row.startSec)}–${fmtIntervalClock(row.endSec)}`);
    startClocks = rows.map((row) => fmtIntervalClock(row.startSec));
    const shippedSeries = rows.map((row) => pickVal(row));
    if (paired) {
      barLeft = rows.map((row) => row.arrived);
      barRight = shippedSeries;
      leftCls = 'b-b';
      rightCls = 'b-a';
    } else {
      barLeft = shippedSeries;
      barRight = null;
      leftCls = 'b-a';
      rightCls = 'b-b';
    }
    ariaLabels = rows.map((row, i) =>
      paired
        ? `${labels[i]}: поступило ${fmtVal(row.arrived)}, отгружено ${fmtVal(shippedSeries[i])}`
        : `${labels[i]}: ${fmtVal(shippedSeries[i])}`,
    );
    tipHtmls = rows.map((row, i) =>
      paired
        ? `<b>${esc(labels[i])}</b><span><i class="k-b"></i>Поступило: ${esc(fmtVal(row.arrived))}</span><span><i class="k-a"></i>Отгружено: ${esc(fmtVal(shippedSeries[i]))}</span>`
        : `<b>${esc(labels[i])}</b><span><i class="k-a"></i>${esc(fmtVal(shippedSeries[i]))}</span>`,
    );
  }

  const W = Math.max(320, svg.parentElement?.clientWidth || 640);
  const H = 250;
  const pad = { l: 48, r: 12, t: 12, b: 34 };
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute(
    'aria-label',
    cmp
      ? `Сравнение A и B: ${metricSel.selectedOptions[0]?.textContent ?? 'Пропускная способность'} по интервалам`
      : `${metricSel.selectedOptions[0]?.textContent ?? 'Пропускная способность'} по интервалам`,
  );
  svg.replaceChildren();
  tip.hidden = true;

  const allVals = [...barLeft, ...(barRight ?? [])].filter((v): v is number => v !== null && Number.isFinite(v));
  const maxVal = Math.max(1, ...allVals);
  const step = niceStep(maxVal / 4);
  const top = Math.ceil(maxVal / step) * step;
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
  const band = (W - pad.l - pad.r) / Math.max(1, n);

  const el = (tag: string, attrs: Record<string, string | number>, text?: string) => {
    const node = document.createElementNS(NS, tag);
    for (const k in attrs) node.setAttribute(k, String(attrs[k]));
    if (text !== undefined) node.textContent = text;
    svg.append(node);
    return node;
  };

  for (let v = 0; v <= top + 1e-9; v += step) {
    el('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v ? 'grid' : 'axis' });
    el('text', { x: pad.l - 8, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }, v.toLocaleString('ru-RU', { maximumFractionDigits: 2 }));
  }

  const every = Math.ceil(n / Math.max(1, Math.floor((W - pad.l - pad.r) / 68)));
  const drawBar = (x: number, w: number, v: number, cls: string) => {
    const y0 = y(0);
    const y1 = y(v);
    const rTop = Math.min(4, w / 2, Math.max(0, y0 - y1));
    const d =
      y0 - y1 < 0.5
        ? `M${x},${y0}h${w}`
        : `M${x},${y0}V${y1 + rTop}Q${x},${y1} ${x + rTop},${y1}H${x + w - rTop}Q${x + w},${y1} ${x + w},${y1 + rTop}V${y0}Z`;
    el('path', { class: y0 - y1 < 0.5 ? `${cls} zero` : cls, d });
  };

  for (let i = 0; i < n; i++) {
    const x0 = pad.l + i * band;
    if (barRight !== null) {
      const group = Math.min(56, band * 0.7);
      const w = Math.max(2, (group - 2) / 2);
      const gx = x0 + (band - (w * 2 + 2)) / 2;
      if (barLeft[i] !== null) drawBar(gx, w, barLeft[i]!, leftCls);
      if (barRight[i] !== null) drawBar(gx + w + 2, w, barRight[i]!, rightCls);
    } else {
      const w = Math.max(4, Math.min(40, band * 0.58));
      const gx = x0 + (band - w) / 2;
      if (barLeft[i] !== null) drawBar(gx, w, barLeft[i]!, leftCls);
    }

    if (i % every === 0) {
      el('text', { x: x0 + band / 2, y: H - pad.b + 18, class: 'tick', 'text-anchor': 'middle' }, startClocks[i]);
    }

    const hit = el('rect', {
      x: x0,
      y: pad.t,
      width: band,
      height: H - pad.t - pad.b,
      class: 'hit',
      tabindex: 0,
      'aria-label': ariaLabels[i],
    });

    const tipHtml = tipHtmls[i];
    const show = () => {
      tip.hidden = false;
      tip.innerHTML = tipHtml;
      tip.style.left = `${Math.min(84, Math.max(16, ((x0 + band / 2) / W) * 100))}%`;
      hit.classList.add('on');
    };
    const hide = () => {
      tip.hidden = true;
      hit.classList.remove('on');
    };
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('focus', show);
    hit.addEventListener('blur', hide);
  }
}

/* ---------- events ---------- */
$('kpi-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void loadRuns(runInput.value, runBInput.value);
});

bucketSel.addEventListener('change', () => recomputeAndRender());
metricSel.addEventListener('change', () => {
  if (currentReport) renderChart(currentReport, currentComparison);
});

const syncThresholdsFromInputs = (writeBack: boolean) => {
  thresholds = readThresholdInputs();
  saveThresholds(thresholds);
  if (writeBack) writeThresholdInputs(thresholds);
  else updateDefaultTags(thresholds);
  recomputeAndRender();
};

for (const input of Object.values(thInputs)) {
  input.addEventListener('input', () => syncThresholdsFromInputs(false));
  input.addEventListener('change', () => syncThresholdsFromInputs(true));
  input.addEventListener('blur', () => syncThresholdsFromInputs(true));
}

$('kpi-reset').addEventListener('click', () => {
  thresholds = { ...DEFAULT_THRESHOLDS };
  saveThresholds(thresholds);
  writeThresholdInputs(thresholds);
  recomputeAndRender();
});

addEventListener('resize', () => {
  if (currentReport) renderChart(currentReport, currentComparison);
});

/* ---------- initial URL bootstrap ---------- */
const initialParams = new URL(location.href).searchParams;
const initialRun = initialParams.get('run')?.trim() ?? '';
const initialRunB = initialParams.get('runB')?.trim() ?? '';
if (initialRun) runInput.value = initialRun;
if (initialRunB) runBInput.value = initialRunB;
if (initialRun || initialRunB) {
  void loadRuns(initialRun, initialRunB);
} else {
  runInput.value = SAMPLE_RUN_A;
  runBInput.value = SAMPLE_RUN_B;
  void loadRuns(SAMPLE_RUN_A, SAMPLE_RUN_B).then(() => {
    if (currentComparison) setStatus(`Пример: два сохранённых прогона. ${statusEl.textContent}`);
  });
}
