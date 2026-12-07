import './twinControlTower.css';
import {
 computeControlTowerModel,
 FLEET_EMPTY_HINT,
 type ControlAlertItem,
 type ControlAlertLevel,
 type ControlCopy,
 type ControlDispatcherModel,
 type ControlDispatcherWhy,
 type ControlFleetRow,
 type ControlKpiItem,
 type ControlTowerSnapshot,
} from './twinControlKpi';
import type {Variant} from './twinScenario';

export interface ControlTowerOptions{
 host:HTMLElement;
 button:HTMLButtonElement;
 getSnapshot:()=>ControlTowerSnapshot;
 onToggle:(open:boolean)=>void;
 onFocusZone:(zoneId:string,variant:Variant)=>void;
 onHoverZone?:(zoneId:string|null,variant:Variant)=>void;
 onFocusPoint?:(position:[number,number,number],variant:Variant)=>void;
}

export interface ControlTowerHandle{
 readonly element:HTMLElement;
 isOpen:()=>boolean;
 setOpen:(open:boolean)=>void;
 getCopy:()=>ControlCopy;
 setCopy:(copy:ControlCopy)=>void;
 refresh:(force?:boolean)=>void;
 dispose:()=>void;
}

type AlertFilter='all'|ControlAlertLevel;

const UPDATE_INTERVAL_MS=250; // ~4 Hz max while playing
const CHEVRON_SVG='<svg class="tw-ct-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.25L8 9.75L11.5 6.25" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CLOSE_SVG='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';

const esc=(s:string)=>s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!));
const safeDomId=(s:string)=>s.replace(/[^a-zA-Z0-9_-]/g,'_');


function renderWhyBlock(whyId:string,why:ControlDispatcherWhy,isOpen:boolean):string{
 const inputsHtml=why.inputs.length
  ?`<table class="tw-ct-why-tbl">
     <thead><tr><th>Параметр</th><th>Значение</th><th>Источник</th></tr></thead>
     <tbody>
      ${why.inputs.map(inp=>`
       <tr>
        <td>${esc(inp.label)}</td>
        <td class="tw-ct-why-val">${esc(inp.valueText)}</td>
        <td class="tw-ct-why-src"><code>${esc(inp.source)}</code></td>
       </tr>
      `).join('')}
     </tbody>
    </table>`
  :'<p class="tw-ct-why-text tw-ct-why-muted">Входные данные не указаны.</p>';
 return `
  <div class="tw-ct-why-body" id="${esc(whyId)}"${isOpen?'':' hidden'}>
   <ol class="tw-ct-why-steps">
    <li class="tw-ct-why-step">
     <span class="tw-ct-why-label">Входные данные</span>
     ${inputsHtml}
    </li>
    <li class="tw-ct-why-step">
     <span class="tw-ct-why-label">Правило</span>
     <p class="tw-ct-why-text">${esc(why.rule)}</p>
    </li>
    <li class="tw-ct-why-step">
     <span class="tw-ct-why-label">Результат</span>
     <p class="tw-ct-why-text">${esc(why.result)}</p>
    </li>
   </ol>
  </div>
 `;
}

export function createControlTower(options:ControlTowerOptions):ControlTowerHandle{
 const {host,button,getSnapshot,onToggle,onFocusZone,onHoverZone,onFocusPoint}=options;

 const panel=document.createElement('aside');
 panel.id='tw-ct';
 panel.className='tw-ct';
 panel.dataset.open='false';
 panel.tabIndex=-1;
 panel.setAttribute('aria-label','Центр управления');
 panel.setAttribute('inert','');

 panel.innerHTML=`
  <section class="tw-ct-card tw-ct-header" aria-label="Заголовок центра управления">
   <div class="tw-ct-header-top">
    <div class="tw-ct-title-wrap">
     <h2 class="tw-ct-title">Центр управления · <span class="tw-ct-code" data-ct-code data-copy="A">A</span></h2>
    </div>
    <div class="tw-ct-header-actions">
     <div class="tw-ct-switch" role="group" aria-label="Переключатель копии склада">
      <button type="button" class="tw-ct-copy-btn" data-ct-copy="A" data-copy-code="A" aria-pressed="true">A</button>
      <button type="button" class="tw-ct-copy-btn" data-ct-copy="B" data-copy-code="B" aria-pressed="false">B</button>
     </div>
     <button type="button" class="tw-x tw-ct-close" data-ct-close aria-label="Закрыть центр управления">${CLOSE_SVG}</button>
    </div>
   </div>
   <div class="tw-ct-meta">
    <span class="tw-ct-subtitle" data-ct-subtitle>Как сейчас (ручной склад)</span>
    <span class="tw-ct-clock" data-ct-clock>--:--</span>
   </div>
   <div class="tw-ct-honesty">
    <span class="tw-ct-honesty-dot" aria-hidden="true"></span>
    <span>Синтетическая модель · демонстрация</span>
   </div>
  </section>

  <section class="tw-ct-card tw-ct-status" data-ct-status data-state="loading" role="status" aria-live="polite" hidden>
   <strong class="tw-ct-status-title" data-ct-status-title>Снимок модели подготавливается</strong>
   <p data-ct-status-text></p>
  </section>

  <section class="tw-ct-card" data-ct-section="kpi" aria-label="Показатели смены">
   <button type="button" class="tw-ct-sec-head" data-ct-collapse="kpi" aria-expanded="true" aria-controls="tw-ct-sec-kpi">
    <span class="tw-ct-sec-left"><span class="tw-ct-sec-title">Показатели смены</span></span>
    <span class="tw-ct-sec-right"><span class="tw-ct-tag">Измерено моделью</span>${CHEVRON_SVG}</span>
   </button>
   <div class="tw-ct-sec-body" id="tw-ct-sec-kpi">
    <div class="tw-ct-kpi-grid" data-ct-kpi-grid></div>
    <div class="tw-ct-kpi-detail" id="tw-ct-kpi-detail" data-ct-kpi-detail role="region" aria-label="Формула и источник показателя" aria-live="polite" hidden></div>
   </div>
  </section>

  <section class="tw-ct-card" data-ct-section="dispatcher" aria-label="Диспетчер (правила)">
   <button type="button" class="tw-ct-sec-head" data-ct-collapse="dispatcher" aria-expanded="true" aria-controls="tw-ct-sec-dispatcher">
    <span class="tw-ct-sec-left"><span class="tw-ct-sec-title">Диспетчер (правила)</span><span class="tw-ct-sec-count" data-ct-disp-count></span></span>
    <span class="tw-ct-sec-right"><span class="tw-ct-tag">Измерено моделью</span>${CHEVRON_SVG}</span>
   </button>
   <div class="tw-ct-sec-body" id="tw-ct-sec-dispatcher" data-ct-disp-body></div>
  </section>

  <section class="tw-ct-card" data-ct-section="alerts" aria-label="Лента тревог и событий">
   <button type="button" class="tw-ct-sec-head" data-ct-collapse="alerts" aria-expanded="true" aria-controls="tw-ct-sec-alerts">
    <span class="tw-ct-sec-left"><span class="tw-ct-sec-title">Тревоги и события</span><span class="tw-ct-sec-count" data-ct-alerts-count></span></span>
    <span class="tw-ct-sec-right"><span class="tw-ct-tag">Измерено моделью</span>${CHEVRON_SVG}</span>
   </button>
   <div class="tw-ct-sec-body" id="tw-ct-sec-alerts">
    <div class="tw-ct-filters" role="group" aria-label="Фильтр уровня событий">
     <button type="button" class="tw-ct-filter" data-ct-filter="all" aria-pressed="true">Все</button>
     <button type="button" class="tw-ct-filter" data-ct-filter="sos" aria-pressed="false">SOS</button>
     <button type="button" class="tw-ct-filter" data-ct-filter="warn" aria-pressed="false">Внимание</button>
     <button type="button" class="tw-ct-filter" data-ct-filter="ok" aria-pressed="false">Решено</button>
    </div>
    <div class="tw-ct-alerts" data-ct-alerts-list></div>
   </div>
  </section>

  <section class="tw-ct-card" data-ct-section="fleet" aria-label="Флот роботов">
   <button type="button" class="tw-ct-sec-head" data-ct-collapse="fleet" aria-expanded="true" aria-controls="tw-ct-sec-fleet">
    <span class="tw-ct-sec-left"><span class="tw-ct-sec-title">Флот роботов</span><span class="tw-ct-sec-count" data-ct-fleet-count></span></span>
    <span class="tw-ct-sec-right"><span class="tw-ct-tag">Измерено моделью</span>${CHEVRON_SVG}</span>
   </button>
   <div class="tw-ct-sec-body" id="tw-ct-sec-fleet" data-ct-fleet-body></div>
  </section>
 `;

 host.append(panel);

 const codeEl=panel.querySelector<HTMLElement>('[data-ct-code]')!;
 const subtitleEl=panel.querySelector<HTMLElement>('[data-ct-subtitle]')!;
 const clockEl=panel.querySelector<HTMLElement>('[data-ct-clock]')!;
 const copyBtns=[...panel.querySelectorAll<HTMLButtonElement>('[data-ct-copy]')];
 const closeBtn=panel.querySelector<HTMLButtonElement>('[data-ct-close]')!;
 const statusCard=panel.querySelector<HTMLElement>('[data-ct-status]')!;
 const statusTitleEl=panel.querySelector<HTMLElement>('[data-ct-status-title]')!;
 const statusTextEl=panel.querySelector<HTMLElement>('[data-ct-status-text]')!;
 const dataSections=[...panel.querySelectorAll<HTMLElement>('[data-ct-section]')];
 const kpiGrid=panel.querySelector<HTMLElement>('[data-ct-kpi-grid]')!;
 const kpiDetail=panel.querySelector<HTMLElement>('[data-ct-kpi-detail]')!;
 const dispCountEl=panel.querySelector<HTMLElement>('[data-ct-disp-count]')!;
 const dispBody=panel.querySelector<HTMLElement>('[data-ct-disp-body]')!;
 const alertsCountEl=panel.querySelector<HTMLElement>('[data-ct-alerts-count]')!;
 const filterBtns=[...panel.querySelectorAll<HTMLButtonElement>('[data-ct-filter]')];
 const alertsList=panel.querySelector<HTMLElement>('[data-ct-alerts-list]')!;
 const fleetCountEl=panel.querySelector<HTMLElement>('[data-ct-fleet-count]')!;
 const fleetBody=panel.querySelector<HTMLElement>('[data-ct-fleet-body]')!;

 let open=false;
 let copy:ControlCopy='A';
 let alertFilter:AlertFilter='all';
 let expandedKpiId:string|null=null;
 let focusedAlertId:string|null=null;
 let focusedDispAlertId:string|null=null;
 let selectedRobotId:string|null=null;
 let dispRulesExpanded=false;
 const expandedWhyKeys=new Set<string>();
 let lastRenderMs=-Infinity;
 let lastKpiIds='';
 let lastKpiDetailKey='';
 let lastDispatcherKey='';
 let lastAlertsKey='';
 let lastFleetKey='';
 let currentKpis:ControlKpiItem[]=[];
 let currentAlerts:ControlAlertItem[]=[];
 let currentFleet:ControlFleetRow[]=[];

 const variantForCopy=():Variant=>copy==='A'?'A':'B';

 function renderKpiDetail(){
  const kpi=expandedKpiId?currentKpis.find(k=>k.id===expandedKpiId):null;
  if(!kpi){
   if(!kpiDetail.hidden){kpiDetail.hidden=true;kpiDetail.replaceChildren();lastKpiDetailKey='';}
   return;
  }
  const key=`${kpi.id}|${kpi.display}|${kpi.unit}|${kpi.source}|${kpi.formula}`;
  if(key===lastKpiDetailKey&&!kpiDetail.hidden)return;
  lastKpiDetailKey=key;
  kpiDetail.hidden=false;
  kpiDetail.innerHTML=`
   <div class="tw-ct-kpi-detail-head">
    <b>${esc(kpi.label)} · ${esc(kpi.display)}${kpi.unit&&kpi.display!=='—'&&!kpi.display.endsWith('%')?` ${esc(kpi.unit)}`:''}</b>
    <button type="button" class="tw-ct-kpi-detail-close" data-ct-kpi-close aria-label="Скрыть формулу">Скрыть</button>
   </div>
   <p class="tw-ct-kpi-formula">${esc(kpi.formula)}</p>
   <p class="tw-ct-kpi-src"><span>Источник:</span><code>${esc(kpi.source)}</code></p>
  `;
 }

 function renderKpis(kpis:ControlKpiItem[]){
  currentKpis=kpis;
  const idsKey=kpis.map(k=>`${k.id}:${k.wide?'w':'n'}`).join(',');
  if(idsKey!==lastKpiIds){
   lastKpiIds=idsKey;
   kpiGrid.innerHTML=kpis.map(k=>`
    <button type="button" class="tw-ct-kpi" data-kpi-id="${esc(k.id)}"${k.wide?' data-wide="true"':''} aria-expanded="${String(expandedKpiId===k.id)}" aria-controls="tw-ct-kpi-detail" title="${esc(k.formula)} Источник: ${esc(k.source)}">
     <span class="tw-ct-kpi-top"><span class="tw-ct-kpi-label">${esc(k.label)}</span></span>
     <span class="tw-ct-kpi-row"><span class="tw-ct-kpi-val" data-kpi-val data-tone="${k.tone}">${esc(k.display)}</span><span class="tw-ct-kpi-sub" data-kpi-sub>${esc(k.sub)}</span></span>
    </button>
   `).join('');
  }else{
   const tiles=kpiGrid.querySelectorAll<HTMLButtonElement>('.tw-ct-kpi');
   kpis.forEach((k,i)=>{
    const tile=tiles[i];
    if(!tile)return;
    const expanded=String(expandedKpiId===k.id);
    if(tile.getAttribute('aria-expanded')!==expanded)tile.setAttribute('aria-expanded',expanded);
    const tip=`${k.formula} Источник: ${k.source}`;
    if(tile.title!==tip)tile.title=tip;
    const valEl=tile.querySelector<HTMLElement>('[data-kpi-val]')!;
    if(valEl.textContent!==k.display)valEl.textContent=k.display;
    if(valEl.dataset.tone!==k.tone)valEl.dataset.tone=k.tone;
    const subEl=tile.querySelector<HTMLElement>('[data-kpi-sub]')!;
    if(subEl.textContent!==k.sub)subEl.textContent=k.sub;
   });
  }
  renderKpiDetail();
 }

 function renderAlerts(alerts:ControlAlertItem[],copyCode:'A'|'B'|'C'){
  currentAlerts=alerts;
  const countText=alerts.length?String(alerts.length):'0';
  if(alertsCountEl.textContent!==countText)alertsCountEl.textContent=countText;

  const filtered=alertFilter==='all'?alerts:alerts.filter(a=>a.level===alertFilter);
  const key=JSON.stringify([copyCode,alertFilter,focusedAlertId,filtered.map(a=>[a.id,a.level,a.timeLabel,a.zone_id,a.action,a.reaction_s])]);
  if(key===lastAlertsKey)return;
  lastAlertsKey=key;

  if(!filtered.length){
   const msg=alerts.length===0
    ?`В копии ${copyCode} активных тревог нет — участки под контролем.`
    :`Нет событий выбранного уровня в копии ${copyCode}.`;
   alertsList.innerHTML=`<div class="tw-ct-empty">${esc(msg)}</div>`;
   return;
  }

  alertsList.innerHTML=filtered.map(a=>{
   const pressed=focusedAlertId===a.id;
   const actionLine=a.action
    ?`<div class="tw-ct-alert-action">Действие системы: ${esc(a.action)}${a.reaction_s!==null?` · ${a.reaction_s} с`:''}</div>`
    :'';
   return `
    <button type="button" class="tw-ct-alert" data-alert-id="${esc(a.id)}" data-zone="${esc(a.zone_id)}" aria-pressed="${String(pressed)}">
     <span class="tw-ct-alert-top">
      <span class="tw-ct-alert-left">
       <span class="tw-ct-lvl" data-level="${a.level}">${esc(a.levelLabel)}</span>
       <span class="tw-ct-alert-zone" title="${esc(a.zoneLabel)} (${esc(a.zone_id)})">${esc(a.zoneLabel)}</span>
      </span>
      <span class="tw-ct-alert-time">${esc(a.timeLabel)}</span>
     </span>
     <span class="tw-ct-alert-title">${esc(a.title)}</span>
     <span class="tw-ct-alert-text">${esc(a.text)}</span>
     ${actionLine}
    </button>
   `;
  }).join('');
 }

 function renderFleet(fleet:ControlFleetRow[],hasRobots:boolean,secondCopyCode:'B'|'C',fleetSummaryText:string){
  currentFleet=fleet;
  if(fleetCountEl.textContent!==fleetSummaryText)fleetCountEl.textContent=fleetSummaryText;

  const key=JSON.stringify([copy,hasRobots,secondCopyCode,selectedRobotId,fleet.map(r=>[r.id,r.kindLabel,r.taskLabel,r.batteryPct,r.phaseLabel,r.phaseTone])]);
  if(key===lastFleetKey)return;
  lastFleetKey=key;

  if(!hasRobots){
   fleetBody.innerHTML=`<div class="tw-ct-empty"><span>${esc(FLEET_EMPTY_HINT)}</span></div>`;
   return;
  }
  if(copy==='A'){
   fleetBody.innerHTML=`
    <div class="tw-ct-empty">
     <span>В копии A роботы не задействованы: ручной склад и штатная техника.</span>
     <button type="button" class="tw-ct-jump" data-ct-jump-second>Перейти к копии ${esc(secondCopyCode)}</button>
    </div>
   `;
   return;
  }
  if(!fleet.length){
   fleetBody.innerHTML=`<div class="tw-ct-empty"><span>В снимке копии ${esc(secondCopyCode)} нет активных роботов.</span></div>`;
   return;
  }

  fleetBody.innerHTML=`
   <div class="tw-ct-fleet-wrap">
    <table class="tw-ct-fleet">
     <thead>
      <tr><th>Робот</th><th>Задание</th><th>Заряд</th><th>Состояние</th></tr>
     </thead>
     <tbody>
      ${fleet.map(r=>{
       const pctText=r.batteryPct===null?'—':`${r.batteryPct}%`;
       const pctWidth=r.batteryPct===null?0:r.batteryPct;
       const pressed=selectedRobotId===r.id;
       return `
        <tr>
         <td>
          <button type="button" class="tw-ct-robot-btn" data-robot-id="${esc(r.id)}" aria-pressed="${String(pressed)}" title="Показать робота ${esc(r.id)} на складе">
           <span class="tw-ct-robot-dot" aria-hidden="true"></span><span>${esc(r.id)}</span>
          </button>
          <span class="tw-ct-robot-kind">${esc(r.kindLabel)}</span>
         </td>
         <td><div class="tw-ct-fleet-task" title="${esc(r.taskTitle)}">${esc(r.taskLabel)}</div></td>
         <td>
          <div class="tw-ct-bat">
           <span class="tw-ct-bat-track" aria-hidden="true"><span class="tw-ct-bat-fill" data-bat="${r.batteryTone}" style="width:${pctWidth}%"></span></span>
           <span class="tw-ct-bat-pct">${esc(pctText)}</span>
          </div>
         </td>
         <td><span class="tw-ct-phase" data-phase="${r.phaseTone}" title="${esc(r.phaseLabel)}">${esc(r.phaseLabel)}</span></td>
        </tr>
       `;
      }).join('')}
     </tbody>
    </table>
   </div>
  `;
 }

 function renderDispatcher(dispatcher:ControlDispatcherModel|null,hasDispatcher:boolean,copyCode:'A'|'B'|'C'){
  const countText=dispatcher?dispatcher.countLabel:'';
  if(dispCountEl.textContent!==countText)dispCountEl.textContent=countText;

  const key=JSON.stringify([copy,copyCode,hasDispatcher,dispatcher]);
  if(key===lastDispatcherKey)return;
  lastDispatcherKey=key;

  if(!dispatcher){
   if(!hasDispatcher){
    dispBody.innerHTML='<div class="tw-ct-empty"><span>Данные диспетчера (правила) не переданы в текущем снимке модели.</span></div>';
    return;
   }
   dispBody.innerHTML=`
    <div class="tw-ct-empty">
     <span>В копии ${esc(copyCode)} диспетчер не активен: подсказки доступны в копии A, автоматическое управление — в копии C.</span>
     <button type="button" class="tw-ct-jump" data-ct-jump-a>Перейти к копии A</button>
    </div>
   `;
   return;
  }

  const rulesSection=dispatcher.rules.length
   ?`
    <div class="tw-ct-drules-list" id="tw-ct-disp-rules"${dispRulesExpanded?'':' hidden'}>
     ${dispatcher.rules.map(r=>`
      <div class="tw-ct-drule-row">
       <div class="tw-ct-drule-top">
        <b>${esc(r.title)}</b>
        <span class="tw-ct-drule-thr">${esc(r.thresholdText)}</span>
       </div>
       <div class="tw-ct-drule-meta">
        <code>${esc(r.metric)}</code>
        ${r.window_s!==null?`<span>окно ${r.window_s} с</span>`:''}
        ${r.horizon_s!==null?`<span>горизонт ${r.horizon_s} с</span>`:''}
       </div>
       ${r.text?`<p class="tw-ct-drule-text">${esc(r.text)}</p>`:''}
      </div>
     `).join('')}
    </div>
   `
   :'';

  const alertsHtml=dispatcher.alerts.length
   ?`<div class="tw-ct-dlist">
     ${dispatcher.alerts.map(a=>{
      const whyKey=`${dispatcher.copy}:alert:${a.id}`;
      const whyId=`tw-ct-why-${safeDomId(whyKey)}`;
      const isWhyOpen=expandedWhyKeys.has(whyKey);
      const isFocused=focusedDispAlertId===a.id;
      return `
       <article class="tw-ct-ditem" data-disp-alert="${esc(a.id)}" data-status="${a.statusTone}">
        <button type="button" class="tw-ct-ditem-focus" data-disp-focus-zone="${esc(a.zone_id)}" data-disp-alert-id="${esc(a.id)}" aria-pressed="${String(isFocused)}">
         <span class="tw-ct-ditem-top">
          <span class="tw-ct-dstatus" data-tone="${a.statusTone}">${esc(a.statusLabel)}</span>
          <span class="tw-ct-dzone" title="${esc(a.zoneLabel)} (${esc(a.zone_id)})">${esc(a.zoneLabel)}</span>
         </span>
         <span class="tw-ct-dtitle">${esc(a.title)}</span>
         <span class="tw-ct-dtiming">${esc(a.timingText)}</span>
         ${a.text?`<span class="tw-ct-dtext">${esc(a.text)}</span>`:''}
        </button>
        <div class="tw-ct-dfoot">
         <span class="tw-ct-drule-chip" title="Правило: ${esc(a.rule_id)}">${esc(a.ruleTitle)}</span>
         <button type="button" class="tw-ct-why-btn" data-why-key="${esc(whyKey)}" aria-expanded="${String(isWhyOpen)}" aria-controls="${esc(whyId)}">Почему?</button>
        </div>
        ${renderWhyBlock(whyId,a.why,isWhyOpen)}
       </article>
      `;
     }).join('')}
    </div>`
   :'<div class="tw-ct-dempty">Активных прогнозов к текущему моменту нет.</div>';

  const recsHtml=dispatcher.recommendations.length
   ?`<div class="tw-ct-dlist">
     ${dispatcher.recommendations.map(r=>{
      const whyKey=`${dispatcher.copy}:rec:${r.id}`;
      const whyId=`tw-ct-why-${safeDomId(whyKey)}`;
      const isWhyOpen=expandedWhyKeys.has(whyKey);
      const zonePart=r.zone_id
       ?`<button type="button" class="tw-ct-dzone-btn" data-disp-focus-zone="${esc(r.zone_id)}" title="Показать зону ${esc(r.zoneLabel)}">${esc(r.zoneLabel)}</button>`
       :`<span class="tw-ct-dzone">${esc(r.zoneLabel)}</span>`;
      const outcomeHtml=r.applied
       ?`<div class="tw-ct-drec-state" data-state="applied">${esc(r.statusLabel)}</div>`
       :`<div class="tw-ct-drec-state" data-state="missed">${esc(r.statusLabel)}${r.outcome?`<span class="tw-ct-drec-note"> · ${esc(r.outcome)}</span>`:''}</div>`;
      return `
       <article class="tw-ct-ditem" data-disp-rec="${esc(r.id)}" data-applied="${String(r.applied)}">
        <div class="tw-ct-ditem-top">
         ${zonePart}
         <span class="tw-ct-dtime">${esc(r.timeLabel)}</span>
        </div>
        <p class="tw-ct-dtext">${esc(r.text)}</p>
        ${outcomeHtml}
        <div class="tw-ct-dfoot">
         <span class="tw-ct-dfoot-note">${r.applied?'Выполнено автоматически':'Режим подсказок'}</span>
         <button type="button" class="tw-ct-why-btn" data-why-key="${esc(whyKey)}" aria-expanded="${String(isWhyOpen)}" aria-controls="${esc(whyId)}">Почему?</button>
        </div>
        ${renderWhyBlock(whyId,r.why,isWhyOpen)}
       </article>
      `;
     }).join('')}
    </div>`
   :'<div class="tw-ct-dempty">Рекомендаций к текущему моменту нет.</div>';

  const assignmentsBlock=dispatcher.showAssignments
   ?`<div class="tw-ct-dsub" data-disp-sub="assignments">
     <div class="tw-ct-dsub-head"><span>Назначения роботов</span><span class="tw-ct-dsub-cnt">${dispatcher.assignments.length}</span></div>
     ${dispatcher.assignments.length
      ?`<div class="tw-ct-dlist">
        ${dispatcher.assignments.map(a=>{
         const whyKey=`${dispatcher.copy}:asgn:${a.id}`;
         const whyId=`tw-ct-why-${safeDomId(whyKey)}`;
         const isWhyOpen=expandedWhyKeys.has(whyKey);
         const candsHtml=a.candidates.length
          ?`<ul class="tw-ct-dcands" aria-label="Кандидаты для ${esc(a.task_id)}">
            ${a.candidates.map(c=>`
             <li class="tw-ct-dcand"${c.chosen?' data-chosen="true"':''}>
              <span class="tw-ct-dcand-id">${esc(c.robot_id)}</span>
              <span class="tw-ct-dcand-eta">${esc(c.etaLabel)}</span>
              <span class="tw-ct-dcand-out" data-outcome="${esc(c.outcome)}">${esc(c.outcomeLabel)}</span>
             </li>
            `).join('')}
           </ul>`
          :'';
         return `
          <article class="tw-ct-ditem tw-ct-dasgn" data-disp-asgn="${esc(a.task_id)}">
           <div class="tw-ct-ditem-top">
            <span class="tw-ct-drobot-wrap">
             <span class="tw-ct-drobot"><span class="tw-ct-robot-dot" aria-hidden="true"></span><span>${esc(a.robot_id)}</span></span>
             <span class="tw-ct-drobot-kind">${esc(a.kindLabel)}</span>
            </span>
            <span class="tw-ct-dtime">${esc(a.timeLabel)}</span>
           </div>
           <div class="tw-ct-dasgn-task">
            <span class="tw-ct-dtitle">${esc(a.action)}</span>
            <span class="tw-ct-dtask-id">${esc(a.task_id)}</span>
           </div>
           ${candsHtml}
           <div class="tw-ct-dfoot">
            <span class="tw-ct-dfoot-note">Кандидатов: ${a.candidates.length}</span>
            <button type="button" class="tw-ct-why-btn" data-why-key="${esc(whyKey)}" aria-expanded="${String(isWhyOpen)}" aria-controls="${esc(whyId)}">Почему?</button>
           </div>
           ${renderWhyBlock(whyId,a.why,isWhyOpen)}
          </article>
         `;
        }).join('')}
       </div>`
      :'<div class="tw-ct-dempty">Назначений роботов к текущему моменту нет.</div>'}
    </div>`
   :'';

  const evaluationBlock=dispatcher.evaluation
   ?`<div class="tw-ct-dsub" data-disp-sub="evaluation">
     <div class="tw-ct-dsub-head"><span>Проверка прогноза</span><span class="tw-ct-dsub-cnt">${dispatcher.evaluation.summary.total}</span></div>
     <div class="tw-ct-eval-summary" data-ct-eval-summary>${esc(dispatcher.evaluation.summary.text)}</div>
     ${dispatcher.evaluation.problems.length
      ?`<div class="tw-ct-eval-wrap">
        <table class="tw-ct-eval">
         <thead>
          <tr><th>Проблема</th><th>Красная</th><th>Прогноз</th><th>Запас</th></tr>
         </thead>
         <tbody>
          ${dispatcher.evaluation.problems.map(p=>{
           const titleCell=p.zone_id
            ?`<button type="button" class="tw-ct-eval-btn" data-disp-focus-zone="${esc(p.zone_id)}" title="${esc(p.zoneLabel)} (${esc(p.zone_id)})">${esc(p.title)}</button>`
            :`<span>${esc(p.title)}</span>`;
           const leadTone=p.warnedEarly?'ok':p.unpredictable?'muted':'warn';
           const reasonRow=p.reason
            ?`<tr class="tw-ct-eval-reason"><td colspan="4">${esc(p.reason)}</td></tr>`
            :'';
           return `
            <tr${p.unpredictable?' data-unpredictable="true"':''}>
             <td class="tw-ct-eval-title">${titleCell}</td>
             <td class="tw-ct-eval-num">${esc(p.redAtLabel)}</td>
             <td class="tw-ct-eval-num">${esc(p.warnedAtLabel)}</td>
             <td class="tw-ct-eval-num tw-ct-eval-lead" data-tone="${leadTone}">${esc(p.leadLabel)}</td>
            </tr>
            ${reasonRow}
           `;
          }).join('')}
         </tbody>
        </table>
       </div>`
      :'<div class="tw-ct-dempty">Проблем смены для проверки нет.</div>'}
    </div>`
   :'';

  dispBody.innerHTML=`
   <div class="tw-ct-disp">
    <div class="tw-ct-disp-bar">
     <span class="tw-ct-disp-mode" data-mode="${dispatcher.modeTone}">${esc(dispatcher.modeLabel)}</span>
     ${dispatcher.rules.length?`<button type="button" class="tw-ct-rules-btn" data-disp-rules-toggle aria-expanded="${String(dispRulesExpanded)}" aria-controls="tw-ct-disp-rules">Правила (${dispatcher.rules.length})</button>`:''}
    </div>
    ${rulesSection}
    <div class="tw-ct-dsub" data-disp-sub="alerts">
     <div class="tw-ct-dsub-head"><span>Прогнозы</span><span class="tw-ct-dsub-cnt">${dispatcher.alerts.length}</span></div>
     ${alertsHtml}
    </div>
    <div class="tw-ct-dsub" data-disp-sub="recommendations">
     <div class="tw-ct-dsub-head"><span>Рекомендации</span><span class="tw-ct-dsub-cnt">${dispatcher.recommendations.length}</span></div>
     ${recsHtml}
    </div>
    ${assignmentsBlock}
    ${evaluationBlock}
   </div>
  `;
 }

 function renderNow(){
  const snapshot=getSnapshot();
  const model=computeControlTowerModel(snapshot,copy);

  if(codeEl.textContent!==model.copyCode)codeEl.textContent=model.copyCode;
  if(codeEl.dataset.copy!==model.copyCode)codeEl.dataset.copy=model.copyCode;
  if(subtitleEl.textContent!==model.copySubtitle)subtitleEl.textContent=model.copySubtitle;
  if(clockEl.textContent!==model.timeLabel)clockEl.textContent=model.timeLabel;

  for(const btn of copyBtns){
   const isA=btn.dataset.ctCopy==='A';
   const label=isA?'A':model.secondCopyCode;
   if(btn.textContent!==label)btn.textContent=label;
   if(btn.dataset.copyCode!==label)btn.dataset.copyCode=label;
   const pressed=String(btn.dataset.ctCopy===copy);
   if(btn.getAttribute('aria-pressed')!==pressed)btn.setAttribute('aria-pressed',pressed);
  }

  if(model.state!=='ready'){
   statusCard.hidden=false;
   statusCard.dataset.state=model.state;
   statusTitleEl.textContent=model.state==='error'
    ?'Снимок модели недоступен'
    :model.state==='loading'
     ?'Подготавливаем снимок модели…'
     :'Нет данных смены';
   statusTextEl.textContent=model.stateMessage;
   for(const sec of dataSections)sec.hidden=true;
   return;
  }

  statusCard.hidden=true;
  for(const sec of dataSections)sec.hidden=false;

  renderKpis(model.kpis);
  renderDispatcher(model.dispatcher,model.hasDispatcher,model.copyCode);
  renderAlerts(model.alerts,model.copyCode);
  renderFleet(model.fleet,model.hasRobots,model.secondCopyCode,model.fleetSummaryText);
 }

 function refresh(force=false){
  if(!open)return;
  const now=performance.now();
  if(!force&&now-lastRenderMs<UPDATE_INTERVAL_MS)return;
  lastRenderMs=now;
  renderNow();
 }

 function setOpen(next:boolean){
  if(open===next)return;
  const hadFocus=panel.contains(document.activeElement);
  open=next;
  panel.dataset.open=String(open);
  panel.toggleAttribute('inert',!open);
  button.setAttribute('aria-expanded',String(open));
  if(open){
   lastRenderMs=-Infinity;
   renderNow();
  }else{
   onHoverZone?.(null,variantForCopy());
   if(hadFocus)button.focus({preventScroll:true});
  }
  onToggle(open);
 }

 function setCopy(next:ControlCopy){
  if(copy===next)return;
  copy=next;
  focusedAlertId=null;
  focusedDispAlertId=null;
  selectedRobotId=null;
  lastKpiDetailKey='';
  lastDispatcherKey='';
  lastAlertsKey='';
  lastFleetKey='';
  onHoverZone?.(null,variantForCopy());
  if(open){
   lastRenderMs=-Infinity;
   renderNow();
  }
 }

 // Event listeners
 const onButtonClick=()=>{
  setOpen(!open);
  if(open)panel.focus({preventScroll:true});
 };
 button.addEventListener('click',onButtonClick);

 closeBtn.addEventListener('click',()=>setOpen(false));

 for(const btn of copyBtns){
  btn.addEventListener('click',()=>{
   const target=btn.dataset.ctCopy==='B'?'B':'A';
   setCopy(target);
  });
 }

 for(const head of panel.querySelectorAll<HTMLButtonElement>('[data-ct-collapse]')){
  head.addEventListener('click',()=>{
   const expanded=head.getAttribute('aria-expanded')==='true';
   head.setAttribute('aria-expanded',String(!expanded));
   const targetId=head.getAttribute('aria-controls');
   const body=targetId?document.getElementById(targetId):null;
   if(body)body.hidden=expanded;
  });
 }

 kpiGrid.addEventListener('click',e=>{
  const tile=(e.target as HTMLElement).closest<HTMLButtonElement>('.tw-ct-kpi');
  if(!tile)return;
  const id=tile.dataset.kpiId??null;
  expandedKpiId=expandedKpiId===id?null:id;
  for(const b of kpiGrid.querySelectorAll<HTMLButtonElement>('.tw-ct-kpi')){
   b.setAttribute('aria-expanded',String(b.dataset.kpiId===expandedKpiId));
  }
  lastKpiDetailKey='';
  renderKpiDetail();
 });

 kpiDetail.addEventListener('click',e=>{
  if(!(e.target as HTMLElement).closest('[data-ct-kpi-close]'))return;
  expandedKpiId=null;
  for(const b of kpiGrid.querySelectorAll<HTMLButtonElement>('.tw-ct-kpi'))b.setAttribute('aria-expanded','false');
  renderKpiDetail();
 });

 for(const btn of filterBtns){
  btn.addEventListener('click',()=>{
   const next=(btn.dataset.ctFilter as AlertFilter)||'all';
   if(alertFilter===next)return;
   alertFilter=next;
   for(const b of filterBtns)b.setAttribute('aria-pressed',String(b.dataset.ctFilter===alertFilter));
   lastAlertsKey='';
   renderAlerts(currentAlerts,codeEl.dataset.copy as 'A'|'B'|'C');
  });
 }

 alertsList.addEventListener('click',e=>{
  const row=(e.target as HTMLElement).closest<HTMLButtonElement>('.tw-ct-alert');
  if(!row)return;
  const id=row.dataset.alertId??null;
  const zoneId=row.dataset.zone;
  if(!zoneId)return;
  focusedAlertId=id;
  for(const b of alertsList.querySelectorAll<HTMLButtonElement>('.tw-ct-alert')){
   b.setAttribute('aria-pressed',String(b.dataset.alertId===focusedAlertId));
  }
  onFocusZone(zoneId,variantForCopy());
 });

 alertsList.addEventListener('pointerover',e=>{
  const row=(e.target as HTMLElement).closest<HTMLButtonElement>('.tw-ct-alert');
  if(row?.dataset.zone)onHoverZone?.(row.dataset.zone,variantForCopy());
 });
 alertsList.addEventListener('pointerleave',()=>{
  onHoverZone?.(null,variantForCopy());
 });

 fleetBody.addEventListener('click',e=>{
  const jump=(e.target as HTMLElement).closest<HTMLButtonElement>('[data-ct-jump-second]');
  if(jump){setCopy('B');return;}
  const rowBtn=(e.target as HTMLElement).closest<HTMLButtonElement>('[data-robot-id]');
  if(!rowBtn)return;
  const id=rowBtn.dataset.robotId??null;
  selectedRobotId=selectedRobotId===id?null:id;
  for(const b of fleetBody.querySelectorAll<HTMLButtonElement>('[data-robot-id]')){
   b.setAttribute('aria-pressed',String(b.dataset.robotId===selectedRobotId));
  }
  const robot=currentFleet.find(r=>r.id===id);
  if(robot?.position)onFocusPoint?.(robot.position,variantForCopy());
 });

 dispBody.addEventListener('click',e=>{
  const target=e.target as HTMLElement;
  const jumpA=target.closest<HTMLButtonElement>('[data-ct-jump-a]');
  if(jumpA){setCopy('A');return;}

  const rulesToggle=target.closest<HTMLButtonElement>('[data-disp-rules-toggle]');
  if(rulesToggle){
   dispRulesExpanded=!dispRulesExpanded;
   rulesToggle.setAttribute('aria-expanded',String(dispRulesExpanded));
   const rulesEl=document.getElementById('tw-ct-disp-rules');
   if(rulesEl)rulesEl.hidden=!dispRulesExpanded;
   return;
  }

  const whyBtn=target.closest<HTMLButtonElement>('[data-why-key]');
  if(whyBtn){
   const whyKey=whyBtn.dataset.whyKey;
   if(!whyKey)return;
   const nextOpen=!expandedWhyKeys.has(whyKey);
   if(nextOpen)expandedWhyKeys.add(whyKey);
   else expandedWhyKeys.delete(whyKey);
   whyBtn.setAttribute('aria-expanded',String(nextOpen));
   const ctrlId=whyBtn.getAttribute('aria-controls');
   const bodyEl=ctrlId?document.getElementById(ctrlId):null;
   if(bodyEl)bodyEl.hidden=!nextOpen;
   return;
  }

  const focusBtn=target.closest<HTMLButtonElement>('[data-disp-focus-zone]');
  if(focusBtn){
   const zoneId=focusBtn.dataset.dispFocusZone;
   if(!zoneId)return;
   const alertId=focusBtn.dataset.dispAlertId??null;
   if(alertId!==null){
    focusedDispAlertId=alertId;
    for(const b of dispBody.querySelectorAll<HTMLButtonElement>('[data-disp-alert-id]')){
     b.setAttribute('aria-pressed',String(b.dataset.dispAlertId===focusedDispAlertId));
    }
   }
   onFocusZone(zoneId,variantForCopy());
  }
 });

 dispBody.addEventListener('pointerover',e=>{
  const btn=(e.target as HTMLElement).closest<HTMLElement>('[data-disp-focus-zone]');
  if(btn?.dataset.dispFocusZone)onHoverZone?.(btn.dataset.dispFocusZone,variantForCopy());
 });
 dispBody.addEventListener('pointerleave',()=>{
  onHoverZone?.(null,variantForCopy());
 });

 return {
  element:panel,
  isOpen:()=>open,
  setOpen,
  getCopy:()=>copy,
  setCopy,
  refresh,
  dispose(){
   button.removeEventListener('click',onButtonClick);
   panel.remove();
  },
 };
}
