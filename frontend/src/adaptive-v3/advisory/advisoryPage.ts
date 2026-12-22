/**
 * «Рекомендации» (Advisory V3): read-only viewer for stored V3 offer-planning results (?plan=<64-hex>).
 * Never sends commands or mutating HTTP requests; confirmations and rejections are recorded locally
 * in localStorage (qoima.v3.advisory.decisions.v1) and can be exported as JSON.
 */
import { SAMPLE_PLAN } from '../auth/samples';
import './advisory.css';
import { setDataSource } from '../shell/sourceBadge';
import { currentSession } from '../auth/session';
import {
  buildAdvisoryExportPayload,
  canConfirmEvaluation,
  confirmDisabledReason,
  createDecisionEntry,
  DECISION_STORAGE_KEY,
  evaluationNullReason,
  evaluationStatusLabel,
  formatRationalPair,
  formatRawTicks,
  formatSecondsFromTicks,
  isSelectedEvaluation,
  isValidPlanId,
  latestDecisionForItem,
  loadOfferPlan,
  parseStoredDecisions,
  planStatusLabel,
  reasonText,
  type AdvisoryDecisionAction,
  type AdvisoryDecisionEntry,
  type LoadedOfferPlan,
  type PlacementEvaluation,
  type PlacementOperation,
} from './advisoryOffer';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const VIEWER_ROLE = 'наблюдатель';
const VIEWER_READONLY_REASON = 'Роль наблюдателя — только просмотр';
const isViewerRole = (): boolean => currentSession()?.role === VIEWER_ROLE;

const planInput = $<HTMLInputElement>('adv-plan-id');
const statusEl = $('adv-status');

let loadedPlan: LoadedOfferPlan | null = null;
let decisions: AdvisoryDecisionEntry[] = loadStoredDecisions();
let loadToken = 0;

function setStatus(text: string, kind: 'ok' | 'error' | 'busy' = 'ok'): void {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

function loadStoredDecisions(): AdvisoryDecisionEntry[] {
  try {
    return parseStoredDecisions(localStorage.getItem(DECISION_STORAGE_KEY));
  } catch {
    return [];
  }
}

function saveStoredDecisions(entries: readonly AdvisoryDecisionEntry[]): void {
  try {
    localStorage.setItem(DECISION_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

function friendlyError(err: unknown, planningId: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'PLAN_ID_INVALID') {
    return 'Некорректный planning_id: требуется ровно 64 строчных hex-символа (0-9, a-f). Запрос к API не выполнялся.';
  }
  if (msg.startsWith('PLAN_HTTP_404')) {
    return `План «${planningId.slice(0, 12)}…» или его файл decision.json не найден (404).`;
  }
  if (msg.startsWith('PLAN_HTTP_')) {
    const code = msg.split(':')[0].slice('PLAN_HTTP_'.length);
    return `API ответил ошибкой HTTP ${code} при чтении плана.`;
  }
  if (msg === 'PLAN_DECISION_HASH_MISMATCH' || msg === 'PLAN_DECISION_SHA256_MISMATCH') {
    return 'Ошибка проверки целостности: sha256 файла decision.json не совпадает с plan_id.';
  }
  if (msg === 'PLAN_DECISION_BYTES_MISMATCH') {
    return 'Ошибка проверки целостности: размер файла decision.json не совпадает с манифестом files[].';
  }
  if (msg === 'PLAN_DECISION_LINKAGE_MISMATCH' || msg === 'PLAN_ID_MISMATCH') {
    return 'Ошибка связности: метаданные decision.json не совпадают с ответом /result.';
  }
  if (msg === 'PLAN_INVARIANT_MISMATCH') {
    return 'Нарушены инварианты рекомендательного режима (engine_calls=0, operational_admission=false).';
  }
  return 'API недоступен. Запустите бэкенд V3 и повторите загрузку плана.';
}

async function loadPlan(rawId: string): Promise<void> {
  const trimmed = rawId.trim();
  const mine = ++loadToken;
  if (!trimmed) {
    setStatus('Укажите 64-символьный hex planning_id.', 'error');
    return;
  }
  if (!isValidPlanId(trimmed)) {
    setStatus(friendlyError(RangeError('PLAN_ID_INVALID'), trimmed), 'error');
    return;
  }
  setStatus(`Загружаем план ${trimmed.slice(0, 12)}…`, 'busy');
  try {
    const loaded = await loadOfferPlan(trimmed);
    if (mine !== loadToken) return;
    loadedPlan = loaded;

    const url = new URL(location.href);
    if (url.searchParams.get('plan') !== trimmed) {
      url.searchParams.set('plan', trimmed);
      history.replaceState(null, '', url.toString());
    }

    const badge = setDataSource('run', `план ${trimmed.slice(0, 8)}`);
    badge.title = `Расчёт · план ${trimmed} (plan_id ${loaded.result.plan_id}). ${badge.title}`;

    renderPlan(loaded);
    renderDecisionLog();

    const hashNote = loaded.sha256Verified ? 'sha256 decision.json подтверждён' : 'plan_id сверен с files[]';
    setStatus(
      `Загружен план ${trimmed.slice(0, 12)}… · ${planStatusLabel(loaded.result.status).toLowerCase()}: ${reasonText(loaded.result.selection_reason)} · ${hashNote}.`,
      'ok',
    );
  } catch (err) {
    if (mine !== loadToken) return;
    setStatus(friendlyError(err, trimmed), 'error');
  }
}

function renderCostRow(label: string, ticks: number | null, nullReason: string, signed = false, highlight = false): string {
  if (ticks === null) {
    return `<tr>
      <th scope="row">${esc(label)}</th>
      <td class="n">—<span class="adv-subcell">${esc(nullReason)}</span></td>
      <td class="n">—</td>
    </tr>`;
  }
  const cls = highlight ? (ticks > 0 ? ' adv-net-pos' : ticks < 0 ? ' adv-net-neg' : '') : '';
  return `<tr>
    <th scope="row">${esc(label)}</th>
    <td class="n${cls}" data-metric-sec="${esc(label)}">${esc(formatSecondsFromTicks(ticks, { signed }))}</td>
    <td class="n${cls}" data-ticks="${esc(formatRawTicks(ticks))}"><code>${esc(formatRawTicks(ticks))}</code></td>
  </tr>`;
}

function renderLegsTable(title: string, ops: readonly PlacementOperation[]): string {
  const rows = ops
    .map((op) => {
      const routeInfo = op.route
        ? `${op.route.node_ids.length} узл.${op.route.length_m ? ` · ${formatRationalPair(op.route.length_m, 2)} м` : ''}`
        : 'на месте';
      return `<tr>
        <td><code>${esc(op.kind)}</code></td>
        <td class="n">${esc(formatSecondsFromTicks(op.ticks))}</td>
        <td class="n"><code>${esc(formatRawTicks(op.ticks))}</code></td>
        <td>${esc(routeInfo)}</td>
      </tr>`;
    })
    .join('');
  return `<h4>${esc(title)} (${ops.length})</h4>
    <div class="adv-table-wrap">
      <table class="adv-table">
        <thead><tr><th>Операция</th><th class="n">Время</th><th class="n">Тики</th><th>Маршрут</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function renderEvaluationCard(loaded: LoadedOfferPlan, ev: PlacementEvaluation, index: number): string {
  const c = ev.candidate;
  const cost = ev.cost;
  const nullReason = evaluationNullReason(ev);
  const confirmable = canConfirmEvaluation(loaded, ev);
  const viewerReadOnly = isViewerRole();
  const isSelected = isSelectedEvaluation(loaded, ev);
  const disabledReason = confirmDisabledReason(loaded, ev);
  const latest = latestDecisionForItem(decisions, loaded.result.planning_id, loaded.result.plan_id, index);

  const huSummary = ev.hu
    ? `SKU <code>${esc(ev.hu.sku_id)}</code> · ${esc(ev.hu.archetype_id)} · ${esc(ev.hu.quantity_units)} шт. · ${esc(formatRationalPair(ev.hu.gross_mass_kg, 2))} кг`
    : `— (${esc(nullReason)})`;

  const offerSummary = ev.affected_offer
    ? `<code>${esc(ev.affected_offer.job_id)}</code> · порт <code>${esc(ev.affected_offer.port_id)}</code> · SKU <code>${esc(ev.affected_offer.sku_id)}</code> · ${esc(ev.affected_offer.quantity_units)} шт. · t=${esc(formatSecondsFromTicks(ev.affected_offer.arrival_tick))} (<code>${esc(formatRawTicks(ev.affected_offer.arrival_tick))}</code> тик.)`
    : `— (${esc(nullReason)})`;

  const actorSummary = `<code>${esc(c.actor.actor_id)}</code> · база <code>${esc(c.actor.home_node_id)}</code> · скорость ${esc(formatRationalPair(c.actor.speed_m_s, 2))} м/с · макс. ${esc(formatRationalPair(c.actor.max_gross_kg, 2))} кг`;

  const latestBadge = latest
    ? `<span class="adv-pill" data-kind="${esc(latest.action)}" data-local-decision="${esc(latest.action)}">${
        latest.action === 'confirmed' ? 'Подтверждено локально' : 'Отклонено локально'
      }${latest.reason ? `: ${esc(latest.reason)}` : ''}</span>`
    : '<span class="adv-pill" data-local-decision="none">Решение не зафиксировано</span>';

  const confirmNote = viewerReadOnly
    ? disabledReason
      ? `${VIEWER_READONLY_REASON}. ${disabledReason}`
      : VIEWER_READONLY_REASON
    : (disabledReason ?? 'Локальная фиксация в этом браузере; команды на склад не отправляются.');
  const canConfirm = confirmable && !viewerReadOnly;

  const legsDetails = cost
    ? `<details class="adv-detail">
        <summary>Детализация этапов расчёта (relocation: ${cost.relocation.length}, baseline: ${cost.baseline.length}, adapted: ${cost.adapted.length})</summary>
        ${renderLegsTable('Перемещение (relocation)', cost.relocation)}
        ${renderLegsTable('Базовый цикл клиента (baseline)', cost.baseline)}
        ${renderLegsTable('Цикл после перемещения (adapted)', cost.adapted)}
      </details>`
    : '';

  return `<article class="adv-eval" data-eval-index="${index}" data-eval-status="${esc(ev.status)}" data-selected="${isSelected}">
    <div class="adv-eval-head">
      <div>
        <h3>#${index + 1} · <code>${esc(c.hu_id)}</code></h3>
        <p class="adv-note"><code>${esc(c.from_slot_id)}</code> → <code>${esc(c.to_slot_id)}</code></p>
      </div>
      <div class="adv-eval-badges">
        <span class="adv-pill" data-kind="${esc(ev.status)}">${esc(evaluationStatusLabel(ev.status))}</span>
        ${isSelected ? '<span class="adv-pill" data-kind="planned">Выбран планом</span>' : ''}
        ${latestBadge}
      </div>
    </div>

    <dl class="adv-meta-grid">
      <div class="adv-meta-item">
        <dt>Грузовая единица (ГЕ)</dt>
        <dd>${huSummary}</dd>
      </div>
      <div class="adv-meta-item">
        <dt>Исполнитель</dt>
        <dd>${actorSummary}</dd>
      </div>
      <div class="adv-meta-item">
        <dt>Откуда → Куда</dt>
        <dd><code>${esc(c.from_slot_id)}</code> → <code>${esc(c.to_slot_id)}</code></dd>
      </div>
      <div class="adv-meta-item">
        <dt>Затронутое предложение (affected_offer)</dt>
        <dd>${offerSummary}</dd>
      </div>
    </dl>

    <ul class="adv-reason-list" aria-label="Причины бэкенда">
      ${ev.reasons.map((r) => `<li data-backend-reason="${esc(r)}">${esc(reasonText(r))}</li>`).join('')}
    </ul>

    <div class="adv-table-wrap">
      <table class="adv-table" aria-label="Расчёт стоимости перемещения">
        <thead>
          <tr>
            <th>Показатель бэкенда</th>
            <th class="n">Секунды (1 000 000 тиков = 1 с)</th>
            <th class="n">Тики (бэкенд)</th>
          </tr>
        </thead>
        <tbody>
          ${renderCostRow('Базовый цикл (baseline)', cost?.baseline_ticks ?? null, nullReason)}
          ${renderCostRow('Адаптированный цикл (adapted)', cost?.adapted_ticks ?? null, nullReason)}
          ${renderCostRow('Валовая экономия (gross_saving)', cost?.gross_saving_ticks ?? null, nullReason, true)}
          ${renderCostRow('Затраты на перемещение (relocation)', cost?.relocation_ticks ?? null, nullReason)}
          ${renderCostRow('Чистый эффект (net_saving)', cost?.net_saving_ticks ?? null, nullReason, true, true)}
        </tbody>
      </table>
    </div>

    ${legsDetails}

    <div class="adv-actions">
      <div class="adv-action-row">
        <input
          type="text"
          class="adv-reason-input"
          data-reason-for="${index}"
          placeholder="Комментарий / причина решения (опционально)"
          aria-label="Причина решения по кандидату ${index + 1}"
          value="${esc(latest?.reason ?? '')}"
        />
        <button
          type="button"
          class="adv-btn-confirm"
          data-action="confirmed"
          data-index="${index}"
          ${canConfirm ? '' : 'disabled'}
          title="${esc(confirmNote)}"
        >Подтвердить</button>
        <button
          type="button"
          class="adv-btn-reject"
          data-action="rejected"
          data-index="${index}"
          ${viewerReadOnly ? `disabled title="${esc(VIEWER_READONLY_REASON)}"` : ''}
        >Отклонить</button>
      </div>
      <p class="adv-action-hint"${disabledReason || viewerReadOnly ? ' data-confirm-disabled-reason="true"' : ''}${viewerReadOnly ? ' data-viewer-readonly="true"' : ''}>${esc(confirmNote)}</p>
    </div>
  </article>`;
}

function renderPlan(loaded: LoadedOfferPlan): void {
  $('adv-empty').hidden = true;
  $('adv-result').hidden = false;

  const r = loaded.result;
  const d = loaded.decision;

  const statusVal = $('adv-val-status');
  statusVal.textContent = r.status;
  $('adv-sub-status').textContent = planStatusLabel(r.status);

  $('adv-val-reason').textContent = r.selection_reason;
  $('adv-sub-reason').textContent = reasonText(r.selection_reason).replace(` (${r.selection_reason})`, '');

  $('adv-val-unallocated').textContent = String(r.unallocated_offers);
  $('adv-sub-unallocated').textContent = 'не обеспечено исходным остатком';

  $('adv-val-evals').textContent = String(d.evaluations.length);
  $('adv-sub-evals').textContent = loaded.sha256Verified
    ? 'sha256(decision.json) == plan_id'
    : 'plan_id сверен с files[]';

  const pill = $('adv-plan-pill');
  pill.dataset.kind = r.status;
  pill.textContent = planStatusLabel(r.status);

  const list = $('adv-eval-list');
  if (d.evaluations.length === 0) {
    list.innerHTML = `<article class="adv-eval" data-eval-empty="true">
      <h3>Кандидаты на перемещение отсутствуют</h3>
      <p class="adv-note">Бэкенд вернул пустой список <code>evaluations</code> (<code>selection_reason: ${esc(r.selection_reason)}</code>, <code>no_op: ${esc(String(d.no_op))}</code>). Команды на склад не формируются.</p>
    </article>`;
  } else {
    list.innerHTML = d.evaluations.map((ev, i) => renderEvaluationCard(loaded, ev, i)).join('');
  }

  // Provenance & artifact hashes
  const hashEntries: [string, string][] = [
    ['planning_id', r.planning_id],
    ['request_id', r.request_id],
    ['plan_id (decision.json sha256)', r.plan_id],
    ['semantic_bundle_id', r.semantic_bundle_id],
    ['manifest_sha256', r.manifest_sha256],
    ['forecast_id', d.forecast_id],
    ['projection_id', d.projection_id],
    ['stock_input_hash', d.stock_input_hash],
    ['source_stock_hash', loaded.sourceStockHash ?? '—'],
    ['decision.json (размер / проверка)', `${loaded.decisionFile.bytes} байт · ${loaded.sha256Verified ? 'sha256 подтверждён' : 'проверено по plan_id'}`],
  ];
  $('adv-hashes').innerHTML = hashEntries
    .map(
      ([k, v]) => `<div class="adv-meta-item">
        <dt>${esc(k)}</dt>
        <dd><code>${esc(v)}</code></dd>
      </div>`,
    )
    .join('');

  $('adv-files-body').innerHTML = r.files
    .map(
      (f) => `<tr>
        <td><code>${esc(f.path)}</code></td>
        <td class="n">${esc(f.bytes)}</td>
        <td><code>${esc(f.sha256)}</code></td>
      </tr>`,
    )
    .join('');
}

function renderDecisionLog(): void {
  const currentPlanningId = loadedPlan?.result.planning_id ?? null;
  const visibleEntries = currentPlanningId
    ? decisions.filter((d) => d.planning_id === currentPlanningId)
    : decisions;

  $('adv-log-count').textContent = currentPlanningId
    ? `Записей по этому плану: ${visibleEntries.length} (всего локально: ${decisions.length})`
    : `Всего локальных записей в браузере: ${decisions.length}`;

  const body = $('adv-log-body');
  if (visibleEntries.length === 0) {
    body.innerHTML = `<tr><td colspan="5" class="adv-muted">Локальный журнал пуст. Решения «Подтвердить» / «Отклонить» сохраняются только в этом браузере (<code>${esc(DECISION_STORAGE_KEY)}</code>).</td></tr>`;
    return;
  }
  body.innerHTML = [...visibleEntries]
    .reverse()
    .map((entry) => {
      const actionLabel = entry.action === 'confirmed' ? 'Подтверждено' : 'Отклонено';
      return `<tr data-log-action="${esc(entry.action)}">
        <td><code>${esc(entry.recorded_at)}</code></td>
        <td><span class="adv-pill" data-kind="${esc(entry.action)}">${esc(actionLabel)}</span></td>
        <td><code>${esc(entry.hu_id)}</code><span class="adv-subcell"><code>${esc(entry.from_slot_id)}</code> → <code>${esc(entry.to_slot_id)}</code></span></td>
        <td>${entry.reason ? esc(entry.reason) : '<span class="adv-muted">—</span>'}</td>
        <td><code>${esc(entry.plan_id.slice(0, 12))}…</code><span class="adv-subcell">local_only · commands_sent: false</span></td>
      </tr>`;
    })
    .join('');
}

function recordLocalDecision(index: number, action: AdvisoryDecisionAction): void {
  if (!loadedPlan || isViewerRole()) return;
  const ev = loadedPlan.decision.evaluations[index];
  if (!ev) return;
  if (action === 'confirmed' && !canConfirmEvaluation(loadedPlan, ev)) return;

  const input = document.querySelector<HTMLInputElement>(`[data-reason-for="${index}"]`);
  const reason = input ? input.value : '';
  const entry = createDecisionEntry(loadedPlan, index, action, reason);
  decisions = [...decisions, entry];
  saveStoredDecisions(decisions);
  renderPlan(loadedPlan);
  renderDecisionLog();
  setStatus(
    `Локально зафиксировано (${action === 'confirmed' ? 'Подтверждено' : 'Отклонено'}) для ${ev.candidate.hu_id}. Команды на склад не отправлялись.`,
    'ok',
  );
}

function exportDecisionsJson(): void {
  const payload = buildAdvisoryExportPayload(loadedPlan, decisions);
  const text = JSON.stringify(payload, null, 2) + '\n';
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const slug = loadedPlan ? loadedPlan.result.planning_id.slice(0, 12) : 'local';
  a.href = url;
  a.download = `advisory-decisions-${slug}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(
    `Экспортирован локальный JSON (${decisions.length} записей, mode: advisory, commands_sent: false).`,
    'ok',
  );
}

function clearLocalDecisions(): void {
  decisions = [];
  saveStoredDecisions(decisions);
  if (loadedPlan) renderPlan(loadedPlan);
  renderDecisionLog();
  setStatus('Локальный журнал решений в этом браузере очищен.', 'ok');
}

/* ---------- events & boot ---------- */
$<HTMLFormElement>('adv-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void loadPlan(planInput.value);
});

$('adv-eval-list').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-action][data-index]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action as AdvisoryDecisionAction;
  const index = Number(btn.dataset.index);
  if ((action === 'confirmed' || action === 'rejected') && Number.isInteger(index)) {
    recordLocalDecision(index, action);
  }
});

$('adv-export-json').addEventListener('click', () => {
  exportDecisionsJson();
});

$('adv-clear-log').addEventListener('click', () => {
  clearLocalDecisions();
});

renderDecisionLog();

const params = new URLSearchParams(location.search);
const initialPlan = params.get('plan');
if (initialPlan !== null) {
  planInput.value = initialPlan;
  void loadPlan(initialPlan);
} else {
  void loadPlan(SAMPLE_PLAN).then(() => {
    if (loadedPlan) setStatus(`Пример: сохранённый план. ${statusEl.textContent}`);
  });
}
