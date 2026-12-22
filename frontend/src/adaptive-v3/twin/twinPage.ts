import './twin.css';
import type {Scene} from 'three';
import {createTwinInventory,type TwinInventory,type TwinInventoryMode} from './twinInventory';
import {createTwinShiftScene} from './twinShiftScene';
import {coordinatorGeometry,createCoordinatorTimeline,loadCoordinatorRun,loadCoordinatorRunWithMeta,type CoordinatorTimeline,type LoadedCoordinatorRun} from './coordinatorRun';
import {compareRuns,formatCompareDelta,formatCompareValue,type CompareRunsReport} from '../kpi/compareKpis';
import {ROBOT_KIND_LABEL,ROBOT_PHASE_LABEL} from './twinRobots';
import {validateRoutePolicy} from '../warehouseRouting';
import {mountPlacementComparison} from './twinPlacementComparison';
import {createLayoutControls,type LayoutMode} from './twinLayoutControls';
import {createBlockRebuildWarehouseLayoutPlan,type WarehouseLayoutPlan} from '../warehouseLayoutPlan';
import {validateWarehouseLayoutPlanAccess,type WarehouseLayoutAccessResult} from '../warehouseLayoutAccess';
import {adaptWarehouseV3,WarehouseAdapterError,WAREHOUSE_BASE_FILES,type WarehouseTexts} from '../warehouseAdapter';
import {createWarehouseScene,type WarehouseView} from '../warehouseScene';
import type {WarehouseBundle,XYZ} from '../warehouseTypes';
import type {BoundCargo} from '../warehouseCargo';
import {ATMO_ZONES,CHAPTERS,DEMO_DURATION_S,DEMO_EVENTS,PRESENTER_STEPS,outboundCandidates,sampleAtmosphere,stateSegments,type AtmoState,type Variant} from './twinScenario';
import {bubbleBudget,reactionsAt,recoveredZones,workerStatus,zoneHistory,type Effects} from './twinScenario';
import {createNavigation,SPAN_MAX} from './twinNavigation';
import {createTopPlanControl,fittedWarehouseSpan} from './twinPlanView';
import {createMinimap} from './twinMinimap';
import {NOT_RUN,PORT_RU,SCENARIOS,STATUS_RU,type PortCount,type ScenarioCard} from './twinScenarios';
import {KIND_RU,buildIndex,search,shortId,type SearchEntry,type SearchHit,type SearchIndex,type SearchKind} from './twinSearch';
import {SIDE_SHIFT,createTwinRenderer,STATE_COLOR,STATE_RU,VARIANT_TITLE,type Mode,type Move,type Pose,type RunActorTag} from './twinRender';
import {createControlTower,type ControlTowerHandle} from './twinControlTower';
import {createAssistant} from './twinAssistant';
import {OUTCOME_LABEL,type RobotMoment} from './twinRobotMoments';
import {SHIFT_PROBLEMS,shiftProblemActive} from './twinShiftProblems';
import {createFilmController,readFilmBoot,type FilmHandle} from './twinFilm';

const $=<T extends HTMLElement=HTMLElement>(sel:string)=>document.querySelector(sel) as T;
const $$=<T extends HTMLElement=HTMLElement>(sel:string)=>[...document.querySelectorAll<T>(sel)];
const app=$('#twin'),host=$('#tw-viewport'),layer=$('#tw-layer'),status=$('#tw-status'),retry=$<HTMLButtonElement>('#tw-retry'),blade=$('#tw-blade');
const play=$<HTMLButtonElement>('#tw-play'),clockOut=$('#tw-clock'),progress=$('#tw-progress'),river=$<HTMLCanvasElement>('#tw-river'),alertDot=$('#tw-alert');
const reduced=matchMedia('(prefers-reduced-motion: reduce)'),phone=matchMedia('(max-width: 720px)');
let observedReduced=reduced.matches;
const RIVER_ZONES=['PACKING_LIGHT_LINE','STAGE_IN_W_BULK','SMALL_E','HEAVY_W','STANDARD_W','LONG_E','STAGE_OUT_S_EXPRESS'];
const MODES:Mode[]=['side','swipe'];
/** Only two ways to compare remain; old links and API calls with other names land on «Рядом». */
const asMode=(m:string|null|undefined):Mode=>m==='swipe'?'swipe':'side';
const UI_ICON:Record<string,string>={
 side:'<svg viewBox="0 0 24 24"><rect x="3" y="5" width="8" height="14" rx="2.5"/><rect x="13" y="5" width="8" height="14" rx="2.5"/></svg>',
 swipe:'<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M12 3v18"/><circle cx="12" cy="12" r="2.2"/></svg>',
 tower:'<svg viewBox="0 0 24 24"><rect x="3.5" y="4" width="7" height="7" rx="1.6"/><rect x="13.5" y="4" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="17" height="6.5" rx="1.6"/></svg>',
 pulse:'<svg viewBox="0 0 24 24"><path d="M3 12h4l2.5-6 5 12 2.5-6h4"/></svg>',
 moves:'<svg viewBox="0 0 24 24"><path d="M7 7h11l-3-3M17 17H6l3 3"/></svg>',
 home:'<svg viewBox="0 0 24 24"><path d="M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4"/></svg>',
};
const OVERVIEW={target:[72,1.5,36] as XYZ,span:184};
/** «Рядом» frames both warehouses standing side by side; «Шторка» frames the single one. */
const SIDE_TARGET:XYZ=[72,1.5,36+SIDE_SHIFT[2]/2];
/** On a phone the pair stands diagonally in a tall view, so it can be framed closer. */
const sideOverview=()=>{const r=twin?.region();return {target:SIDE_TARGET,span:phone.matches?178:fittedWarehouseSpan(true,r?.w??host.clientWidth,r?.h??host.clientHeight,[0,1.15,1],250)};};
const overview=()=>mode==='side'?sideOverview():OVERVIEW;
// A close-up step is about A (where the problems are): in «Рядом» it frames that spot in A; B is compared in «Шторка».
const focusFor=(f:{target:XYZ;span:number},m:Mode)=>m!=='side'?f:f.span>=OVERVIEW.span-1?sideOverview():{target:[...f.target] as XYZ,span:Math.max(f.span,56)};
const fmt=(n:number,d=0)=>n.toLocaleString('ru-RU',{maximumFractionDigits:d,minimumFractionDigits:d});
const mmss=(s:number)=>`${String(Math.floor(s/60)).padStart(2,'0')}:${String(Math.floor(s%60)).padStart(2,'0')}`;
const ZONE_EXTRA:Record<string,string>={FLEX_W:'FLEX запад',FLEX_E:'FLEX восток',RESERVE_W:'Резерв запад',RESERVE_E:'Резерв восток',STAGE_IN_W_BULK:'Приёмка запад · навал',STAGE_IN_E_PARCEL:'Приёмка восток · посылки',STAGE_IN_N_W:'Приёмка север-запад',STAGE_IN_N_E:'Приёмка север-восток',STAGE_OUT_E_B2B:'Отгрузка восток · B2B',STAGE_OUT_W_RETAIL:'Отгрузка запад · розница'};
const zoneLabel=(id:string)=>ATMO_ZONES.find(z=>z.id===id)?.label??ZONE_EXTRA[id]??id;
const esc=(s:string)=>s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!));
for(const el of $$('.tw-mi[data-icon]'))el.innerHTML=UI_ICON[el.dataset.icon!]??'';

type Phase='initial'|'loading'|'ready'|'error'|'disposed';
let phase:Phase='initial',serial=0,controller:AbortController|undefined,bundle:WarehouseBundle|undefined;
let scene:Awaited<ReturnType<typeof createWarehouseScene>>|undefined,twin:ReturnType<typeof createTwinRenderer>|undefined;
const pageParams=new URL(location.href).searchParams;
const filmBoot=readFilmBoot(app);
let film:FilmHandle|undefined;
const runId=pageParams.get('run');
const runBId=pageParams.get('runB');
const isDualRun=!!(runId&&runBId);
const urlMode=pageParams.get('mode') as Mode;
let mode:Mode=asMode(urlMode);
let t=filmBoot.active?filmBoot.startTime_s:isDualRun?0:85,playing=filmBoot.capture?false:!reduced.matches&&!document.hidden,speed=filmBoot.active?1:4,last=0,raf=0,split=.5,moves:Move[]=[],nowKey='',selectedId:string|null=null;
let captureNowMs=0,captureLastCtRefreshMs=-Infinity;
let slottingMoves:Move[]=[],layoutCandidate:WarehouseLayoutPlan|null=null,layoutEnabled=false,layoutBusy=false,layoutMessage='Готовим планировку…';
let layoutSourceTexts:WarehouseTexts|undefined,layoutAccess:WarehouseLayoutAccessResult|null=null;
let currentInventory:TwinInventory|undefined;
let motionReady=false;
let slottingBindingsB:readonly BoundCargo[]=[];
let inventoryMode:TwinInventoryMode=isDualRun||pageParams.get('stock')==='source'?'source530':'populated-demo-v1';
if(isDualRun)for(const el of $$('.tw-copyseg,#tw-ct-btn,.tw-motion-nav,[data-open="ask"]'))el.hidden=true;
function activeCargo(variant:Variant):readonly BoundCargo[]{
 if(variant==='B'&&!layoutEnabled)return slottingBindingsB;
 return currentInventory?.variants[variant].cargo??scene?.getCargoBindings()??[];
}
function inventoryCargo(id:string,variant:Variant){
 return activeCargo(variant).find(row=>row.handling_unit_id===id);
}
function cargoSlot(row:BoundCargo){return row.destination.kind==='storage_slot'?row.destination.slot_id:null;}
function cargoAtSlot(slot:string,variant:Variant){return activeCargo(variant).find(row=>cargoSlot(row)===slot);}
function selectionCopy(id:string,requested:Variant):Variant{
 if(!currentInventory||inventoryCargo(id,requested))return requested;
 const other=requested==='A'?'B':'A';return inventoryCargo(id,other)?other:requested;
}
function renderInventoryControls(){
 for(const button of $$<HTMLButtonElement>('[data-stock]')){button.setAttribute('aria-pressed',String(button.dataset.stock===inventoryMode));button.disabled=phase!=='ready'||layoutBusy||(!layoutEnabled&&button.dataset.stock==='populated-demo-v1');}
 const a=currentInventory?.variants.A.counts,b=currentInventory?.variants.B.counts;
 $('#tw-stock-summary').textContent=!a||!b?'Подготавливаем товар…':inventoryMode==='source530'?`Исходный снимок: ${a.handling_units} ГЕ в A и B.`:`Заполнение вместимости: A ${a.handling_units} ГЕ · B ${b.handling_units} ГЕ. По ${a.empty_usable_slots} свободных рабочих ячеек.`;
 $('#tw-stock-note').textContent=!layoutEnabled?'Перестановки груза сравниваются на общих 530 ГЕ. Для заполненного вида выберите «Секции и стеллажи».':inventoryMode==='source530'?'Одинаковый исходный товар для расчётного сравнения.':'Дополнительный товар показывает вместимость каждой планировки. Расчётные результаты относятся к исходным 530 ГЕ.';
}
function refreshInventory(){
 if(!bundle||!twin)return;
 const next=createTwinInventory(bundle,layoutEnabled?layoutCandidate:null,inventoryMode);
 twin.setInventory(next);currentInventory=next;renderInventoryControls();
}
function setInventoryMode(next:TwinInventoryMode){
 if(!['source530','populated-demo-v1'].includes(next)||phase!=='ready'||layoutBusy)return;
 if(next==='populated-demo-v1'&&!layoutEnabled)return;
 const previous=inventoryMode;
 try{inventoryMode=next;refreshInventory();clearSelectionState();twin?.setSelected(null);twin?.setSelectedActor(null);twin?.setFocus(null);rebuildSearchIndex();renderMoves();updateLayoutControls();}
 catch(error){inventoryMode=previous;renderInventoryControls();console.warn('INVENTORY_VIEW_REFUSED',error);}
}
for(const button of $$<HTMLButtonElement>('[data-stock]'))button.addEventListener('click',()=>setInventoryMode(button.dataset.stock as TwinInventoryMode));
for(const button of $$<HTMLButtonElement>('[data-motion-focus]'))button.addEventListener('click',()=>{
 if(phase!=='ready'||!motionReady)return;setSheet(null);setSearch(false);setSpeed(1);
 const focus=button.dataset.motionFocus;
 if(focus==='belt'){seek(45);select(null);fly([106.5,1,3],22);}
 else{seek(focus==='forklift'?100:12);select(focus==='forklift'?'F01':'S02','actor','A');}
 setPlaying(true);
});
function layoutMetrics(){
 const a=bundle?.layout.modules??[],b=layoutEnabled&&layoutCandidate?layoutCandidate.modules:a;
 const area=(rows:readonly {outer_bounds_world:{min:XYZ;max:XYZ}}[])=>rows.reduce((sum,m)=>sum+(m.outer_bounds_world.max[0]-m.outer_bounds_world.min[0])*(m.outer_bounds_world.max[2]-m.outer_bounds_world.min[2]),0);
 const originals=new Map(a.map(m=>[m.module_id,m]));
 return {racksA:a.length,racksB:b.length,newRacks:layoutEnabled&&layoutCandidate?layoutCandidate.modules.filter(m=>m.is_new).length:0,changedRacks:layoutEnabled&&layoutCandidate?layoutCandidate.modules.filter(m=>{const old=originals.get(m.module_id);return old&&Math.hypot(...old.world_pos.map((x,i)=>x-m.world_pos[i]))>1e-7;}).length:0,floorAreaA:area(a),floorAreaB:area(b)};
}
function updateLayoutControls(){layoutControls.update({mode:layoutEnabled?'sections':'cargo',ready:phase==='ready',busy:layoutBusy,message:layoutMessage,...layoutMetrics()});renderInventoryControls();}
async function setLayoutMode(next:LayoutMode){
 if(!['cargo','sections'].includes(next)||phase!=='ready'||!bundle||!twin||layoutBusy)return;
 const token=serial,tw=twin,data=bundle;layoutBusy=true;layoutMessage=next==='sections'?'Проверяем секции, ячейки и доступность новой планировки…':'Возвращаем исходные секции…';updateLayoutControls();
 const previous={plan:layoutEnabled?layoutCandidate:null,enabled:layoutEnabled,moves,inventoryMode};
 try{
  if(next==='sections'&&!layoutCandidate){
   if(!layoutSourceTexts)throw Error('LAYOUT_SOURCE_TEXTS_REQUIRED');
   const candidate=await createBlockRebuildWarehouseLayoutPlan(data,layoutSourceTexts),access=await validateWarehouseLayoutPlanAccess(data,candidate);
   if(token!==serial||tw!==twin)return;
   if(!access.ok)throw Error('LAYOUT_ACCESS_REFUSED: '+access.reasons.join(', '));
   layoutCandidate=candidate;layoutAccess=access;
  }
  if(token!==serial||tw!==twin)return;
  const plan=next==='sections'?layoutCandidate:null;
  tw.setLayoutPlan(plan);tw.setShiftPlan(plan,plan?layoutAccess:null);mini?.setLayoutPlan(plan);layoutEnabled=!!plan;if(!plan)inventoryMode='source530';moves=layoutEnabled?[]:slottingMoves;tw.setMoves(moves,id=>select(id,'HU'));
  refreshInventory();clearSelectionState();tw.setSelected(null);tw.setSelectedActor(null);tw.setFocus(null);rebuildSearchIndex();miniKey='';renderMoves();drawMini();scene?.requestRender();
  layoutMessage=layoutEnabled?'В B перестроены секции и стеллажи. Исходные 530 грузовых единиц сохранены; заполнение новых ячеек выбирается ниже.':'Секции исходные. В B меняется размещение исходного груза по принятым ячейкам.';
 }catch(error){
  if(token!==serial||tw!==twin)return;
  try{tw.setLayoutPlan(previous.plan);tw.setShiftPlan(previous.plan,previous.plan?layoutAccess:null);mini?.setLayoutPlan(previous.plan);tw.setMoves(previous.moves,id=>select(id,'HU'));layoutEnabled=previous.enabled;inventoryMode=previous.inventoryMode;moves=previous.moves;refreshInventory();rebuildSearchIndex();renderMoves();miniKey='';drawMini();}
  catch{disposeAll();setPhase('error','Не удалось восстановить сравнение. Повторите загрузку склада.');return;}
  layoutMessage='Не удалось принять новую планировку. Текущий вариант сохранён; повторите выбор.';console.warn('LAYOUT_PLAN_REFUSED',error);
 }
 finally{if(token===serial){layoutBusy=false;shiftUiSecond=-1;renderShift();updateLayoutControls();}}
}
/* ---------- effects & sound preferences ---------- */
const store={get:(k:string)=>{try{return localStorage.getItem(k);}catch{return null;}},set:(k:string,v:string)=>{try{localStorage.setItem(k,v);}catch{/* private mode: keep in memory only */}}};
const EFFECTS:Effects[]=['full','calm','off'];
let effects:Effects=EFFECTS.includes(store.get('qoima.twin.effects') as Effects)?store.get('qoima.twin.effects') as Effects:reduced.matches?'calm':'full';
function applyEffects(){app.dataset.effects=effects;for(const b of $$<HTMLButtonElement>('button[data-effects]'))b.setAttribute('aria-pressed',String(b.dataset.effects===effects));twin?.setEffects(effects,bubbleBudget(effects,phone.matches));}
for(const b of $$<HTMLButtonElement>('button[data-effects]'))b.addEventListener('click',()=>{effects=b.dataset.effects as Effects;store.set('qoima.twin.effects',effects);applyEffects();});
phone.addEventListener('change',()=>{applyEffects();layoutPanels();});
window.addEventListener('resize',()=>requestAnimationFrame(()=>{layoutPanels();positionBlade();}));
/** Soft synthesized cues. Muted until the viewer turns sound on; at most 4 voices, per-kind cooldown,
 *  only on forward playback crossings: seek, reset and presenter jumps stay silent. */
type Cue='danger'|'sos'|'control'|'refuse';
const CUE_NOTES:Record<Cue,[number,number,OscillatorType][]>={danger:[[660,0,'sine']],sos:[[440,0,'triangle'],[370,.2,'triangle']],control:[[523,0,'sine'],[784,.14,'sine']],refuse:[[196,0,'triangle']]};
let audio:AudioContext|undefined,master:GainNode|undefined,soundOn=false,soundError=false,audioAttempt=0,volume=(()=>{const n=Number(store.get('qoima.twin.volume')??.5);return Number.isFinite(n)?Math.max(0,Math.min(1,n)):.5;})();const lastCue:Partial<Record<Cue,number>>={},voices=new Map<OscillatorNode,GainNode>();
const soundBtn=$<HTMLButtonElement>('#tw-sound'),volumeIn=$<HTMLInputElement>('#tw-volume');
function syncSound(){soundBtn.disabled=phase!=='ready';soundBtn.setAttribute('aria-pressed',String(soundOn));soundBtn.querySelector('span')!.textContent=soundError?'Повторить включение звука':soundOn?'Звук включён':'Звук выключен';soundBtn.title=soundError?'Не удалось включить звук. Нажмите, чтобы попробовать ещё раз.':'';volumeIn.disabled=!soundOn||phase!=='ready';volumeIn.value=String(volume);if(master)master.gain.value=soundOn&&!document.hidden&&phase==='ready'?volume*.35:0;}
function silenceAudio(close=false){
 if(master)master.gain.value=0;
 for(const [voice,gain]of voices){voice.onended=null;try{voice.stop();}catch{/* An already ended voice still needs disconnection. */}voice.disconnect();gain.disconnect();}voices.clear();
 if(close){audioAttempt++;const previous=audio;audio=undefined;master=undefined;soundOn=false;for(const kind of Object.keys(lastCue) as Cue[])delete lastCue[kind];if(previous)void previous.close().catch(()=>{});syncSound();}
}
soundBtn.addEventListener('click',()=>{
 if(phase!=='ready')return;const attempt=++audioAttempt;soundOn=!soundOn;soundError=false;
 if(!soundOn){silenceAudio();syncSound();return;}
 try{
  if(!audio||audio.state==='closed'){audio=new AudioContext();master=audio.createGain();master.connect(audio.destination);}
  const context=audio;void context.resume().catch(()=>{if(audio!==context||audioAttempt!==attempt)return;soundOn=false;soundError=true;silenceAudio();for(const kind of Object.keys(lastCue) as Cue[])delete lastCue[kind];syncSound();});
  syncSound();cue('control');
 }catch{soundOn=false;soundError=true;silenceAudio(true);syncSound();}
});
volumeIn.addEventListener('input',()=>{const n=Number(volumeIn.value);volume=Number.isFinite(n)?Math.max(0,Math.min(1,n)):.5;store.set('qoima.twin.volume',String(volume));syncSound();});
function cue(kind:Cue){
 if(!soundOn||!audio||!master||document.hidden||phase!=='ready'||voices.size>=4)return;// The cooldown is about what people hear in real time; the audio clock lags on start-up and stops while suspended.
 const wall=performance.now()/1000;if(wall-(lastCue[kind]??-9)<.9)return;lastCue[kind]=wall;const now=audio.currentTime;
 try{for(const [f,at,type] of CUE_NOTES[kind]){if(voices.size>=4)break;const o=audio.createOscillator();let g:GainNode;try{g=audio.createGain();}catch(error){o.disconnect();throw error;}const t0=now+at,len=kind==='refuse'?.18:.38;voices.set(o,g);
  o.type=type;o.frequency.value=f;g.gain.setValueAtTime(0,t0);g.gain.linearRampToValueAtTime(.5,t0+.02);g.gain.exponentialRampToValueAtTime(.001,t0+len);o.connect(g).connect(master);o.start(t0);o.stop(t0+len+.02);o.onended=()=>{voices.delete(o);o.disconnect();g.disconnect();};}}
 catch{soundOn=false;soundError=true;delete lastCue[kind];silenceAudio();syncSound();}
}
function cuesBetween(from:number,to:number){
 const shown:Variant[]=['A','B'],fired=new Set<Cue>();
 for(const v of shown)for(const e of DEMO_EVENTS[v])if(e.at_s>from&&e.at_s<=to)fired.add(e.cause.startsWith('Отказ')?'refuse':e.state==='nodata'?'danger':e.state);
 for(const k of fired)cue(k);
}
syncSound();
function setPhase(next:Phase,message:string){phase=next;app.dataset.phase=next;status.textContent=message;retry.hidden=next!=='error';noGl.hidden=true;syncSound();if(next==='error')renderShift();controlTower?.refresh(true);}
/* ---------- no WebGL: say so plainly, show a still frame and pages that work without 3D ---------- */
const noGl=$('#tw-nogl');
function webglAvailable(){
 try{const c=document.createElement('canvas'),gl=c.getContext('webgl2')??c.getContext('webgl');if(!gl)return false;gl.getExtension('WEBGL_lose_context')?.loseContext();return true;}catch{return false;}
}
function showNoGl(){setPhase('error','Этот браузер не может показать 3D-склад: доступ к видеокарте (WebGL) выключен или заблокирован.');retry.hidden=true;noGl.hidden=false;
 // The recorded episode stands in for the live comparison; it starts by itself unless motion is reduced.
 const v=$<HTMLVideoElement>('#tw-nogl-video');if(!reduced.matches)void v.play().catch(()=>{/* autoplay refused: the controls stay */});}

/* ---------- floating surfaces ---------- */
const show=(el:HTMLElement,open:boolean)=>{el.dataset.open=String(open);el.toggleAttribute('inert',!open);};
const sheets=$$('.tw-sheet'),openers=$$<HTMLButtonElement>('button[data-open]'),menu=$('#tw-menu'),menuBtn=$<HTMLButtonElement>('#tw-menu-btn'),modeBtns=$$<HTMLButtonElement>('button[data-mode]');
let sheet:string|null=null;
let controlTower:ControlTowerHandle|undefined,assistant:ReturnType<typeof createAssistant>|undefined;
function setPop(which:'menu'|null){show(menu,which==='menu');menuBtn.setAttribute('aria-expanded',String(which==='menu'));}
/** Desktop panels open on the right and the comparison window narrows instead of hiding under them. */
function layoutPanels(){
 const right=!phone.matches&&!!sheet&&sheet!=='time',sel=!phone.matches&&sheets.find(s=>s.dataset.sheet==='sel')?.dataset.open==='true';
 app.dataset.right=String(right);twin?.setInset((right?376:0)+(sel?(right?346:346):0));
 // Keep the active left column (Control Tower when open, otherwise the shift card) out of the 3D framing on desktop.
 {const leftEl=!phone.matches&&controlTower?.isOpen()?controlTower.element:document.getElementById('tw-shift');const leftEdge=!phone.matches&&leftEl&&!leftEl.hidden&&leftEl.offsetWidth?leftEl.offsetLeft+leftEl.offsetWidth:0;twin?.setInsetLeft(leftEdge?Math.round(leftEdge-14+12):0);}positionBlade();drawMini();
}
for(const s of sheets)s.tabIndex=-1;
/** The high-bay dressing steps aside while someone studies real cargo or the A/B layout change. */
function syncStorage(){twin?.setStorageShown(sheet!=='diff'&&!(selectedId&&selectedKind==='HU'));}
function setSheet(name:string|null){
 if(sheet==='ask'&&name!=='ask')assistant?.stop();
 const prev=sheet,focusWasInside=!!prev&&sheets.some(s=>s.dataset.sheet===prev&&s.contains(document.activeElement));
 sheet=name;app.dataset.openSheet=name??'';syncStorage();for(const s of sheets)if(s.dataset.sheet!=='sel')show(s,s.dataset.sheet===name);
 for(const b of openers)b.setAttribute('aria-expanded',String(b.dataset.open===name));
 if(name&&phone.matches)select(null);setPop(null);if(name==='time')requestAnimationFrame(drawRiver);layoutPanels();
 if(name!=='source'&&openScn)openScenario(null);
 if(focusWasInside&&prev!==name)openers.find(b=>b.dataset.open===prev&&!b.closest('[inert]'))?.focus({preventScroll:true});
}
for(const b of openers)b.addEventListener('click',()=>{
 const name=sheet===b.dataset.open?null:b.dataset.open!;setSheet(name);
 // Keyboard and screen-reader users land in the panel they opened, not back on the dock.
 if(name&&!phone.matches)sheets.find(s=>s.dataset.sheet===name)?.focus({preventScroll:true});
});
for(const b of $$('[data-close]'))b.addEventListener('click',()=>{if(b.closest<HTMLElement>('.tw-sheet')?.dataset.sheet==='sel')select(null);else setSheet(null);});
menuBtn.addEventListener('click',()=>setPop(menu.dataset.open==='true'?null:'menu'));
document.addEventListener('pointerdown',e=>{const tgt=e.target as HTMLElement;if(!tgt.closest('#tw-menu,#tw-menu-btn'))setPop(null);if(!tgt.closest('#tw-search,#tw-search-btn'))setSearch(false);if(!tgt.closest('#tw-mini-box,#tw-plan-open'))setPlan(false);});
/* ---------- plan on small screens: opened from the menu, closes after a jump ---------- */
const planBox=$('#tw-mini-box'),planOpen=()=>app.dataset.plan==='open';
function setPlan(open:boolean){
 if(open===planOpen())return;const hadFocus=planBox.contains(document.activeElement);app.dataset.plan=open?'open':'';
 if(open){setPop(null);miniKey='';requestAnimationFrame(()=>{drawMini();$('#tw-mini-close').focus({preventScroll:true});});}
 else if(hadFocus)menuBtn.focus({preventScroll:true});
}
$('#tw-plan-open').addEventListener('click',()=>setPlan(true));
$('#tw-mini-close').addEventListener('click',()=>setPlan(false));

/* ---------- search ---------- */
const searchBox=$('#tw-search'),searchBtn=$<HTMLButtonElement>('#tw-search-btn'),searchIn=$<HTMLInputElement>('#tw-search-input'),searchList=$('#tw-search-list');
let searchIndex:SearchIndex=[],searchHits:SearchHit[]=[],searchActive=0;
const KIND_ICON:Record<SearchKind,string>={
 actor:'<svg viewBox="0 0 24 24"><circle cx="12" cy="7.5" r="3.2"/><path d="M5.5 20c.6-3.9 3.1-6 6.5-6s5.9 2.1 6.5 6"/></svg>',
 HU:'<svg viewBox="0 0 24 24"><path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/></svg>',
 port:'<svg viewBox="0 0 24 24"><path d="M4 20V5h16v15"/><path d="M8 20V9h8v11"/></svg>',
 zone:'<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 2.5"/></svg>',
 slot:'<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16M12 4v16"/></svg>',
};
function indexBundle(b:WarehouseBundle):SearchEntry[]{
 const role=(r:string)=>b.registry.roles.find(x=>x.role===r)?.label??r,byslot=new Map(b.fixture.inputs.initial_stock.map(h=>[h.location.slot_id,h]));
 return [
  ...b.registry.workers.map(w=>({kind:'actor' as const,id:w.actor_id,title:w.actor_id,sub:role(w.baseline_role)+(w.assigned_vehicle_id?` · ${w.assigned_vehicle_id}`:''),keys:[w.actor_id,role(w.baseline_role),w.baseline_role,w.assigned_vehicle_id??'']})),
  ...b.fixture.inputs.initial_stock.map(h=>({kind:'HU' as const,id:h.handling_unit_id,title:h.sku_id,sub:`${h.archetype_id} · ${shortId(h.location.slot_id)}`,keys:[h.handling_unit_id,h.sku_id,h.archetype_id,shortId(h.location.slot_id)]})),
  ...(b.layout.data.ports as {port_id:string;direction:string}[]).map(p=>{const dir=p.direction==='inbound'?'вход':'выход';return {kind:'port' as const,id:p.port_id,title:p.port_id,sub:`ворота · ${dir}`,keys:[p.port_id,'ворота',dir]};}),
  ...(b.layout.data.zones as {zone_id:string}[]).map(z=>({kind:'zone' as const,id:z.zone_id,title:zoneLabel(z.zone_id),sub:`участок · ${z.zone_id}`,keys:[z.zone_id,zoneLabel(z.zone_id)]})),
  ...b.layout.slots.map(sl=>{const h=byslot.get(sl.slot_id);return {kind:'slot' as const,id:sl.slot_id,title:shortId(sl.slot_id),sub:h?`занята · ${h.sku_id}`:'свободна',keys:[sl.slot_id]};}),
 ];
}
function rebuildSearchIndex(){
 if(!bundle)return;const entries=indexBundle(bundle),known=new Set(entries.map(e=>e.id));
 const allCargo=[...(currentInventory?.variants.A.additions??[]),...(currentInventory?.variants.B.additions??[])];
 for(const row of allCargo)if(!known.has(row.handling_unit_id)){
  const hu=row.cargo;known.add(row.handling_unit_id);entries.push({kind:'HU',id:row.handling_unit_id,title:hu.sku_id,sub:`Дополнительный товар · ${shortId(hu.location.slot_id)}`,keys:[row.handling_unit_id,hu.sku_id,hu.archetype_id,hu.location.slot_id,'дополнительный']});
 }
 for(const entry of entries.filter(e=>e.kind==='HU')){
  const a=inventoryCargo(entry.id,'A'),b=inventoryCargo(entry.id,'B');
  const slotA=a&&cargoSlot(a),slotB=b&&cargoSlot(b);
  if(slotA&&slotB&&slotA!==slotB){entry.sub=`A: ${shortId(slotA)} · B: ${shortId(slotB)}`;entry.keys.push(slotB);}
 }
 for(const entry of entries.filter(e=>e.kind==='slot')){
  const occupancy=(['A','B'] as Variant[]).map(v=>cargoAtSlot(entry.id,v));
  entry.sub=occupancy.map((row,i)=>`${i?'B':'A'}: ${row?row.cargo.sku_id:'свободна'}`).join(' · ');
 }
 if(layoutEnabled&&layoutCandidate)for(const s of layoutCandidate.slots.filter(s=>s.is_new&&!s.reserve_only&&!s.retrieval_blocked)){const hu=currentInventory?.variants.B.cargo.find(row=>row.cargo.location.slot_id===s.slot_id)?.cargo;entries.push({kind:'slot',id:s.slot_id,title:`Новая ячейка · ${s.family} ${s.module_id.split(':').at(-1)} · ${s.slot_id.split(':').slice(-2).join(':')}`,sub:hu?`Только B · ${hu.sku_id}`:'Только B · свободна',keys:[s.slot_id,s.module_id,s.family,'новая',hu?'занята':'свободна','ячейка','адрес','B']});}
 searchIndex=buildIndex(entries);hintMap=new Map(entries.filter(e=>e.kind==='actor'||e.kind==='HU').map(e=>[e.id,e]));if(searchBox.dataset.open==='true')renderSearch();
}
const SEARCH_TRIES=['P01','K03','DEMO_001','OUT_S_EXPRESS','Упаковка','SMALL_E:019'];
function renderSearch(){
 const q=searchIn.value;searchHits=search(searchIndex,q);searchActive=Math.min(searchActive,Math.max(0,searchHits.length-1));
 if(!searchHits.length){
  searchList.innerHTML=`<div class="tw-search-empty">${q.trim()?`<p>По запросу «${esc(q.trim())}» ничего нет. Ищите по ID работника, SKU, воротам, участку или ячейке.</p>`:'<p>Например:</p>'}<div class="tw-search-tries">${SEARCH_TRIES.map(x=>`<button type="button" data-try="${esc(x)}">${esc(x)}</button>`).join('')}</div></div>`;
  searchIn.removeAttribute('aria-activedescendant');return;
 }
 let last='';const side=mode==='side';
 searchList.innerHTML=searchHits.map((h,i)=>{const head=h.kind!==last?`<p class="tw-sgroup">${KIND_RU[h.kind]}</p>`:'';last=h.kind;
  return `${head}<button type="button" class="tw-shit" role="option" id="tw-sh-${i}" data-i="${i}" aria-selected="${i===searchActive}"><i>${KIND_ICON[h.kind]}</i><span><b>${esc(h.title)}</b><small>${esc(h.sub)}</small></span>${side?'<span class="tw-shit-copy"><span data-copy="A" title="Показать на складе A">A</span><span data-copy="B" title="Показать на складе B">B</span></span>':''}</button>`;}).join('');
 searchIn.setAttribute('aria-activedescendant',`tw-sh-${searchActive}`);
}
function setSearch(open:boolean){
 if((searchBox.dataset.open==='true')===open)return;show(searchBox,open);searchBtn.setAttribute('aria-expanded',String(open));
 if(open){setPop(null);searchActive=0;renderSearch();requestAnimationFrame(()=>{searchIn.focus();searchIn.select();});}
}
/** Takes the camera to a search hit on the chosen warehouse copy and selects it where that makes sense. */
function goSearch(h:SearchHit,copy:Variant='A'){
 if(!bundle||!twin)return;if(layoutEnabled&&h.kind==='slot'&&layoutCandidate?.slots.some(s=>s.slot_id===h.id&&s.is_new))copy='B';setSearch(false);const o=twin.offsetOf(copy);
 if(h.kind==='actor'||h.kind==='HU'){select(h.id,h.kind,copy);return;}
 if(h.kind==='slot'){const hu=cargoAtSlot(h.id,copy)?.cargo;if(hu){select(hu.handling_unit_id,'HU',copy);return;}
  const planned=layoutEnabled&&copy==='B'?layoutCandidate?.slots.find(s=>s.slot_id===h.id):null;if(planned){const p=planned.bin_anchor_world;select(null);twin.setFocus({B:{position:[p[0],p[1],p[2]],yaw:0,dims:[1.2,.5,1.2]}});fly([p[0]+o[0],p[1],p[2]+o[2]],16);return;}
  const sl=bundle.layout.slots.find(x=>x.slot_id===h.id);if(sl){const m=bundle.layout.modules[sl.module_index].world_pos;fly([m[0]+o[0],0,m[2]+o[2]],16);}return;}
 if(h.kind==='port'){const p=(bundle.layout.data.ports as {port_id:string;world_pos:XYZ}[]).find(x=>x.port_id===h.id);if(p)fly([p.world_pos[0]+o[0],0,p.world_pos[2]+o[2]],34);return;}
 const z=(bundle.layout.data.zones as {zone_id:string;floor_bounds_xz_m:{min:[number,number];max:[number,number]}}[]).find(x=>x.zone_id===h.id);
 if(z){const b=(layoutEnabled&&copy==='B'?layoutCandidate?.zones.find(q=>q.zone_id===h.id)?.floor_bounds_xz_m:null)??z.floor_bounds_xz_m,w=b.max[0]-b.min[0],d=b.max[1]-b.min[1];fly([(b.min[0]+b.max[0])/2+o[0],0,(b.min[1]+b.max[1])/2+o[2]],Math.min(184,Math.max(24,Math.max(w,d)*1.2+8)));}
}
searchBtn.addEventListener('click',()=>setSearch(searchBox.dataset.open!=='true'));
searchIn.addEventListener('input',()=>{searchActive=0;renderSearch();});
searchIn.addEventListener('keydown',e=>{
 if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();if(!searchHits.length)return;searchActive=(searchActive+(e.key==='ArrowDown'?1:-1)+searchHits.length)%searchHits.length;renderSearch();document.getElementById(`tw-sh-${searchActive}`)?.scrollIntoView({block:'nearest'});}
 else if(e.key==='Enter'){e.preventDefault();const h=searchHits[searchActive];if(h)goSearch(h,e.shiftKey?'B':'A');}
 else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setSearch(false);searchBtn.focus();}
});
searchList.addEventListener('click',e=>{
 const t=e.target as HTMLElement,tryBtn=t.closest<HTMLElement>('[data-try]');if(tryBtn){searchIn.value=tryBtn.dataset.try!;searchActive=0;renderSearch();searchIn.focus();return;}
 const row=t.closest<HTMLElement>('.tw-shit');if(!row)return;goSearch(searchHits[Number(row.dataset.i)],(t.closest<HTMLElement>('[data-copy]')?.dataset.copy as Variant)??'A');
});
document.addEventListener('keydown',e=>{
 if(phase!=='ready')return;const typing=(e.target as HTMLElement).closest('input,textarea,select');
 if(((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k')||(e.key==='/'&&!typing)){e.preventDefault();setSearch(true);}
});

/* ---------- camera fly-to ---------- */
const homeBtn=$<HTMLButtonElement>('#tw-home');let flyRaf=0,flyTarget:{target:XYZ;span:number;dir:XYZ}|null=null;
type CaptureFly={sc:NonNullable<typeof scene>;from:XYZ;target:XYZ;y0:number;e0:number;y1:number;e1:number;ls:number;le:number;dur:number;startMs:number};
let captureFly:CaptureFly|null=null;
function advanceCaptureFly(nowMs:number){
 if(!captureFly)return;
 const f=captureFly;
 if(f.sc!==scene||phase!=='ready'){captureFly=null;flyTarget=null;return;}
 const k=f.dur?Math.min(1,Math.max(0,(nowMs-f.startMs)/f.dur)):1;
 const e=k<.5?4*k*k*k:1-Math.pow(-2*k+2,3)/2;
 const yy=f.y0+(f.y1-f.y0)*e,ee=f.e0+(f.e1-f.e0)*e;
 f.sc.frameAt(f.from.map((v,i)=>v+(f.target[i]-v)*e) as XYZ,Math.exp(f.ls+(f.le-f.ls)*e),[Math.cos(ee)*Math.sin(yy),Math.sin(ee),Math.cos(ee)*Math.cos(yy)]);
 if(k>=1){captureFly=null;flyTarget=null;}
}
/* ---------- minimap ---------- */
let mini:ReturnType<typeof createMinimap>|undefined,miniKey='',zoneRects=new Map<string,{min:[number,number];max:[number,number]}>();
/** Redrawn after every scene render, time step and layout change; skipped when nothing it shows has changed. */
function drawMini(){
 if(!mini||!scene||!twin||phase!=='ready')return;
 const st=scene.frameState(),R=twin.region(),key=JSON.stringify([st,R,mode,nowKey]);if(key===miniKey)return;miniKey=key;
 const quad=R?([[R.x,R.y],[R.x+R.w,R.y],[R.x+R.w,R.y+R.h],[R.x,R.y+R.h]] as const).map(([x,y])=>twin!.ground(x,y,0)):[];
 const states=Object.fromEntries((['A','B'] as Variant[]).map(v=>[v,isDualRun?Object.fromEntries(ATMO_ZONES.map(z=>[z.id,'control' as AtmoState])):Object.fromEntries(Object.entries(sampleAtmosphere(v,t)).map(([id,s])=>[id,s.state]))])) as Record<Variant,Record<string,AtmoState>>;
 mini.draw({shared:mode==='swipe',quad:quad.length&&quad.every(Boolean)?quad.map(p=>[p![0],p![2]] as [number,number]):null,states});
}
/** Axis-aligned tilted3D overview keeps floor corners square on screen; orbit remains available. */
const HOME_DIR:XYZ=[0,1.15,1];
const yawElev=(d:XYZ)=>[Math.atan2(d[0],d[2]),Math.asin(d[1]/Math.hypot(...d))] as const;
const homeShown=()=>{const s=scene?.frameState();if(!s)return;const [y,e]=yawElev(s.dir),[hy,he]=yawElev(HOME_DIR);homeBtn.dataset.shown=String(Math.abs(s.span-overview().span)>1||s.target.some((v,i)=>Math.abs(v-overview().target[i])>1)||Math.abs(y-hy)>.02||Math.abs(e-he)>.02);planView.update();};
/** Animated move; keeps the current viewing angle unless a direction is given. */
function fly(target:XYZ,span:number,dir?:XYZ,durationMs?:number){
 if(!scene)return;nav?.stop();cancelAnimationFrame(flyRaf);const sc=scene,from=sc.frameState();flyTarget={target:[...target],span,dir:[...(dir??from.dir)]};
 const [y0,e0]=yawElev(from.dir),[y1r,e1]=yawElev(dir??from.dir),y1=y0+Math.atan2(Math.sin(y1r-y0),Math.cos(y1r-y0)),turn=Math.hypot(y1-y0,e1-e0);
 // Gentle start and landing; longer trips take a little longer so the speed never spikes.
 const trip=Math.hypot(target[0]-from.target[0],target[2]-from.target[2])/Math.max(span,from.span)+Math.abs(Math.log(span/from.span))+turn,start=performance.now(),dur=reduced.matches?0:(durationMs!==undefined?Math.max(0,durationMs):Math.min(1500,850+trip*420));
 const ease=(x:number)=>x<.5?4*x*x*x:1-Math.pow(-2*x+2,3)/2,ls=Math.log(from.span),le=Math.log(span);
 if(filmBoot.capture){
  captureFly={sc,from:from.target,target:[...target],y0,e0,y1,e1,ls,le,dur,startMs:captureNowMs};
  advanceCaptureFly(captureNowMs);
  homeBtn.dataset.shown=String(Math.abs(span-overview().span)>1||target.some((v,i)=>Math.abs(v-overview().target[i])>1)||(!!dir&&dir!==HOME_DIR));
  return;
 }
 const step=(now:number)=>{flyRaf=0;if(reconcileReducedMotion()||scene!==sc||phase!=='ready')return;const k=dur?Math.min(1,(now-start)/dur):1,e=ease(k);const yy=y0+(y1-y0)*e,ee=e0+(e1-e0)*e;sc.frameAt(from.target.map((v,i)=>v+(target[i]-v)*e) as XYZ,Math.exp(ls+(le-ls)*e),[Math.cos(ee)*Math.sin(yy),Math.sin(ee),Math.cos(ee)*Math.cos(yy)]);if(k<1)flyRaf=requestAnimationFrame(step);else flyTarget=null;};
 flyRaf=requestAnimationFrame(step);homeBtn.dataset.shown=String(Math.abs(span-overview().span)>1||target.some((v,i)=>Math.abs(v-overview().target[i])>1)||(!!dir&&dir!==HOME_DIR));
}
homeBtn.addEventListener('click',()=>fly(overview().target,overview().span,HOME_DIR));
const planView=createTopPlanControl({button:$<HTMLButtonElement>('#tw-plan'),side:()=>mode==='side',size:()=>twin?.region()??{w:host.clientWidth,h:host.clientHeight},frame:()=>scene?.frameState(),fly});

/* ---------- link to this view: same place, moment and mode, opened paused ---------- */
let automation=!isDualRun&&!phone.matches&&pageParams.get('copy')==='C';
function syncAutomation(){
 for(const b of $$<HTMLButtonElement>('button[data-copy]'))b.setAttribute('aria-pressed',String(b.dataset.copy===(automation?'C':'B')));
 twin?.setAutomation(automation);shiftUiSecond=-1;renderShift();
}
for(const button of $$<HTMLButtonElement>('button[data-copy]'))button.addEventListener('click',()=>{
 const next=button.dataset.copy==='C';if(next===automation)return;
 if(!next&&selectedKind==='robot')select(null);
 automation=next;syncAutomation();
 const url=new URL(location.href);if(automation)url.searchParams.set('copy','C');else url.searchParams.delete('copy');
 history.replaceState(null,'',url);
});
const shareBtn=$<HTMLButtonElement>('#tw-share'),SHARE_LABEL='Ссылка на этот вид';
function viewUrl(){
 const u=new URL(location.href);u.searchParams.delete('present');u.searchParams.set('mode',mode);u.searchParams.set('layout',layoutEnabled?'sections':'cargo');u.searchParams.set('stock',inventoryMode==='source530'?'source':'filled');u.searchParams.set('t',String(Math.round(t)));
 const s=scene?.frameState();if(s){const [y,e]=yawElev(s.dir);u.searchParams.set('cam',[...s.target,s.span,y*180/Math.PI,e*180/Math.PI].map(n=>+n.toFixed(1)).join(','));}
 return u.href;
}
shareBtn.addEventListener('click',async()=>{
 const b=shareBtn.querySelector('b')!,url=viewUrl();history.replaceState(null,'',url);
 try{await navigator.clipboard.writeText(url);b.textContent='Ссылка скопирована';}catch{b.textContent='Ссылка — в адресной строке';}
 setTimeout(()=>{b.textContent=SHARE_LABEL;},1800);
});
function readViewUrl(sc:NonNullable<typeof scene>){
 const q=new URL(location.href).searchParams,tt=Number(q.get('t')),c=q.get('cam')?.split(',').map(Number);
 if(q.has('t')&&Number.isFinite(tt)){playing=false;seek(tt);}
 if(c?.length===6&&c.every(Number.isFinite)){
  const y=c[4]*Math.PI/180,e=Math.min(Math.PI/2,Math.max(.2,c[5]*Math.PI/180)),cl=(v:number,a:number,b:number)=>Math.min(b,Math.max(a,v));
  sc.frameAt([cl(c[0],-12,156),c[1],cl(c[2],-12,168)],cl(c[3],10,SPAN_MAX),[Math.cos(e)*Math.sin(y),Math.sin(e),Math.cos(e)*Math.cos(y)]);homeShown();
 }
}

/* ---------- defence walk-through ---------- */
const present=$('#tw-present'),pTitle=$('#tw-present-title'),pText=$('#tw-present-text'),pStep=$('#tw-present-step'),pDots=$('#tw-present-dots'),pPrev=$<HTMLButtonElement>('#tw-present-prev'),pNext=$<HTMLButtonElement>('#tw-present-next');
let stepIndex=-1;
pDots.innerHTML=PRESENTER_STEPS.map(()=>'<i></i>').join('');
function goStep(i:number){
 if(phase!=='ready'||layoutBusy)return;stepIndex=Math.max(0,Math.min(PRESENTER_STEPS.length-1,i));const s=PRESENTER_STEPS[stepIndex];
 app.dataset.presenting='true';show(present,true);setPop(null);select(null);
 pStep.textContent=`Шаг ${stepIndex+1} из ${PRESENTER_STEPS.length}`;[...pDots.children].forEach((d,k)=>d.classList.toggle('is-on',k===stepIndex));
 for(const el of [pTitle,pText])el.style.animation='none';void present.offsetWidth;pTitle.textContent=s.title;pText.textContent=s.text;for(const el of [pTitle,pText])el.style.animation='';
 pPrev.disabled=stepIndex===0;pNext.textContent=stepIndex===PRESENTER_STEPS.length-1?'Завершить':'Дальше';
 setPlaying(false);seek(s.t);setMode(s.mode);setSheet(s.sheet&&!phone.matches?s.sheet:null);const f=focusFor(s.focus,s.mode);fly(f.target,f.span,HOME_DIR);if(s.play)setPlaying(true);
 // A scenario step outlines and frames that scenario's zones; on a phone without the sheet, the outline alone.
 if(s.scenario)openScenario(s.scenario);else if(openScn)openScenario(null);
}
function endPresent(){if(stepIndex<0)return;const had=present.contains(document.activeElement)||document.activeElement===document.body;stepIndex=-1;app.dataset.presenting='false';show(present,false);if(had&&phase==='ready')menuBtn.focus({preventScroll:true});}
function nextPresent(){if(stepIndex<0)return;if(stepIndex>=PRESENTER_STEPS.length-1)endPresent();else goStep(stepIndex+1);}
$('#tw-present-btn').addEventListener('click',()=>goStep(0));
$('#tw-present-close').addEventListener('click',endPresent);
pPrev.addEventListener('click',()=>goStep(stepIndex-1));
pNext.addEventListener('click',nextPresent);

/* ---------- clock ---------- */
const PLAY='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.2v9.6c0 .6.6.9 1.1.6l7.4-4.8c.4-.3.4-.9 0-1.2L6.1 2.6C5.6 2.3 5 2.6 5 3.2z"/></svg>',PAUSE='<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="2.5" width="3.2" height="11" rx="1.2"/><rect x="9.3" y="2.5" width="3.2" height="11" rx="1.2"/></svg>';
function syncPlay(){
 play.innerHTML=playing?PAUSE:PLAY;
 play.setAttribute('aria-label',playing?'Пауза':'Воспроизвести');
 play.disabled=!motionReady||stopped;
 play.setAttribute('aria-busy',String(!motionReady));
 for(const button of $$<HTMLButtonElement>('[data-motion-focus]'))button.disabled=!motionReady;
}
function clockDuration():number{
 if(!runId)return DEMO_DURATION_S;
 const hA=twin?.runSummary('A')?.horizon_s??0,hB=isDualRun?(twin?.runSummary('B')?.horizon_s??0):0,h=Math.max(hA,hB);
 return h>0?h:DEMO_DURATION_S;
}
function seek(next:number,clockAdvance=false){
 if(!clockAdvance)silenceAudio();
 if(!Number.isFinite(next))return;
 if(!clockAdvance&&stopped&&next!==t)releaseStop(false);
 const dur=clockDuration();
 t=Math.round(Math.min(dur,Math.max(0,next))*1e6)/1e6;clockOut.textContent=mmss(t);progress.style.width=(dur>0?t/dur*100:0)+'%';
 river.setAttribute('aria-valuemax',String(Math.round(dur)));
 river.setAttribute('aria-valuenow',String(Math.round(t)));twin?.setTime(t);if(sheet==='time')drawRiver();renderShift();renderNow();renderWorkerStatus();drawMini();
 if(filmBoot.capture){if(!clockAdvance||captureNowMs-captureLastCtRefreshMs>=250){captureLastCtRefreshMs=captureNowMs;controlTower?.refresh(true);}}
 else controlTower?.refresh(!clockAdvance);
}
let shiftUiSecond=-1;
let runState:'off'|'loading'|'ready'|'error'=runId?'loading':'off',runError='';
let runBState:'off'|'loading'|'ready'|'error'=isDualRun?'loading':'off',runBError='';
let runCompare:CompareRunsReport|null=null;
function runErrorReason(err:string):string{
 if(err==='RUN_ID_INVALID')return 'некорректный ID';
 if(err.startsWith('RUN_HTTP_'))return `HTTP ${err.split(':')[0].slice(9)}`;
 return err||'ошибка загрузки';
}
function buildDualActorTags(tlA:CoordinatorTimeline,tlB:CoordinatorTimeline):RunActorTag[]{
 const mapA=new Map(tlA.actors.map(a=>[a.actor_id,a.start_node]));
 const mapB=new Map(tlB.actors.map(a=>[a.actor_id,a.start_node]));
 const tags:RunActorTag[]=[];
 for(const id of [...new Set([...mapA.keys(),...mapB.keys()])].sort()){
  const a=mapA.get(id),b=mapB.get(id);
  if(a!==undefined&&b===undefined)tags.push({actor_id:id,variant:'A',label:`${id} · только A`,kind:'only'});
  else if(b!==undefined&&a===undefined)tags.push({actor_id:id,variant:'B',label:`${id} · только B`,kind:'only'});
  else if(a!==b){tags.push({actor_id:id,variant:'A',label:id,kind:'diff'});tags.push({actor_id:id,variant:'B',label:id,kind:'diff'});}
 }
 return tags;
}
/** «Расчёт»: replays one (A) or two (A & B) stored V3 coordinator runs instead of the demo shift. */
async function loadRun(tw:NonNullable<typeof twin>,data:{layout:Parameters<typeof coordinatorGeometry>[0];registry:{workers:Parameters<typeof coordinatorGeometry>[1]}}){
 if(!runId)return;
 if(!isDualRun){
  try{const run=await loadCoordinatorRun(runId);if(twin!==tw)return;tw.setRun(createCoordinatorTimeline(run,coordinatorGeometry(data.layout,data.registry.workers)));runState='ready';}
  catch(error){if(twin!==tw)return;runState='error';runError=error instanceof Error?error.message:String(error);console.error('Coordinator run failed',error);}
  shiftUiSecond=-1;seek(t);return;
 }
 const geo=coordinatorGeometry(data.layout,data.registry.workers);
 const sameId=runId===runBId;
 const settled=sameId
  ?(await Promise.allSettled([loadCoordinatorRunWithMeta(runId)])).flatMap(r=>[r,r])
  :await Promise.allSettled([loadCoordinatorRunWithMeta(runId),loadCoordinatorRunWithMeta(runBId!)]);
 if(twin!==tw)return;
 const [resA,resB]=settled;
 runCompare=null;
 let loadedA:LoadedCoordinatorRun|null=null,loadedB:LoadedCoordinatorRun|null=null;
 let tlA:CoordinatorTimeline|null=null,tlB:CoordinatorTimeline|null=null;
 if(resA.status==='fulfilled'){
  try{loadedA=resA.value;tlA=createCoordinatorTimeline(resA.value.run,geo);tw.setRun(tlA,'A');runState='ready';runError='';}
  catch(error){tw.setRun(undefined,'A');runState='error';runError=error instanceof Error?error.message:String(error);console.error('Coordinator run A failed',error);}
 }else{
  tw.setRun(undefined,'A');runState='error';runError=resA.reason instanceof Error?resA.reason.message:String(resA.reason);console.error('Coordinator run A failed',resA.reason);
 }
 if(resB.status==='fulfilled'){
  try{loadedB=resB.value;tlB=createCoordinatorTimeline(resB.value.run,geo);tw.setRun(tlB,'B');runBState='ready';runBError='';}
  catch(error){tw.setRun(undefined,'B');runBState='error';runBError=error instanceof Error?error.message:String(error);console.error('Coordinator run B failed',error);}
 }else{
  tw.setRun(undefined,'B');runBState='error';runBError=resB.reason instanceof Error?resB.reason.message:String(resB.reason);console.error('Coordinator run B failed',resB.reason);
 }
 if(loadedA&&loadedB&&tlA&&tlB&&runState==='ready'&&runBState==='ready'){
  runCompare=compareRuns(loadedA,loadedB);
  tw.setRunActorTags(buildDualActorTags(tlA,tlB));
 }else{
  tw.setRunActorTags([]);
 }
 shiftUiSecond=-1;seek(t);
}
function renderDualRun(){
 const sA=twin?.runSummary('A'),sB=twin?.runSummary('B');
 const shortA=runId!.slice(0,8),shortB=runBId!.slice(0,8);
 $('#tw-shift-title').textContent=`Расчёт · A ${shortA} и B ${shortB}`;$('#tw-shift-title').title=`A: ${runId} · B: ${runBId}`;
 $('#tw-source-chip').textContent='Расчёт';$('#tw-source-chip').parentElement!.dataset.qoimaSource='run';
 $('#tw-shift-note').textContent='Источник: журнал событий V3-координатора для A и B. Общее время смены; каждая копия показывает только свой расчёт.';
 $('#tw-robots-status').hidden=true;$('#tw-now').hidden=true;
 const loading=runState==='loading'||runBState==='loading',bothErr=runState==='error'&&runBState==='error';
 $('#tw-shift').dataset.state=loading?'loading':bothErr?'error':'ready';
 const put=(sel:string,text:string)=>{const el=$(sel);if(el.textContent!==text)el.textContent=text;};
 const fmtLine=(v:Variant,st:typeof runState,err:string,s:typeof sA)=>{
  if(st==='loading')return `${v} · загрузка…`;
  if(st==='error'||!s)return `${v} · — (${runErrorReason(err)})`;
  const tail=s.beyond_horizon?` · вне горизонта (конец ${mmss(s.horizon_s)})`:'';
  return `${v} · заказов ${s.orders_arrived} · отобрано ${s.picked} · упаковано ${s.packed} · на ленте ${s.on_belt} · отгружено ${s.shipped}${tail}`;
 };
 if(loading)put('#tw-shift-status','Загружаем прогоны A и B…');
 else if(bothErr)put('#tw-shift-status','Не удалось загрузить прогоны A и B');
 else{
  const part=(v:Variant,st:typeof runState,err:string,s:typeof sA)=>st==='ready'&&s?`${v}: в работе ${s.workers_busy} из ${s.workers_shown}`:`${v}: — (${runErrorReason(err)})`;
  put('#tw-shift-status',`${part('A',runState,runError,sA)} · ${part('B',runBState,runBError,sB)}`);
 }
 put('#tw-shift-A',fmtLine('A',runState,runError,sA));
 put('#tw-shift-B',fmtLine('B',runBState,runBError,sB));
 const diffEl=$('#tw-shift-diff');
 if(runCompare){
  const cyc=runCompare.rows.find(r=>r.key==='cycle_mean');
  const fmtCycle=(val:number|null,reason:string|null)=>val!==null?formatCompareValue(val,'min'):`— (${reason??'нет данных'})`;
  const cA=fmtCycle(cyc?.valueA??null,cyc?.reasonA??null),cB=fmtCycle(cyc?.valueB??null,cyc?.reasonB??null);
  const dStr=cyc&&cyc.delta!==null?` (${formatCompareDelta(cyc.delta,'min',cyc.direction,runCompare.comparability.comparable).text})`:'';
  const verdict=runCompare.comparability.comparable?'сопоставимы':`ограниченная сопоставимость: ${runCompare.comparability.shortSummary??'прогоны отличаются'}`;
  diffEl.hidden=false;diffEl.dataset.comparable=String(runCompare.comparability.comparable);
  put('#tw-shift-diff',`Цикл ср.: A ${cA} · B ${cB}${dStr} · ${verdict}`);
 }else{diffEl.hidden=true;diffEl.textContent='';}
 put('#tw-shift-routes','Движение в A и B — интерполяция записанных операций каждого прогона: узлы маршрута, тик начала и плановый тик конца.');
 return true;
}
function renderRun(){
 if(isDualRun)return renderDualRun();
 const s=twin?.runSummary();
 if(runState==='error'){$('#tw-shift-title').textContent='Демонстрация · расчёт не загружен';$('#tw-source-chip').textContent='Демо-сценарий';$('#tw-source-chip').parentElement!.dataset.qoimaSource='demo';$('#tw-shift-note').textContent=`Прогон ${runId!.slice(0,8)}: ${runError}. Показана демонстрационная смена, это не расчёт.`;return false;}
 $('#tw-shift-title').textContent=`Расчёт · прогон ${runId!.slice(0,8)}`;$('#tw-shift-title').title=runId!;$('#tw-source-chip').textContent='Расчёт';$('#tw-source-chip').parentElement!.dataset.qoimaSource='run';
 $('#tw-shift-note').textContent='Источник: журнал событий V3-координатора. Позиции и счётчики взяты из расчёта; копия B в этом режиме не считается.';
 if(runState!=='ready'||!s){$('#tw-shift').dataset.state='loading';$('#tw-shift-status').textContent='Загружаем прогон расчёта…';$('#tw-shift-A').textContent='';$('#tw-shift-B').textContent='';return true;}
 $('#tw-shift').dataset.state='ready';$('#tw-robots-status').hidden=true;$('#tw-now').hidden=true;
 const put=(sel:string,text:string)=>{const el=$(sel);if(el.textContent!==text)el.textContent=text;};
 put('#tw-shift-status',`В работе ${s.workers_busy} из ${s.workers_shown} задействованных · ${s.workers_not_used} без заданий в расчёте`);
 put('#tw-shift-A',`A · заказов ${s.orders_arrived} · отобрано ${s.picked} · упаковано ${s.packed} · на ленте ${s.on_belt} · отгружено ${s.shipped}`);
 put('#tw-shift-B',`Конец наблюдения ${mmss(s.horizon_s)} · B не считается`);
 put('#tw-shift-routes','Движение — интерполяция записанных операций: узлы маршрута, тик начала и плановый тик конца.');
 return true;
}
function renderShift(){
 // Run counters change at sub-second ticks, so the run panel skips the per-second cache.
 if(runState!=='off'&&renderRun())return;
 const second=Math.floor(t);if(second===shiftUiSecond&&motionReady)return;shiftUiSecond=second;
 const surface=$('#tw-shift'),a=twin?.shiftSummary('A'),b=twin?.shiftSummary('B');
 if(!a||!b){surface.dataset.state=phase==='error'?'error':'loading';$('#tw-shift-status').textContent=phase==='error'?'Смена недоступна. Повторите загрузку склада.':'Подготавливаем бригаду и маршруты…';return;}
 surface.dataset.state='ready';const statusLine=`${a.people} на смене: ${a.registered} штатных + ${a.extra_crew} демо-бригада · ${a.vehicles} погрузчиков`;if($('#tw-shift-status').textContent!==statusLine)$('#tw-shift-status').textContent=statusLine;
 const routes=twin?.shiftRoutes();if(routes)$('#tw-shift-routes').textContent=`Геометрия демо-смены: ${routes.count} маршрута туда и обратно · A ${fmt(routes.A_m,1)} м · B ${fmt(routes.B_m,1)} м. Это сумма длин по одному заданию на маршрут; темп, сроки и задержки постановочные.`;
 for(const [v,s]of [['A',a],['B',b]] as const){$(`#tw-shift-${v}`).textContent=`${v} · ${s.movements_done} передач · ${s.tasks_waiting} в очереди · ${s.late_orders} просрочено`;}
 const robotStatus=$('#tw-robots-status'),robots=twin?.robotSnapshot(),preparing=automation&&!robots&&!!twin&&!twin.robotsReady();
 robotStatus.hidden=!robots&&!preparing;
 if(preparing){$('#tw-shift-B').textContent='C · Автоматизация · демонстрация';robotStatus.textContent='Готовим расписание роботов… пока показана смена B';}
 if(robots){
  const {summary,robot_events}=robots,active=robot_events.find(e=>t>=e.at_s&&t<e.resolved_at_s),
   resolved=robot_events.find(e=>t>=e.resolved_at_s&&t<e.resolved_at_s+7);
  $('#tw-shift-B').textContent='C · Автоматизация · демонстрация';
  robotStatus.textContent=summary.working+' в работе · '+summary.yielding+' уступают · '+summary.charging+' на зарядке · '+summary.waiting+' ожидают'
   +(active?' · Реакция системы: '+active.action:resolved?' · Сбой устранён: '+resolved.action:'');
 }
}
function tick(now:number){raf=0;if(reconcileReducedMotion()||!playing||phase!=='ready'||!motionReady)return;const dt=Math.min(.1,(now-last)/1000);last=now;const before=t,go=pace(now);if(stopped&&!go){setPlaying(false);return;}seek(t+dt*speed*go,true);followStep(dt);if(!isDualRun)cuesBetween(before,t);if(t>=clockDuration()){playing=false;silenceAudio();syncPlay();return;}raf=requestAnimationFrame(tick);}
/* ---------- «Стоп»: everything stands until a person releases it ---------- */
const STOP_MS=900;let stopped=false,stopAt=-Infinity,resumeAfter=false,stopLevel=0,stopRaf=0;
const stopBox=$('#tw-stop'),stopBtn=$<HTMLButtonElement>('#tw-stop-btn');
/** Share of the normal speed: ramps down after «Стоп» and back up after the release. */
function pace(now:number){const u=reduced.matches?1:Math.min(1,Math.max(0,(now-stopAt)/STOP_MS));return stopped?1-u:u;}
function stopLook(){
 cancelAnimationFrame(stopRaf);const from=stopLevel,to=stopped?1:0,t0=performance.now();
 const step=(now:number)=>{const u=reduced.matches?1:Math.min(1,Math.max(0,(now-t0)/STOP_MS));stopLevel=from+(to-from)*u*u*(3-2*u);twin?.setStop(stopLevel);stopRaf=u<1?requestAnimationFrame(step):0;};
 stopRaf=requestAnimationFrame(step);
}
function syncStop(){
 $('#twin').dataset.stopped=String(stopped);stopBtn.setAttribute('aria-pressed',String(stopped));stopBtn.querySelector('span')!.textContent=stopped?'Остановлено':'Стоп';play.disabled=stopped;
 stopBox.hidden=!stopped;renderWorkerStatus();
}
/** What the button holds right now, counted from the scene. */
function stopSummary(){
 const robots=twin?.robotSnapshot()?.robots.length??0,n=(v:Variant)=>twin?.fleet(v).length??0;
 return [`погрузчики на складе A (${n('A')})`,robots?`роботы на складе C (${robots})`:`погрузчики на складе B (${n('B')})`].join(', ');
}
function engageStop(){
 if(stopped||phase!=='ready'||!motionReady||runId)return;
 resumeAfter=playing;stopped=true;stopAt=performance.now();$('#tw-stop-what').textContent=`Стоят ${stopSummary()} и конвейеры.`;syncStop();silenceAudio();stopLook();
}
function releaseStop(resume=resumeAfter){
 if(!stopped)return;stopped=false;stopAt=performance.now();syncStop();stopLook();if(resume)setPlaying(true);
}
stopBtn.addEventListener('click',()=>{if(!stopped){engageStop();$('#tw-stop-release').focus({preventScroll:true});}});
$('#tw-stop-release').addEventListener('click',()=>{releaseStop();stopBtn.focus({preventScroll:true});});
if(runId)stopBtn.hidden=true;
function setPlaying(next:boolean){if(next&&stopped)return;if(filmBoot.capture){playing=next;if(!playing)silenceAudio();syncPlay();return;}playing=next;if(!playing){silenceAudio();if(raf){cancelAnimationFrame(raf);raf=0;}controlTower?.refresh(true);}syncPlay();if(playing&&t>=clockDuration())seek(0);if(playing&&!raf&&phase==='ready'&&motionReady){last=performance.now();raf=requestAnimationFrame(tick);}}
play.addEventListener('click',()=>setPlaying(!playing));
function setSpeed(next:number){
 if(![1,4,8,60].includes(next))return;
 speed=next;
 for(const button of $$<HTMLButtonElement>('[data-speed]'))button.setAttribute('aria-pressed',String(Number(button.dataset.speed)===next));
}
for(const b of $$<HTMLButtonElement>('[data-speed]'))b.addEventListener('click',()=>setSpeed(Number(b.dataset.speed)));
for(const c of CHAPTERS){const b=document.createElement('button');b.type='button';b.textContent=c.label;b.title=mmss(c.at_s);b.addEventListener('click',()=>{setPlaying(false);seek(c.at_s+.01);});$('#tw-chapters').append(b);}

/* ---------- time river ---------- */
const RL=150,LANE=8,GAP=3,GROUP=8;
function drawRiver(){
 const w=river.clientWidth,h=river.clientHeight,d=Math.min(devicePixelRatio||1,2);if(!w||!h)return;
 if(river.width!==Math.round(w*d)||river.height!==Math.round(h*d)){river.width=Math.round(w*d);river.height=Math.round(h*d);}
 const dur=clockDuration(),g=river.getContext('2d')!,sx=(s:number)=>RL+s/dur*(w-RL-6);g.setTransform(d,0,0,d,0,0);g.clearRect(0,0,w,h);
 g.font='500 12px -apple-system,"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif';g.textBaseline='middle';let y=8;
 for(const z of RIVER_ZONES){
  g.fillStyle='#1C2A28';g.textAlign='left';g.fillText(zoneLabel(z),0,y+LANE+GAP/2);
  (['A','B'] as Variant[]).forEach((v,i)=>{
   g.fillStyle='#8A9692';g.textAlign='right';g.fillText(v,RL-10,y+LANE/2+.5);
   for(const s of stateSegments(v,z)){const x0=sx(s.from_s)+1,x1=sx(s.to_s)-1;g.globalAlpha=s.state==='control'?.28:.95;g.fillStyle=STATE_COLOR[s.state];g.beginPath();g.roundRect(x0,y,Math.max(2,x1-x0),LANE,LANE/2);g.fill();}
   g.globalAlpha=1;y+=LANE+(i?0:GAP);
  });
  y+=GROUP;
 }
 const x=sx(t);g.fillStyle='#1C2A28';g.beginPath();g.roundRect(x-1.25,0,2.5,h,1.25);g.fill();g.beginPath();g.arc(x,5,5,0,Math.PI*2);g.fill();
}
const scrub=(e:PointerEvent)=>{const r=river.getBoundingClientRect();seek((e.clientX-r.left-RL)/(r.width-RL-6)*clockDuration());};
river.addEventListener('pointerdown',e=>{river.setPointerCapture(e.pointerId);setPlaying(false);scrub(e);});
river.addEventListener('pointermove',e=>{if(river.hasPointerCapture(e.pointerId))scrub(e);});
river.addEventListener('keydown',e=>{const step=e.key==='ArrowRight'?5:e.key==='ArrowLeft'?-5:0;if(!step)return;e.preventDefault();setPlaying(false);seek(t+step);});
new ResizeObserver(drawRiver).observe(river);

/* ---------- modes, blade ---------- */
let switchTimer=0;
function setMode(requested:Mode,animate=true){
 const next=asMode(requested),changed=next!==mode;mode=next;app.dataset.mode=next;
 clearTimeout(switchTimer);switchTimer=0;host.classList.remove('is-switching');
 for(const b of modeBtns)b.setAttribute('aria-checked',String(b.dataset.mode===next));blade.hidden=next!=='swipe';
 const url=new URL(location.href);url.searchParams.set('mode',next);history.replaceState(null,'',url);
 if(changed&&animate&&!reduced.matches&&phase==='ready'){host.classList.add('is-switching');switchTimer=window.setTimeout(()=>{switchTimer=0;twin?.setMode(mode);host.classList.remove('is-switching');},120);}
 else twin?.setMode(next);
 if(changed&&phase==='ready'&&scene){const o=overview();fly(o.target,o.span);}
 drawMini();
}
for(const b of modeBtns)b.addEventListener('click',()=>setMode(b.dataset.mode as Mode));
/** The blade lives inside the comparison window, which narrows when panels are open. */
/** The comparison region's size comes from a ResizeObserver, which reports after a resize's animation frame;
 *  so the blade is also re-placed after every scene render, where the new size is known (a write only when it moved). */
function positionBlade(){const R=twin?.region(),left=R?`${R.x+R.w*split}px`:split*100+'%';if(blade.style.left!==left)blade.style.left=left;}
const setSplit=(f:number)=>{split=Math.min(.92,Math.max(.08,f));positionBlade();blade.setAttribute('aria-valuenow',String(Math.round(split*100)));twin?.setSplit(split);};
blade.addEventListener('pointerdown',e=>{blade.setPointerCapture(e.pointerId);e.preventDefault();});
blade.addEventListener('pointermove',e=>{if(!blade.hasPointerCapture(e.pointerId))return;const r=host.getBoundingClientRect(),R=twin?.region()??{x:0,w:r.width};setSplit((e.clientX-r.left-R.x)/R.w);});
blade.addEventListener('keydown',e=>{const d=e.key==='ArrowLeft'?-.04:e.key==='ArrowRight'?.04:0;if(d){e.preventDefault();setSplit(split+d);}});
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'){setPop(null);if(planOpen()){setPlan(false);return;}if(stepIndex>=0)endPresent();else if(sheet)setSheet(null);else if(selectedId)select(null);else if(controlTower?.isOpen())controlTower.setOpen(false);return;}
 if(phase!=='ready'||e.altKey||e.ctrlKey||e.metaKey)return;const target=e.target as HTMLElement;if(target.closest('input,select,textarea,[role="slider"]'))return;
 // Presentation clickers send PageDown/PageUp; arrows work too while the walk-through is open.
 if(stepIndex>=0&&['ArrowRight','PageDown','ArrowLeft','PageUp'].includes(e.key)){e.preventDefault();if(e.key==='ArrowRight'||e.key==='PageDown')nextPresent();else goStep(stepIndex-1);return;}
 if(e.key==='p'||e.key==='з'){if(stepIndex>=0)endPresent();else goStep(0);return;}
 if(/^[12]$/.test(e.key)){setMode(MODES[Number(e.key)-1]);return;}
 if('qQйЙeEуУ'.includes(e.key)){nav?.turnBy('qQйЙ'.includes(e.key)?-Math.PI/8:Math.PI/8);return;}
 if(e.key==='+'||e.key==='='||e.key==='-'||e.key==='_'){e.preventDefault();nav?.zoomBy(e.key==='-'||e.key==='_'?1.35:1/1.35);return;}
 if(e.key==='0'){fly(overview().target,overview().span,HOME_DIR);return;}
 if(e.key===' '&&!target.closest('button,a')){e.preventDefault();setPlaying(!playing);}
});

/* ---------- sheet content ---------- */
const rank:Record<AtmoState,number>={control:0,nodata:0,danger:1,sos:2};
/** Open "why" chain in the state sheet, as 'A:ZONE_ID'; kept across re-renders while time moves. */
let openIssue:string|null=null;
const CHAIN_VERB:Record<AtmoState,string>={control:'снова под контролем',danger:'опасность',sos:'SOS',nodata:'нет данных'};
function issueRow(v:Variant,id:string,state:AtmoState,cause:string,since:number){
 const k=`${v}:${id}`,open=openIssue===k,hist=open?zoneHistory(v,id,t):[];
 const chain=open?`<ol class="tw-chain">${hist.map(e=>`<li data-state="${e.state}"><time>${mmss(e.at_s)}</time><span><b>${CHAIN_VERB[e.state]}</b> ${esc(e.cause)}${e.from?`<button type="button" class="tw-src" data-k="${v}:${e.from_id}">волна от «${esc(e.from)}» →</button>`:''}</span></li>`).join('')}</ol>`:'';
 return `<div class="tw-issue-wrap" data-expanded="${open}"><button type="button" class="tw-issue" data-state="${state}" data-k="${k}" aria-expanded="${open}"><i></i><span><b>${esc(zoneLabel(id))} · ${STATE_RU[state]}</b>${esc(cause)}<small>с ${mmss(since)} · ${open?'скрыть причины':'почему и где'}</small></span></button>${chain}</div>`;
}
function renderNow(){
 if(phase!=='ready')return;if(isDualRun){alertDot.dataset.state='control';return;}const a=sampleAtmosphere('A',t),b=sampleAtmosphere('B',t),rec={A:recoveredZones('A',t),B:recoveredZones('B',t)},key=JSON.stringify([a,b,rec,openIssue]);if(key===nowKey)return;nowKey=key;
 const worst=[...Object.values(a),...Object.values(b)].reduce<AtmoState>((w,z)=>rank[z.state]>rank[w]?z.state:w,'control');alertDot.dataset.state=worst;
 const box=$('#tw-now');box.replaceChildren();
 for(const [v,s] of [['A',a],['B',b]] as const){
  const col=document.createElement('div');col.className='tw-now-col';col.dataset.v=v;
  const counts={sos:0,danger:0};for(const z of Object.values(s))if(z.state==='sos'||z.state==='danger')counts[z.state]++;
  const calm=Object.values(s).filter(z=>z.state==='control').length;
  col.innerHTML=`<p class="tw-now-head"><b>${v}</b><span>${VARIANT_TITLE[v]}</span><span class="tw-tally">${counts.sos?`<i data-k="sos">${counts.sos} SOS</i>`:''}${counts.danger?`<i data-k="danger">${counts.danger} под риском</i>`:''}<i data-k="ok">${calm} в контроле</i></span></p>`;
  const issues=Object.entries(s).filter(([,z])=>z.state!=='control').sort((x,y)=>rank[y[1].state]-rank[x[1].state]);
  if(!issues.length)col.insertAdjacentHTML('beforeend','<p class="tw-calm"><i></i>Все участки справляются</p>');
  for(const [id,z] of issues)col.insertAdjacentHTML('beforeend',issueRow(v,id,z.state,z.cause,z.since_s));
  if(rec[v].length){col.insertAdjacentHTML('beforeend','<p class="tw-group">Восстановились</p>');for(const id of rec[v])col.insertAdjacentHTML('beforeend',issueRow(v,id,'control',s[id].cause,s[id].since_s));}
  box.append(col);
 }
}
// Pointing at an issue row outlines its zone in the scene, so «where» is answered before the click.
$('#tw-now').addEventListener('pointerover',e=>{const b=(e.target as HTMLElement).closest<HTMLElement>('.tw-issue,.tw-src');const k=b?.dataset.k,r=k?((layoutEnabled&&k[0]==='B'?layoutCandidate?.zones.find(z=>z.zone_id===k.slice(2))?.floor_bounds_xz_m:undefined)??zoneRects.get(k.slice(2))):undefined;if(r)twin?.highlightZone(r,k![0] as Variant);else restoreHl();});
$('#tw-now').addEventListener('pointerleave',()=>restoreHl());

/* ---------- scenarios N0–N4: declared inputs only, shown on the warehouse ---------- */
let openScn:string|null=null,pinnedHl:{min:[number,number];max:[number,number]}[]|null=null;
/** Hover highlights are temporary; when they end, the open scenario's zones come back. */
function restoreHl(){twin?.highlightZone(pinnedHl,'A');}
$('#tw-scn-note').textContent=NOT_RUN;
const portRows=(list:PortCount[])=>list.map(p=>{const d=p.after-p.before;return `<li data-d="${d>0?'up':d<0?'down':'same'}"><span>${esc(PORT_RU[p.port_id]??p.port_id)}</span><b>${p.before}${d?` → ${p.after}`:''}</b></li>`;}).join('');
function scenarioBody(c:ScenarioCard){
 const ports=c.ports?`<div class="tw-scn-ports"><p>Заявок по воротам${c.ports.inbound.concat(c.ports.outbound).some(p=>p.after!==p.before)?' · было → стало':''}</p><ul>${portRows(c.ports.inbound)}</ul><ul>${portRows(c.ports.outbound)}</ul></div>`:'';
 const src=c.source?`<p class="tw-scn-src">${c.source.task} · <span title="${esc(c.source.path)} · sha256 ${c.source.sha256}">входы ${c.source.sha256.slice(0,8)}</span></p>`:'<p class="tw-scn-src">Входы ещё не зафиксированы — это описание кандидата.</p>';
 return `<div class="tw-scn-body"><p>${esc(c.idea)}</p>${ports}<ul class="tw-scn-changes">${c.changes.map(x=>`<li>${esc(x)}</li>`).join('')}</ul><p class="tw-scn-same"><b>Одинаково в A и B.</b> ${esc(c.same)}</p>${c.id==='N4'?'<p><a href="scenario-v3.html">Открыть сценарий N4 с перестановкой людей →</a></p>':''}${src}</div>`;
}
function renderScenarios(){
 $('#tw-scn').innerHTML=SCENARIOS.map(c=>{const open=openScn===c.id;return `<article class="tw-scn" data-open="${open}"><button type="button" class="tw-scn-head" data-scn="${c.id}" aria-expanded="${open}"><span class="tw-scn-n">${c.id}</span><b>${esc(c.title)}</b><i data-status="${c.status}">${STATUS_RU[c.status]}</i></button>${open?scenarioBody(c):''}</article>`;}).join('');
}
/** Opening a card outlines its zones on A and frames them; closing restores the plain view. */
function openScenario(id:string|null){
 openScn=id;const c=SCENARIOS.find(s=>s.id===id);renderScenarios();
 // Gate tags carry the same numbers as the card, pinned above each gate.
 const gatePos=new Map((bundle?.fixture.inputs.ports??[]).map(p=>[p.port_id as string,p.world_pos as XYZ]));
 const tags=!c?[]:c.ports?[...c.ports.inbound,...c.ports.outbound].map(p=>({port_id:p.port_id,value:`${p.before}${p.after!==p.before?` → ${p.after}`:''}`,d:(p.after>p.before?'up':p.after<p.before?'down':'same') as 'up'|'down'|'same'}))
  :(c.gateNotes??[]).map(n=>({port_id:n.port_id,value:n.text,d:'up' as const}));
 twin?.setGateTags(tags.filter(g=>gatePos.has(g.port_id)).map(g=>({pos:gatePos.get(g.port_id)!,title:PORT_RU[g.port_id]??g.port_id,value:g.value,d:g.d})));
 const rects=c?c.focus.map(z=>zoneRects.get(z)).filter((r):r is NonNullable<typeof r>=>!!r):[];pinnedHl=rects.length?rects:null;restoreHl();
 if(!rects.length||phase!=='ready')return;
 const x0=Math.min(...rects.map(r=>r.min[0])),x1=Math.max(...rects.map(r=>r.max[0])),z0=Math.min(...rects.map(r=>r.min[1])),z1=Math.max(...rects.map(r=>r.max[1]));
 const span=Math.min(184,Math.max(48,Math.max(x1-x0,z1-z0)*1.1+12));let cx=(x0+x1)/2,cz=(z0+z1)/2;
 // On a phone the sheet covers the lower half: aim below the zones so they land in the visible top part.
 if(phone.matches&&scene){const d=scene.frameState().dir,h=Math.hypot(d[0],d[2])||1,k=span*.95;cx+=d[0]/h*k;cz+=d[2]/h*k;}
 fly([cx,0,cz],span);
}
$('#tw-scn').addEventListener('click',e=>{const b=(e.target as HTMLElement).closest<HTMLElement>('[data-scn]');if(!b)return;const id=b.dataset.scn!;openScenario(openScn===id?null:id);document.querySelector<HTMLElement>(`[data-scn="${id}"]`)?.focus({preventScroll:true});});
renderScenarios();
$('#tw-now').addEventListener('click',e=>{
 const b=(e.target as HTMLElement).closest<HTMLButtonElement>('.tw-issue,.tw-src');if(!b)return;const k=b.dataset.k!,id=k.slice(2);
 // A wave link always opens its source; an issue row toggles.
 openIssue=b.classList.contains('tw-src')||openIssue!==k?k:null;nowKey='';
 // Expanding a row should not replay the entry animation of every row.
 const box=$('#tw-now');box.classList.add('tw-quiet');renderNow();requestAnimationFrame(()=>box.classList.remove('tw-quiet'));
 const f=openIssue&&twin?.zoneFocus(id,k[0] as Variant);if(f)fly(f.target,f.span);
 document.querySelector<HTMLButtonElement>(`.tw-issue[data-k="${k}"]`)?.focus({preventScroll:true});
});
function renderMoves(){
 if(layoutEnabled&&layoutCandidate){
  // The layout block above already lists racks, area and what stays the same; here only the per-family breakdown.
  $('#tw-diff-summary').hidden=true;
  const list=$('#tw-moves');list.replaceChildren();const names:Record<string,string>={SMALL:'Малые короба',STANDARD:'Стандартные короба',HEAVY:'Тяжёлые грузы',LONG:'Длинномер',FLEX:'Гибкое хранение'};
  for(const family of ['SMALL','STANDARD','HEAVY','LONG','FLEX']){const before=bundle!.layout.modules.filter(m=>m.family===family).length,after=layoutCandidate.modules.filter(m=>m.family===family).length,li=document.createElement('li');li.className='tw-empty';li.textContent=`${names[family]}: ${before} → ${after} модулей`;list.append(li);}return;
 }
 const total=moves.reduce((s,m)=>s+m.move_m,0),gain=moves.reduce((s,m)=>s+m.before_m-m.after_m,0),outbound=bundle!.fixture.inputs.requests.filter(r=>r.direction==='outbound').length;
 $('#tw-diff-summary').hidden=false;$('#tw-diff-summary').innerHTML=[['Переносов',`${moves.length}<small> из ${outbound}</small>`],['Ближе к воротам',`${fmt(gain)}<small> м</small>`],['Цена переносов',`${fmt(total)}<small> м</small>`],['Исходный снимок','530<small> ГЕ · 24 чел.</small>']].map(([k,v])=>`<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
 const list=$('#tw-moves');list.replaceChildren();
 moves.forEach((m,i)=>{const li=document.createElement('li'),b=document.createElement('button');b.type='button';b.dataset.id=m.id;
  b.innerHTML=`<span class="tw-n">${i+1}</span><span><b>${esc(m.sku)}</b><small>${esc(m.archetype)} · к ${esc(m.port_id)}</small></span><span class="tw-gain">−${fmt(m.before_m-m.after_m)} м</span>`;
  b.addEventListener('click',()=>select(m.id,'HU'));li.append(b);list.append(li);});
 if(!moves.length)list.innerHTML='<li class="tw-empty">Ни один перенос не прошёл проверку адреса, поэтому B совпадает с A.</li>';
}
const ARROW='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M14 7l5 5-5 5"/></svg>';
function select(id:string|null,kind='HU',copy:Variant='A'){
 if(kind==='HU'&&id)copy=selectionCopy(id,copy);
 const off=twin?.offsetOf(copy)??[0,0,0],offB=twin?.offsetOf('B')??[0,0,0];
 if(id!==selectedId)follow=false;selectedCopy=copy;
 selectedId=id;selectedKind=kind;statusKey='';syncStorage();twin?.setSelectionTag('A','');twin?.setSelectionTag('B','');const moved=moves.find(m=>m.id===id);twin?.setSelected(kind==='HU'?id:null);twin?.setSelectedActor(kind==='actor'?id:null);twin?.setSelectedRobot(kind==='robot'?id:null);
 // Any other picked unit is marked where it stands in each copy (in B: its place in the new layout).
 {const a=kind==='HU'&&!moved&&id?inventoryCargo(id,'A'):undefined,b=kind==='HU'&&!moved&&id?inventoryCargo(id,'B'):undefined;
  twin?.setFocus(a||b?{...(a?{A:pose(a)}:{}),...(b?{B:pose(b)}:{})}:null);}
 for(const b of $$<HTMLButtonElement>('.tw-moves button'))b.setAttribute('aria-pressed',String(b.dataset.id===id));
 const panel=sheets.find(s=>s.dataset.sheet==='sel')!;if(!id||!bundle){show(panel,false);layoutPanels();return;}
 if(phone.matches&&sheet)setSheet(null);
 const box=$('#tw-selection'),kv=(rows:[string,string][])=>`<dl class="tw-kv">${rows.map(([k,v])=>`<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
 if(kind==='HU'){const binding=inventoryCargo(id,copy),hu=binding?.cargo??bundle.fixture.inputs.initial_stock.find(h=>h.handling_unit_id===id);if(!hu)return;
  $('#sh-sel').textContent='Груз';
  const route=moved?`<div class="tw-route"><div><small>Было · A</small><span>${esc(hu.location.slot_id.replace('v3:slot:',''))}</span></div>${ARROW}<div><small>Стало · B</small><span>${esc(moved.to_slot.replace('v3:slot:',''))}</span></div></div>`:`<div class="tw-route"><div style="grid-column:1/-1"><small>Адрес</small><span>${esc(hu.location.slot_id.replace('v3:slot:',''))} · ${layoutEnabled&&copy==='B'?'ячейка в новой планировке':'исходная ячейка'}</span></div></div>`;
  // A moved unit is framed from its old place in A to its new place in B, wherever B stands.
  if(moved){const a=moved.a.position,b=[moved.b.position[0]+offB[0],moved.b.position[1],moved.b.position[2]+offB[2]],d=Math.hypot(a[0]-b[0],a[2]-b[2]);fly([(a[0]+b[0])/2,0,(a[2]+b[2])/2],Math.min(184,Math.max(18,d*1.5+10)));}
  else{const pos=binding?.position;if(pos)fly([pos[0]+off[0],0,pos[2]+off[2]],16);}
  box.innerHTML=`<h3>${esc(hu.sku_id)}</h3><p class="tw-sub">${esc(hu.archetype_id)} · ${fmt(hu.gross_mass_kg,2)} кг</p>${route}`+kv([['Количество',fmt(hu.quantity_units)+' ед.'],['Габариты',hu.dimensions_xyz_m.map(x=>fmt(x,2)).join(' × ')+' м'],...(moved?[['Ворота',moved.port_id],['До ворот',`${fmt(moved.before_m)} → ${fmt(moved.after_m)} м`],['Перенос',`${fmt(moved.move_m)} м по прямой`]] as [string,string][]:[])]);}
 else if(kind==='robot'){
  const robot=twin?.robot(id);if(!robot)return;
  $('#sh-sel').textContent='Робот · демонстрация';
  const [x,y,z]=robot.position;fly([x+offB[0],y,z+offB[2]],14);
  box.innerHTML=`<h3>${esc(id)}</h3><p class="tw-sub">${ROBOT_KIND_LABEL[robot.kind]}</p><div id="tw-rstatus"></div>${robot.kind==='amr'||robot.kind==='agv'?`<button type="button" class="tw-veh-follow" aria-pressed="${follow}">${follow?'Остановить слежение':'Следить камерой'}</button>`:''}<p class="tw-note">Демонстрационная смена: расписание роботов рассчитано по допущениям, это не живые машины.</p>`;
  const button=box.querySelector<HTMLButtonElement>('.tw-veh-follow');
  button?.addEventListener('click',()=>{follow=!follow;button.setAttribute('aria-pressed',String(follow));button.textContent=follow?'Остановить слежение':'Следить камерой';if(follow&&!playing)setPlaying(true);});
 }
 else{const shift=twin?.shiftActor(id),registered=bundle.registry.workers.find(w=>w.actor_id===id),w=registered??(shift?{actor_id:shift.id,baseline_role:shift.role,assigned_vehicle_id:shift.vehicle}:null);if(!w)return;$('#sh-sel').textContent=shift?.vehicle?'Погрузчик':shift?.extra?'Демо-бригада':'Работник';
  const spot=twin?.workers(copy).find(s=>s.actor_id===id),head=twin?.actorPosition(id,copy);if(head)fly([head[0]+off[0],0,head[2]+off[2]],shift?.vehicle?14:20,shift?.vehicle&&(scene?.frameState().dir[1]??1)>.6?[.62,.52,.59]:undefined);
  box.innerHTML=`<h3>${esc(shift?.extra?'Дополнительная бригада':w.actor_id)}</h3><p class="tw-sub">${esc(bundle.registry.roles.find(r=>r.role===w.baseline_role)?.label??w.baseline_role)}${spot?.zone_id?` · ${esc(zoneLabel(spot.zone_id))}`:''}</p><div id="tw-wstatus" class="tw-wstatus"></div>`+kv([['Смена',shift?.extra?'Демонстрация · дополнительный работник':'Демонстрация · штатный работник'],['Техника',w.assigned_vehicle_id??'—'],...(shift?[['Маршрут A → B',`${fmt(shift.A_m,1)} → ${fmt(shift.B_m,1)} м туда и обратно`],['Основа расстояния','Геометрия маршрутов; темп и ожидания постановочные']] as [string,string][]:[])])+`<p class="tw-note">Насыщенная смена · демонстрация. Задания, очереди и реакции не являются результатом расчётного движка.</p>`;}
 if(kind==='actor'&&twin?.shiftActor(id)?.vehicle&&twin.fleet('A').length)vehicleCard(box,id);
 show(panel,true);layoutPanels();renderWorkerStatus();
}

/* ---------- forklift card: what the machine is doing now, and the same machine in both copies ---------- */
let follow=false,selectedCopy:Variant='A';
const VEHICLE_PHASE:Record<string,string>={ready:'Ждёт задания','to-slot':'Едет к ячейке',handling:'Работает у ячейки',waiting:'Ждёт у ячейки','to-handoff':'Едет к передаче',handoff:'На передаче','handoff-queue':'В очереди на передачу',blocked:'Проезд закрыт'};
const VEHICLE_STEPS:[string,string[]][]=[['К ячейке',['to-slot']],['У ячейки',['handling','waiting']],['К передаче',['to-handoff']],['Передача',['handoff','handoff-queue']]];
const phaseText=(p:string)=>VEHICLE_PHASE[p]??p;
function vehicleCard(box:HTMLElement,driver:string){
 const info=twin!.shiftActor(driver)!;
 box.innerHTML=`<h3>${esc(info.vehicle!)}</h3><p class="tw-sub">Водитель ${esc(driver)} · ${esc(zoneLabel(info.zone))}</p><div id="tw-vstatus"></div><button type="button" class="tw-veh-follow" aria-pressed="${follow}">${follow?'Остановить слежение':'Следить камерой'}</button><div class="tw-veh-fleet" role="group" aria-label="Весь парк"></div><p class="tw-note">Демонстрационная смена: расписание постановочное, не результат расчётного движка. Маршрут A ${fmt(info.A_m,1)} м · B ${fmt(info.B_m,1)} м туда и обратно.</p>`;
 const button=box.querySelector<HTMLButtonElement>('.tw-veh-follow')!;
 button.addEventListener('click',()=>{follow=!follow;button.setAttribute('aria-pressed',String(follow));button.textContent=follow?'Остановить слежение':'Следить камерой';if(follow&&!playing)setPlaying(true);});
 const list=box.querySelector('.tw-veh-fleet')!;
 for(const f of twin!.fleet('A')){const b=document.createElement('button');b.type='button';b.dataset.driver=f.driver;b.setAttribute('aria-pressed',String(f.driver===driver));b.innerHTML=`<i></i>${esc(f.id.replace('DEMO-',''))}`;b.title=f.id;b.addEventListener('click',()=>select(f.driver,'actor',selectedCopy));list.append(b);}
}
function renderVehicle(driver:string){
 const box=document.getElementById('tw-vstatus');if(!box||!twin)return false;
 const fleets={A:twin.fleet('A'),B:twin.fleet('B')},copy:Variant=fleets[selectedCopy].length?selectedCopy:'A',of=(v:Variant)=>fleets[v].find(f=>f.driver===driver),me=of(copy);if(!me)return false;
 for(const v of ['A','B'] as Variant[]){const f=of(v);twin.setSelectionTag(v,f?`${f.id} · ${phaseText(f.phase)}`:'');}
 const cell=(f:(x:NonNullable<typeof me>)=>string)=>(['A','B'] as Variant[]).map(v=>{const x=of(v);return `<td>${x?f(x):'—'}</td>`;}).join('');
 const html=`<p class="tw-veh-state" data-wait="${me.waiting}"><i></i>${copy} · ${phaseText(me.phase)}</p><div class="tw-veh-bar"><i style="width:${Math.round(me.phase==='ready'?0:me.progress*100)}%"></i></div><ol class="tw-veh-steps">${VEHICLE_STEPS.map(([label,keys])=>`<li data-on="${keys.includes(me.phase)}">${label}</li>`).join('')}</ol>`
  +`<table class="tw-veh-table"><thead><tr><th></th><th>A</th><th>B</th></tr></thead><tbody><tr><th>Рейсов выполнено</th>${cell(x=>String(x.done))}</tr><tr><th>Заданий в очереди</th>${cell(x=>String(x.queued))}</tr><tr><th>Скорость, м/с</th>${cell(x=>fmt(x.speed,1))}</tr><tr><th>На вилах</th>${cell(x=>x.carry?'паллета':'пусто')}</tr></tbody></table>`;
 if(html!==statusKey){statusKey=html;box.innerHTML=html;for(const b of $$<HTMLButtonElement>('.tw-veh-fleet button'))b.dataset.wait=String(!!fleets[copy].find(f=>f.driver===b.dataset.driver)?.waiting);}
 return true;
}
/** Keeps the selected forklift in the middle of the view; the angle and zoom stay the user's. */
function followStep(dt:number){
 if(!follow||flyRaf||!scene||!twin||!selectedId)return;
 const r=selectedKind==='robot'?twin.robot(selectedId):undefined,f=r?{x:r.position[0],z:r.position[2]}:twin.fleet(selectedCopy).find(x=>x.driver===selectedId);if(!f){follow=false;return;}
 const off=twin.offsetOf(r?'B':selectedCopy),s=scene.frameState(),k=1-Math.exp(-dt*5);
 scene.frameAt([s.target[0]+(f.x+off[0]-s.target[0])*k,s.target[1]*(1-k),s.target[2]+(f.z+off[2]-s.target[2])*k],s.span,s.dir);
}
let selectedKind='HU',statusKey='';
function renderWorkerStatus(){
 if(selectedKind==='robot'&&selectedId){
  const robot=twin?.robot(selectedId),box=document.getElementById('tw-rstatus');if(!twin||!robot||!box)return;
  const state=ROBOT_PHASE_LABEL[robot.phase],charge=robot.battery===null?null:Math.floor(robot.battery*100),task=robot.task?.action??(robot.phase==='charging'?'Сессия зарядки':'Ожидает выпуска задания или свободного маршрута');
  const decision=robot.task?twin.robotDecision(robot.task.id):null,rank=(c:{outcome:string},i:number,all:{outcome:string}[])=>c.outcome==='chosen'?0:all.findIndex(x=>x.outcome===c.outcome)===i?1:2,
   // The chosen one, then one robot for every other reason, then the rest.
   rows=decision?decision.candidates.map((c,i,all)=>({c,k:rank(c,i,all)})).sort((a,b)=>a.k-b.k).slice(0,5).map(x=>x.c):[];
  twin.setSelectionTag('B',`${robot.id} · ${stopped?'Остановлен':state}`);
  const html=`<p class="tw-veh-state" data-stop="${stopped}" data-wait="${robot.phase==='yield'||robot.phase==='waiting'}"><i></i>${stopped?'Остановлен человеком':state}</p><p class="tw-rob-power">${charge===null?'питание от сети':`заряд ${charge} %`}</p>${charge===null?'':`<div class="tw-veh-bar"><i style="width:${charge}%"></i></div>`}<p class="tw-rob-task">${esc(task.replace('Отбор с ','Отбор · ').replace(/DEMO-picker-(\d+)/g,'сборщик $1'))}</p>`
   +(rows.length?`<p class="tw-rob-why">Кого сравнил диспетчер</p><ul class="tw-rob-pick">${rows.map(c=>`<li data-outcome="${c.outcome}"><b>${esc(c.robot_id)}</b><span>${OUTCOME_LABEL[c.outcome]}</span></li>`).join('')}</ul>`:'');
  if(html!==statusKey){statusKey=html;box.innerHTML=html;}return;
 }
 if(selectedKind==='actor'&&selectedId&&renderVehicle(selectedId))return;
 const box=document.getElementById('tw-wstatus');if(!box||!twin||selectedKind!=='actor'||!selectedId)return;const spots=twin.workers(),id=selectedId;
 const rows=(['A','B'] as Variant[]).map(v=>[v,reactionsAt(v,t,spots).find(r=>r.actor_id===id)?.bubble??'calm',workerStatus(v,t,spots,id)] as const),key=JSON.stringify(rows);
 if(key===statusKey)return;statusKey=key;
 box.innerHTML=rows.map(([v,b,text])=>`<p data-b="${b}"><b>${v}</b><span>${esc(text)}</span></p>`).join('');
}
/** A tap (not a drag) in the viewport selects what is under it; the navigation tells taps and drags apart. */
function tapAt(x:number,y:number){if(phase!=='ready')return;const hit=twin?.pick(x,y);if(hit&&hit.kind!=='module')select(hit.id,hit.kind,hit.variant);}
let nav:ReturnType<typeof createNavigation>|undefined;
/* ---------- hover hint: what is under the mouse, before you click ---------- */
const hint=$('#tw-hint');let hintMap=new Map<string,SearchEntry>(),hintXY:[number,number]|null=null,hintTimer=0,hintLast=0,hintKey='';
function hideHint(){clearTimeout(hintTimer);hintTimer=0;hintXY=null;hintKey='';hint.hidden=true;host.classList.remove('is-hot');}
function probeHint(){
 hintTimer=0;hintLast=performance.now();if(!hintXY||!twin||phase!=='ready')return;const [x,y]=hintXY,hit=twin.pick(x,y),robot=hit?.kind==='robot'?twin.robot(hit.id):undefined,e=robot?{kind:'robot',title:robot.id,sub:ROBOT_KIND_LABEL[robot.kind]}:hit&&hit.kind!=='module'?hintMap.get(hit.id):undefined,vehicle=hit?.kind==='actor'?twin.shiftActor(hit.id)?.vehicle:null;
 host.classList.toggle('is-hot',!!e);if(!e||!hit){hint.hidden=true;hintKey='';return;}
 const key=hit.variant+hit.id;if(key!==hintKey){hintKey=key;hint.innerHTML=`${mode==='side'?`<em>${hit.variant}</em>`:''}<b>${esc(vehicle??e.title)}</b><span>${vehicle?'Погрузчик':e.kind==='actor'?'Работник':e.kind==='robot'?'Робот':'Груз'} · ${esc(e.sub)}</span><small>клик — подробнее</small>`;}
 hint.hidden=false;const w=hint.offsetWidth,h=hint.offsetHeight,W=host.clientWidth,H=host.clientHeight;
 hint.style.translate=`${Math.min(x+16,W-w-8)}px ${y+20+h>H-90?y-h-14:y+20}px`;
}
host.addEventListener('pointermove',e=>{
 if(e.pointerType!=='mouse'||e.buttons||phase!=='ready'||e.target!==host.querySelector('canvas')){hideHint();return;}
 const r=host.getBoundingClientRect();hintXY=[e.clientX-r.left,e.clientY-r.top];
 // Picking is a raycast: at most ~12 per second, and only while the mouse actually moves.
 if(!hintTimer)hintTimer=window.setTimeout(probeHint,Math.max(0,80-(performance.now()-hintLast)));
});
host.addEventListener('pointerleave',hideHint);host.addEventListener('pointerdown',hideHint);

/* ---------- loading ---------- */
async function readLocal(path:string,signal:AbortSignal){const r=await fetch(import.meta.env.BASE_URL+path.replace(/^\//,''),{signal,cache:'no-store'});if(!r.ok)throw Error(r.status===404?'В локальном пакете не хватает данных склада V3.':'Данные склада временно недоступны. Повторите загрузку.');return r.text();}
const pose=(b:BoundCargo):Pose=>({position:[...b.position],yaw:b.yaw_rad,dims:[...b.cargo.dimensions_xyz_m]});
function clearSelectionState(){selectedId=null;selectedKind='HU';statusKey='';for(const button of $$<HTMLButtonElement>('.tw-moves button'))button.setAttribute('aria-pressed','false');show(sheets.find(s=>s.dataset.sheet==='sel')!,false);$('#tw-selection').replaceChildren();}
function disposeAll(){film?.dispose();film=undefined;motionReady=false;syncPlay();silenceAudio();nav?.dispose();nav=undefined;mini=undefined;miniKey='';cancelAnimationFrame(raf);raf=0;cancelAnimationFrame(flyRaf);flyRaf=0;captureFly=null;flyTarget=null;clearTimeout(switchTimer);switchTimer=0;host.classList.remove('is-switching');twin?.dispose();twin=undefined;scene?.dispose();scene=undefined;bundle=undefined;currentInventory=undefined;slottingBindingsB=[];moves=[];slottingMoves=[];layoutCandidate=null;layoutSourceTexts=undefined;layoutAccess=null;layoutEnabled=false;layoutBusy=false;nowKey='';clearSelectionState();endPresent();}
async function load(){
 const token=++serial;controller?.abort();controller=new AbortController();const owned=controller;disposeAll();
 if(!webglAvailable()){showNoGl();return;}
 setPhase('loading','Открываем склад…');
 const timeout=setTimeout(()=>owned.abort(),90000);
 try{
  const keys=Object.keys(WAREHOUSE_BASE_FILES) as (keyof WarehouseTexts)[],values=await Promise.all(keys.map(k=>readLocal(WAREHOUSE_BASE_FILES[k],owned.signal)));
  const sourceTexts=Object.fromEntries(keys.map((k,i)=>[k,values[i]])) as WarehouseTexts;
  const data=await adaptWarehouseV3(sourceTexts);if(token!==serial)return;
  const tw=createTwinRenderer(data,layer,()=>reduced.matches);twin=tw;if(filmBoot.capture)tw.setFilmCaptureMode(true);if(filmBoot.active)tw.setFilmFullBleed(true);if(isDualRun){tw.setVariantLabel('A','A',` · ${runId!.slice(0,8)}`);tw.setVariantLabel('B','B',` · ${runBId!.slice(0,8)}`);}layoutPanels();tw.onBubble((id,v)=>select(id,'actor',v));
  // The A/B labels stand by their warehouse: a click takes you to that one, to look at it on its own.
  tw.onLabel(v=>{const o=tw.offsetOf(v);fly([OVERVIEW.target[0],OVERVIEW.target[1],OVERVIEW.target[2]+o[2]],mode==='side'?150:OVERVIEW.span);});
  let world:Scene|undefined;
   const sc=await createWarehouseScene(host,data,{signal:owned.signal,progress:(done,total)=>{if(token===serial)setPhase('loading',`Собираем склад · ${Math.round(done/total*100)}%`);},select:()=>{},lensView:tw.lensView,setLensRender:tw.setLensRender,requestLensRender:tw.draw,renderPass:(r,s,c)=>{world=s;tw.renderPass(r,s,c);positionBlade();drawMini();homeShown();}});
  if(token!==serial){sc.dispose();return;}scene=sc;bundle=data;layoutSourceTexts=sourceTexts;setPhase('loading','Проверяем перестройку…');
  if(isDualRun){
   tw.capture('A');tw.capture('B');slottingBindingsB=sc.getCargoBindings();moves=[];slottingMoves=[];tw.setMoves([],()=>{});
  }else{
   // B: greedy, each move admitted by the real cargo rules; rejected candidates leave state untouched.
   const accepted:{c:ReturnType<typeof outboundCandidates>[number];slot_id:string;after_m:number;move_m:number}[]=[];
   for(const c of outboundCandidates(data))for(const cand of c.candidates){const r=sc.applyCargoBindings([{handling_unit_id:c.hu.handling_unit_id,destination:{kind:'storage_slot',slot_id:cand.slot_id}}]);if(r?.ok){accepted.push({c,...cand});break;}}
   tw.capture('B');slottingBindingsB=sc.getCargoBindings();const posesB=new Map(slottingBindingsB.map(b=>[b.handling_unit_id,pose(b)]));
   sc.resetCargoBindings();tw.capture('A');const posesA=new Map(sc.getCargoBindings().map(b=>[b.handling_unit_id,pose(b)]));
   moves=accepted.map(({c,slot_id,after_m,move_m})=>({id:c.hu.handling_unit_id,sku:c.hu.sku_id,archetype:c.hu.archetype_id,from_slot:c.from_slot,to_slot:slot_id,port_id:c.port_id,before_m:c.before_m,after_m,move_m,a:posesA.get(c.hu.handling_unit_id)!,b:posesB.get(c.hu.handling_unit_id)!}));
   slottingMoves=moves;
   tw.setMoves(moves,id=>select(id,'HU'));
  }
  {const entries=indexBundle(data);searchIndex=buildIndex(entries);hintMap=new Map(entries.filter(e=>e.kind==='actor'||e.kind==='HU').map(e=>[e.id,e]));}
  nav=createNavigation({host,wheelAlso:[layer],scene:sc,ground:tw.ground,reduced:()=>reduced.matches,onTap:tapAt,onInput:()=>{cancelAnimationFrame(flyRaf);flyRaf=0;captureFly=null;flyTarget=null;hideHint();},onMove:homeShown});
  type Z={zone_id:string;floor_bounds_xz_m:{min:[number,number];max:[number,number]}};
  // Aisles (CLEAR_*) are not places to go to; the plan lists the working zones only.
  mini=createMinimap($<HTMLCanvasElement>('#tw-mini'),$('#tw-mini-cap'),{size:[144,72],shiftZ:SIDE_SHIFT[2],
   zones:(data.layout.data.zones as Z[]).filter(z=>!z.zone_id.startsWith('CLEAR_')).map(z=>({id:z.zone_id,label:zoneLabel(z.zone_id),...z.floor_bounds_xz_m})),
   modules:data.layout.modules.map(m=>({id:m.module_id,min:[m.outer_bounds_world.min[0],m.outer_bounds_world.min[2]] as [number,number],max:[m.outer_bounds_world.max[0],m.outer_bounds_world.max[2]] as [number,number]}))},
   // A plan click means «take me there»: close enough to read the racks, at the current viewing angle.
   {zone:(z,v)=>{setPlan(false);const o=tw.offsetOf(v),w=z.max[0]-z.min[0],d=z.max[1]-z.min[1];fly([(z.min[0]+z.max[0])/2,0,(z.min[1]+z.max[1])/2+o[2]],Math.min(64,Math.max(26,Math.max(w,d)*1.05+6)));},
    point:(p,v)=>{setPlan(false);const o=tw.offsetOf(v);fly([p[0],0,p[2]+o[2]],30);},
    hover:(z,v)=>{if(z)tw.highlightZone(z,v);else restoreHl();}});
  zoneRects=new Map((data.layout.data.zones as Z[]).map(z=>[z.zone_id,z.floor_bounds_xz_m]));
  setPhase('ready','');
  setMode(mode,false);setSplit(split);renderMoves();tw.setReady();applyEffects();seek(t);sc.setView('overview' as WarehouseView);{const o=overview();sc.frameAt(o.target,o.span,HOME_DIR);}readViewUrl(sc);
  if(isDualRun){layoutEnabled=false;inventoryMode='source530';}
  else await setLayoutMode(new URL(location.href).searchParams.get('layout')==='cargo'?'cargo':'sections');
  if(token!==serial||twin!==tw||scene!==sc||phase!=='ready')return;
   refreshInventory();rebuildSearchIndex();
   if(!world)throw Error('Comparison scene was not created');
   const policy=await validateRoutePolicy(await readLocal('/data/v3/route-policy-v3.json',owned.signal),data);
   const motion=createTwinShiftScene(world,data,policy,layoutEnabled?layoutCandidate:null,layoutEnabled?layoutAccess:null,{runMode:isDualRun});
   if(token!==serial||twin!==tw||scene!==sc){motion.dispose();return;}
   tw.setMotion(motion);tw.onRobotsReady(()=>{shiftUiSecond=-1;renderShift();controlTower?.refresh(true);});syncAutomation();seek(t);
   if(filmBoot.active&&runId){
    await loadRun(tw,data);
    if(token!==serial||twin!==tw||scene!==sc)return;
   }else{
    void loadRun(tw,data);
   }
  if(filmBoot.active){
   const filmRunActive=isDualRun||(runState==='ready');
   if(filmRunActive&&!isDualRun)for(const el of $$('.tw-copyseg,#tw-ct-btn,.tw-motion-nav,[data-open="ask"]'))el.hidden=true;
   const convNodes=(data.layout.data.conveyor as {nodes:{world_pos:XYZ}[]}).nodes;
   const conveyorCenter:XYZ=convNodes.length
    ?[convNodes.reduce((s,n)=>s+n.world_pos[0],0)/convNodes.length,0,convNodes.reduce((s,n)=>s+n.world_pos[2],0)/convNodes.length]
    :[92,0,4.2];
   film=createFilmController({
    app,host,scene:sc,twin:tw,controlTower:filmRunActive?undefined:controlTower,
    isRunMode:()=>isDualRun||runState==='ready',
    isDualRun,
    runIds:{A:runId,B:runBId},
    getRunCompare:()=>runCompare,
    getRunSummary:(v='A')=>tw.runSummary(v),
    getShiftSummary:(v='A')=>tw.shiftSummary(v),
    getModules:()=>data.layout.modules,
    getConveyorCenter:()=>conveyorCenter,
    setSheet,setPop,setSearch,setPlan,select,endPresent,seek,setSpeed,setPlaying,isPlaying:()=>playing,fly,
    stopCamera:()=>{nav?.stop();cancelAnimationFrame(flyRaf);flyRaf=0;captureFly=null;flyTarget=null;},
    overview,layoutPanels,isReducedMotion:()=>reduced.matches,isReady:()=>phase==='ready'&&motionReady,
    getTime:()=>t,
    setCaptureClockMs:(nowMs:number)=>{captureNowMs=nowMs;},
    advanceFly:advanceCaptureFly,
   },filmBoot);
  }else{
   // Start page link «Режим защиты» opens straight into the walk-through.
   if(new URL(location.href).searchParams.get('present')==='1')goStep(0);
   // Start page links open a scenario card straight away.
   {const id=new URL(location.href).searchParams.get('scenario');if(SCENARIOS.some(c=>c.id===id)){setSheet('source');openScenario(id);}}
   // Other pages link here with ?select=<worker or cargo ID> (and copy=B): open with it selected and framed.
   {const q=new URL(location.href).searchParams,id=q.get('select'),kind=!id?null:data.registry.workers.some(w=>w.actor_id===id)?'actor':data.fixture.inputs.initial_stock.some(h=>h.handling_unit_id===id)?'HU':null;if(id&&kind)select(id,kind,q.get('copy')==='B'?'B':'A');}
  }
  motionReady=true;controlTower?.refresh(true);setPlaying(playing);
  updateLayoutControls();
 }catch(error){
  if(token!==serial)return;const aborted=owned.signal.aborted;owned.abort();disposeAll();
  // Engine messages are English and technical: keep them in the console, show people a sentence they can act on.
  const msg=error instanceof Error?error.message:'';if(msg&&!/[а-яё]/i.test(msg))console.error(error);
  if(/webgl/i.test(msg)){showNoGl();return;}
  setPhase('error',aborted&&!(error instanceof WarehouseAdapterError)?'Загрузка заняла слишком много времени. Попробуйте ещё раз.':/[а-яё]/i.test(msg)?msg:'Не удалось открыть склад. Попробуйте ещё раз.');
 }finally{clearTimeout(timeout);}
}
retry.addEventListener('click',()=>void load());
host.addEventListener('webglcontextlost',e=>{e.preventDefault();if(phase!=='ready')return;disposeAll();setPhase('error','Графика браузера перезапустилась. Откройте склад заново.');},true);
function finishCameraMotion(){nav?.finish();cancelAnimationFrame(flyRaf);flyRaf=0;captureFly=null;if(flyTarget&&scene)scene.frameAt(flyTarget.target,flyTarget.span,flyTarget.dir);flyTarget=null;}
/** Rendering can observe the new matches value before its change event is delivered.
 * Reconcile at motion boundaries too; an explicit play under an unchanged preference stays explicit. */
function reconcileReducedMotion(){
 const next=reduced.matches;if(next===observedReduced)return false;observedReduced=next;if(!next)return false;
 setPlaying(false);finishCameraMotion();clearTimeout(switchTimer);switchTimer=0;host.classList.remove('is-switching');
 for(const animation of layer.getAnimations({subtree:true}))animation.cancel();
 twin?.setMode(mode);twin?.setTime(t);scene?.requestRender();return true;
}
reduced.addEventListener('change',reconcileReducedMotion);
document.addEventListener('visibilitychange',()=>{if(document.hidden){silenceAudio();setPlaying(false);finishCameraMotion();}else syncSound();});
window.addEventListener('pagehide',()=>{serial++;controller?.abort();silenceAudio(true);setPlaying(false);disposeAll();setPhase('disposed','Просмотр остановлен.');});
window.addEventListener('pageshow',e=>{if(e.persisted)void load();});
Object.assign(window,{__QOIMA_TWIN_V3__:{ask:(q:string)=>{setSheet('ask');return assistant?.ask(q);},stop:()=>({stopped,level:stopLevel}),robotMoments:async()=>twin?.robotMoments()??null,snapshot:()=>({phase:phase==='ready'&&!motionReady?'loading':phase,mode,t,split,playing,sheet,selected:selectedId,film:film?.snapshot()??null,motion:{reduced:reduced.matches,clock_frame:raf!==0,camera_frame:flyRaf!==0||captureFly!==null,pending_mode_change:switchTimer!==0,camera:scene?.frameState()??null},moves:moves.map(m=>({id:m.id,from:m.from_slot,to:m.to_slot,before_m:m.before_m,after_m:m.after_m,move_m:m.move_m})),atmosphere:{A:sampleAtmosphere('A',t),B:sampleAtmosphere('B',t)},effects,inventory:currentInventory?{mode:currentInventory.mode,comparison_scope:currentInventory.comparison_scope,A:currentInventory.variants.A.counts,B:currentInventory.variants.B.counts,reserved_empty_slots:currentInventory.reserved_empty_slots,render:twin?.inventorySnapshot()??null}:null,warehouse_motion:twin?.motionSnapshot()??null,robots:twin?.robotSnapshot()??null,dispatcher:twin?.dispatcherSnapshot()??null,layout:{mode:layoutEnabled?'sections':'cargo',busy:layoutBusy,candidate_id:layoutCandidate?.candidate_id??null,counts:layoutMetrics(),access:layoutEnabled&&layoutAccess?{ok:layoutAccess.ok,plan_sha256:layoutAccess.plan_sha256,pedestrian:layoutAccess.manual.pedestrian.ok,manual_cart:layoutAccess.manual.manual_cart.ok,vehicle:layoutAccess.vehicle.ok,required_heavy_HUs:layoutAccess.vehicle.required_service_access.length}:null,render:twin?.layoutSnapshot()??null},sound:soundOn,audio:{active_voices:voices.size,state:audio?.state??null},reactions:twin?{A:reactionsAt('A',t,twin.workers()),B:reactionsAt('B',t,twin.workers('B'))}:null,workers:twin?.workers()??[],perf:twin?.stats()??null,run:runId?{id:runId,state:runState,error:runError||null,summary:twin?.runSummary('A')??null}:null,runB:isDualRun?{id:runBId!,state:runBState,error:runBError||null,summary:twin?.runSummary('B')??null}:null,run_compare:isDualRun?{comparable:runCompare?.comparability.comparable??null,comparability_summary:runCompare?.comparability.shortSummary??null,issues:runCompare?.comparability.issues.map(i=>({kind:i.kind,shortReason:i.shortReason,message:i.message}))??[],cycle_mean:runCompare?(()=>{const r=runCompare.rows.find(x=>x.key==='cycle_mean');return r?{A:r.valueA,B:r.valueB,delta:r.delta,delta_pct:r.deltaPct}:null;})():null,cycle_p95:runCompare?(()=>{const r=runCompare.rows.find(x=>x.key==='cycle_p95');return r?{A:r.valueA,B:r.valueB,delta:r.delta,delta_pct:r.deltaPct}:null;})():null,variant_differences:runCompare?.variantDifferences??[],actors:{A:(twin?.runFrame('A')?.workers??[]).map(w=>({id:w.id,x:w.x,z:w.z,moving:w.moving,phase:w.phase})),B:(twin?.runFrame('B')?.workers??[]).map(w=>({id:w.id,x:w.x,z:w.z,moving:w.moving,phase:w.phase}))}}:null,source_kind:runState==='ready'||runBState==='ready'?'coordinator_run':'visual_fixture',engine_operation:runState==='ready'||runBState==='ready',scene:scene?.snapshot()??null}),region:()=>twin?.region()??null,layoutBounds:(kind:'HU'|'module'|'actor',id:string,v:Variant='B')=>twin?.layoutBounds(kind,id,v)??null,seek,setSpeed,setMode,setLayoutMode,setInventoryMode,setPlaying,setSheet,select,present:goStep,endPresent,fly}});
function focusControlZone(zoneId:string,v:Variant){
 if(!twin||phase!=='ready')return;
 const f=twin.zoneFocus(zoneId,v);if(f){fly(f.target,f.span);return;}
 const rect=(layoutEnabled&&v==='B'?layoutCandidate?.zones.find(z=>z.zone_id===zoneId)?.floor_bounds_xz_m:undefined)??zoneRects.get(zoneId);
 if(!rect)return;
 const o=twin.offsetOf(v),w=rect.max[0]-rect.min[0],d=rect.max[1]-rect.min[1];
 fly([(rect.min[0]+rect.max[0])/2+o[0],0,(rect.min[1]+rect.max[1])/2+o[2]],Math.min(184,Math.max(24,Math.max(w,d)*1.2+8)));
}
if(!isDualRun)assistant=createAssistant({
 root:$('#tw-ask'),
 get ports(){return (bundle?.layout.data.ports??[]) as {port_id:string;direction:string}[];},
 context(){const s=twin?.dispatcherSnapshot(),a=twin?.shiftSummary('A'),b=twin?.shiftSummary('B');
  return {t,alerts:s?.A?.alerts??[],recommendations:s?.A?.recommendations??[],late:a&&b?{A:a.late_orders,B:b.late_orders}:null,problems:SHIFT_PROBLEMS.filter(p=>shiftProblemActive(p.kind,'A',t))};},
 showZone:zone=>focusControlZone(zone,'A'),
 showGate(port){const p=(bundle!.layout.data.ports as {world_pos:XYZ;outward_normal:XYZ}[])[port],o=twin!.offsetOf('B');fly([p.world_pos[0]+o[0]+p.outward_normal[0]*8,0,p.world_pos[2]+o[2]+p.outward_normal[2]*8],64,[.3,.75,.8]);},
 async showRobots(){
  if(!automation)document.querySelector<HTMLButtonElement>('button[data-copy="C"]')?.click();
  for(let i=0;i<40&&!twin?.robotSnapshot();i++)await new Promise(r=>setTimeout(r,250));
  const s=twin?.robotSnapshot();if(!s)return null;const o=twin!.offsetOf('B'),r=s.robots.find(r=>r.kind==='amr'&&r.phase==='working')??s.robots[0];
  if(r)fly([r.position[0]+o[0],0,r.position[2]+o[2]],34,[.45,.75,.8]);
  return {total:s.robots.length,working:s.summary.working,charging:s.summary.charging,yielding:s.summary.yielding,waiting:s.summary.waiting};
 },
 select(id){const actor=twin?.fleet('A').find(f=>f.id===id)?.driver??id,p=twin?.actorPosition(actor);if(!p)return false;select(actor,'actor','A');fly([p[0],0,p[2]],22);return true;},
 robotMoments:async()=>twin?.robotMoments()??null,
 showMoment(m:RobotMoment){
  releaseStop(false);setSpeed(1);seek(m.from_s);select(m.robot_id,'robot','B');
  const p=twin?.robot(m.robot_id)?.position,o=twin?.offsetOf('B')??[0,0,0];if(p)fly([p[0]+o[0],0,p[2]+o[2]],m.kind==='share'?26:17,[.55,.62,.75]);
  const button=document.querySelector<HTMLButtonElement>('#tw-selection .tw-veh-follow');if(button&&!follow)button.click();setPlaying(true);
  // The card explains the choice of a robot; elsewhere the label in the scene says enough and the view stays wide.
  if(m.kind!=='share'){show(sheets.find(s=>s.dataset.sheet==='sel')!,false);layoutPanels();}
 },
 stopAll(on){
  if(on){if(stopped)return 'Техника уже стоит. Напишите «продолжай», когда можно ехать.';engageStop();return stopped?`Остановил всю технику: ${stopSummary()} и конвейеры. Продолжим только по вашей команде.`:'Сцена ещё загружается, остановка пока недоступна.';}
  if(!stopped)return 'Остановки сейчас нет, техника работает.';releaseStop();return 'Остановка снята, техника плавно разгоняется.';
 },
 setClosure(next){if(next&&automation)document.querySelector<HTMLButtonElement>('button[data-copy="B"]')?.click();twin?.setClosure(next);},
 reduced:()=>reduced.matches,
});
if(!isDualRun)controlTower=createControlTower({
 host:app,
 button:$<HTMLButtonElement>('#tw-ct-btn'),
 getSnapshot:()=>({phase:phase==='ready'&&!motionReady?'loading':phase,mode,t,playing,atmosphere:{A:sampleAtmosphere('A',t),B:sampleAtmosphere('B',t)},warehouse_motion:twin?.motionSnapshot()??null,robots:twin?.robotSnapshot()??null,dispatcher:twin?.dispatcherSnapshot()??null,source_kind:'visual_fixture',engine_operation:false}),
 onToggle(open){app.dataset.controlTower=open?'open':'';layoutPanels();homeShown();},
 onFocusZone:focusControlZone,
 onHoverZone(zoneId,v){if(!zoneId){restoreHl();return;}const r=(layoutEnabled&&v==='B'?layoutCandidate?.zones.find(z=>z.zone_id===zoneId)?.floor_bounds_xz_m:undefined)??zoneRects.get(zoneId);if(r)twin?.highlightZone(r,v);else restoreHl();},
 onFocusPoint(pos,v){if(!twin||phase!=='ready')return;const o=twin.offsetOf(v);fly([pos[0]+o[0],pos[1],pos[2]+o[2]],24);},
});
// Mounted into the panel's single scrolling body, after the moves list.
const disposePlacementComparison=mountPlacementComparison($('[data-sheet="diff"] .tw-sheet-body'));
const layoutControls=createLayoutControls($('[data-sheet="diff"]'),setLayoutMode);
updateLayoutControls();
window.addEventListener('pagehide',e=>{if(!e.persisted){disposePlacementComparison();controlTower?.dispose();}});
syncPlay();setMode(mode,false);void load();
