import './twinControlTower.css';
import {
 computeControlTowerModel,
 FLEET_EMPTY_HINT,
 type ControlAlertItem,
 type ControlAlertLevel,
 type ControlCopy,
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
 let selectedRobotId:string|null=null;
 let lastRenderMs=-Infinity;
 let lastKpiIds='';
 let lastKpiDetailKey='';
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
  selectedRobotId=null;
  lastKpiDetailKey='';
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
