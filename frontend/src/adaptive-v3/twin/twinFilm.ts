/**
 * Filming mode ('режим съёмки') for QoimaTwin V3 (?film=1).
 *
 * Deterministic 7-beat sequence for screen-recording a contest video:
 *  - Beat 0 (HERO, ~5 s): UI hidden, low 3/4 PerspectiveCamera (fov 35 deg) aimed into
 *    the warehouse interior (stocked racks, workers, conveyor; zero rack clipping or bare
 *    outer wall). Minimal title overlay («QoimaTwin» / «Цифровой двойник склада») shows
 *    for the first 2 s and fades out.
 *    * Demo mode (?film=1): tracks native forklift rig DEMO-FL3 driving north up
 *      CLEAR_CENTRAL_SPINE (t = 29.0 s -> 34.0 s, yaw = 0, facing +Z), so the low 3/4
 *      front camera looks south straight down the central spine past stocked LONG/STANDARD
 *      racks and moving workers directly toward the PACKING_LIGHT_LINE conveyor (z = 3..5.3).
 *    * Run mode (?film=1&run=<A>[&runB=<B>]): tracks a REAL moving actor from run A (never
 *      demo forklifts!), preferring a picker/packer pushing a cart with the longest
 *      continuous movement after a start time derived deterministically from the run data.
 *  - Beat 1 (CRANE, 4 s, smootherstep): rises above racks, swings to top-down
 *    overview of Warehouse A while blending PerspectiveCamera (fov 35 -> 2 deg)
 *    seamlessly into OrthographicCamera; fades in a subtle highlight ring on the hero.
 *  - Beat 2 (UI REVEAL, ~1.2 s): reveals real twin UI (top nav, panels, dock, in-scene
 *    layer) with both stacked warehouses (A + B) framed cleanly inside the free area.
 *    In run mode shows real run panels («Расчёт» badge, KPIs from the run). Autoplay stops.
 *  - Beat 3: KPI panel emphasised alongside both stacked warehouses (Control Tower in demo
 *    mode; #tw-shift run KPI card in run mode).
 *  - Beat 4: Close-up on busy zone / hero actor with surrounding activity.
 *  - Beat 5: Full A/B comparison overview framed completely inside the free viewport area.
 *  - Beat 6 («Итог»): calm centred summary card over the dimmed overview.
 *    * Dual-run mode: real runCompare cycle_mean / cycle_p95 (A, B, delta, delta %,
 *      comparability summary).
 *    * Single-run mode: real runSummary('A') counters.
 *    * Demo mode: existing shiftScene summaries labelled «демонстрация».
 *    Unavailable values always render as «—».
 */
import './twinFilm.css';
import * as THREE from 'three';
import type {XYZ} from '../warehouseTypes';
import type {ControlTowerHandle} from './twinControlTower';
import type {CoordinatorTimeline} from './coordinatorRun';
import {formatCompareDelta,formatCompareDeltaPct,formatCompareValue,type CompareKpiRow,type CompareRunsReport} from '../kpi/compareKpis';
import {SIDE_SHIFT} from './twinRender';
import type {FilmLookEffectsState} from './twinFilmLook';
import type {Variant} from './twinScenario';

/**
 * Chosen demo hero forklift and start time (verified from twinShift.ts seed 0x514f494d):
 * - DEMO-FL3 drives straight NORTH along the 8.0 m wide CLEAR_CENTRAL_SPINE aisle
 *   (x = 73.7, z = 21.1 -> 54.7, yaw = 0 rad, phase = 'to-handoff') between t = 24..40 s.
 * - Starting at t = 29.0 s places DEMO-FL3 at (73.7, 0, 31.6), advancing to (73.7, 0, 42.1)
 *   during the 5 s Beat 0 hero shot.
 * - A low 3/4 front-west camera inside the open spine (x ≈ 71.0, z = p.z + 6.75, y ≈ 1.44)
 *   looks SOUTH-EAST directly past DEMO-FL3 down the central spine into the warehouse
 *   interior: stocked LONG_W/LONG_E and STANDARD_W/STANDARD_E racks flank the frame, other
 *   workers move across the aisles, and the ray lands dead-centre on PACKING_LIGHT_LINE
 *   (the conveyor at x = 55.8..129.8, z = 3.0..5.3) — zero bare outer wall behind it.
 * - Explicit jumps to Beat 1–5 keep the showcase window (t = 85.5 / 88 / 96.5 s).
 */
export const FILM_HERO_VEHICLE_ID='DEMO-FL3';
export const FILM_START_TIME_S=25;
export const FILM_BEAT_COUNT=7;

const BEAT0_RUN_MS=5000,BEAT0_DEMO_MS=10000;
/** The late truck of gate 2 finally arrives: where it is in its yard cycle when the film starts. */
const FILM_TRUCK_CYCLE_S=17.5;
/** One take: ahead of the truck, through the open gate, down the spine to meet the forklift. [s, x, y, z] */
const OPENING_PATH:readonly (readonly [number,number,number,number])[]=[[0,87,1.35,75.6],[2,78.4,1.5,75.7],[3.3,73.6,1.75,75],[4.4,72.1,2.1,71.6],[6,74.3,2.5,64.5],[8,75.3,1.9,56],[10,75.2,1.5,50.5]];
/** Cubic Hermite through the timed points; it starts in motion and comes to rest at the end. */
function openingPosition(s:number):XYZ{
 const k=OPENING_PATH,t=Math.max(0,Math.min(k[k.length-1][0],s));let i=0;while(i<k.length-2&&t>k[i+1][0])i++;
 const a=k[i],b=k[i+1],h=b[0]-a[0],u=(t-a[0])/h;
 const slope=(j:number,c:number)=>j===k.length-1?0:j===0?(k[1][c]-k[0][c])/(k[1][0]-k[0][0]):(k[j+1][c]-k[j-1][c])/(k[j+1][0]-k[j-1][0]);
 return [1,2,3].map(c=>(2*u**3-3*u*u+1)*a[c]+(u**3-2*u*u+u)*h*slope(i,c)+(3*u*u-2*u**3)*b[c]+(u**3-u*u)*h*slope(i+1,c)) as XYZ;
}
const TITLE_DURATION_MS=2000;
const BEAT1_DURATION_MS=4000;
const BEAT2_REVEAL_MS=1200;
const BEAT2_CAPTURE_MS=2000;

const HERO_FOV_DEG=35;
const BLEND_END_FOV_DEG=0.35;
const CRANE_DIR:XYZ=[0,2.8,1];
const CONTROL_TOWER_DIR:XYZ=[0,1.45,1];
const BUSY_ZONE_DIR:XYZ=[0.55,0.95,1];
const HOME_DIR:XYZ=[0,1.15,1];
const OUTRO_BEAT=6;

const FLOOR_MIN_X=1.4,FLOOR_MAX_X=142.6,FLOOR_MIN_Z=1.4,FLOOR_MAX_Z=70.6;
const RACK_PAD_M=0.85;
const WALL_CLEAR_MARGIN_M=8;

export type FilmVehiclePose={
 x:number;y:number;z:number;yaw:number;
 moving:boolean;loaded:boolean;waiting:boolean;phase:string;
};

export type FilmActorPose=FilmVehiclePose&{cart:boolean};

export type FilmShiftSummary={
 people:number;registered:number;extra_crew:number;vehicles:number;
 movements_done:number;tasks_waiting:number;workers_waiting:number;late_orders:number;
};

export type FilmRunSummary={
 run_id:string;horizon_s:number;beyond_horizon:boolean;
 orders_arrived:number;picked:number;packed:number;on_belt:number;shipped:number;
 workers_busy:number;workers_shown:number;workers_not_used:number;
};

export type FilmModuleBox={
 outer_bounds_world:{min:XYZ;max:XYZ};
};

export type FilmContext={
 app:HTMLElement;
 host:HTMLElement;
 scene:{
  frameAt(target:XYZ,span:number,dir?:XYZ):void;
  frameState():{target:XYZ;span:number;dir:XYZ};
 };
 twin:{
  setFilmMode(on:boolean):void;
  setFilmCamera(cam:THREE.PerspectiveCamera|null,target?:XYZ,shadowSpan?:number,effectWeight?:number):void;
  setFilmFullBleed(on:boolean):void;
  setFilmRing(pos:XYZ|null,alpha?:number):void;
  setFilmCaptureMode?(on:boolean):void;
  renderCaptureFrame?(virtualNowMs:number):void;
  projectPoints?(points:XYZ[]):{x:number;y:number;visible:boolean}[];
  filmEffectsState():FilmLookEffectsState|null;
  filmFrameStats():{count:number;avg:number;p95:number}|null;
  vehiclePose(id:string,v?:Variant):FilmVehiclePose|null;
  /** Puts the truck of a gate at a moment of its yard cycle, tied to the shift clock. */
  setFilmTruck?(portId:string|null,cycleAtZero?:number):void;
  truckPose?(portId:string):{x:number;z:number;yaw:number}|null;
  actorPose(id:string,v?:Variant):FilmActorPose|null;
  runTimeline(v?:Variant):CoordinatorTimeline|null;
  region():{x:number;y:number;w:number;h:number}|null;
  draw():void;
 };
 controlTower?:ControlTowerHandle;
 isRunMode():boolean;
 isDualRun:boolean;
 runIds:{A:string|null;B:string|null};
 getRunCompare():CompareRunsReport|null;
 getRunSummary(v?:Variant):FilmRunSummary|null;
 getShiftSummary(v?:Variant):FilmShiftSummary|null;
 getModules():readonly FilmModuleBox[];
 getConveyorCenter():XYZ;
 setSheet(name:string|null):void;
 setPop(which:'menu'|null):void;
 setSearch(open:boolean):void;
 setPlan(open:boolean):void;
 select(id:string|null):void;
 endPresent():void;
 seek(next:number,clockAdvance?:boolean):void;
 setSpeed(next:number):void;
 setPlaying(next:boolean):void;
 isPlaying():boolean;
 fly(target:XYZ,span:number,dir?:XYZ,durationMs?:number):void;
 stopCamera():void;
 overview():{target:XYZ;span:number};
 layoutPanels():void;
 isReducedMotion():boolean;
 isReady():boolean;
 getTime?():number;
 setCaptureClockMs?(nowMs:number):void;
 advanceFly?(nowMs:number):void;
};

export type FilmBoot={
 readonly active:boolean;
 readonly initialBeat:number;
 readonly hasExplicitBeat:boolean;
 readonly startTime_s:number;
 readonly capture:boolean;
 readonly captureFps:number;
 readonly captureFrom:number;
 readonly captureTo:number;
 readonly captureHoldS:number;
};

export type CaptureStepResult={
 done:boolean;
 frame:number;
 totalFrames:number;
 beat:number;
 t:number;
 virtualTimeMs:number;
};

export type FilmCaptureApi={
 step():Promise<CaptureStepResult>;
 done():boolean;
 project(points:XYZ[]):{x:number;y:number;visible:boolean}[];
 readonly totalFrames:number;
 readonly fps:number;
 readonly from:number;
 readonly to:number;
 readonly hold:number;
 frame():number;
};

export type FilmHandle={
 readonly beat:number;
 readonly uiVisible:boolean;
 goBeat(next:number,options?:{instant?:boolean;fromAutoplay?:boolean}):void;
 toggleUi():void;
 restart():void;
 snapshot():{
  active:true;
  beat:number;
  uiVisible:boolean;
  titleVisible:boolean;
  outroVisible:boolean;
  runMode:boolean;
  dualRun:boolean;
  heroVehicle:string|null;
  heroActor:string|null;
  startTime_s:number;
  usingPerspective:boolean;
  autoplay:boolean;
  effects:FilmLookEffectsState|null;
  frameMs:{count:number;avg:number;p95:number}|null;
 };
 dispose():void;
};

type RunHeroChoice={
 actorId:string;
 startTime_s:number;
 continuousDuration_s:number;
 role:string;
 hasCart:boolean;
 loaded:boolean;
};

const clampBeat=(n:number)=>Math.max(0,Math.min(FILM_BEAT_COUNT-1,Math.trunc(n)));
const clamp01=(x:number)=>x<0?0:x>1?1:x;
const smoothstep=(a:number,b:number,x:number)=>{const t=clamp01((x-a)/(b-a));return t*t*(3-2*t);};
const easeInOutSine=(x:number)=>0.5-0.5*Math.cos(Math.PI*clamp01(x));
function cubicBezier(x1:number,y1:number,x2:number,y2:number):(x:number)=>number{
 const cx=3*x1,bx=3*(x2-x1)-cx,ax=1-cx-bx;
 const cy=3*y1,by=3*(y2-y1)-cy,ay=1-cy-by;
 const sampleX=(t:number)=>((ax*t+bx)*t+cx)*t;
 const sampleY=(t:number)=>((ay*t+by)*t+cy)*t;
 const slopeX=(t:number)=>(3*ax*t+2*bx)*t+cx;
 return (x:number)=>{
  if(x<=0)return 0;
  if(x>=1)return 1;
  let t=x;
  for(let i=0;i<6;i++){
   const err=sampleX(t)-x,d=slopeX(t);
   if(Math.abs(err)<1e-6||Math.abs(d)<1e-6)break;
   t-=err/d;
  }
  if(t<0||t>1||Math.abs(sampleX(t)-x)>1e-4){
   let lo=0,hi=1;t=x;
   for(let i=0;i<12;i++){
    if(sampleX(t)<x)lo=t;else hi=t;
    t=(lo+hi)/2;
   }
  }
  return Math.max(0,Math.min(1,sampleY(t)));
 };
}
const easeOutCss=cubicBezier(0.4,0,0.6,1);
const easeSpringCss=cubicBezier(0.16,1,0.3,1);
const yawElev=(d:XYZ)=>{
 const len=Math.hypot(d[0],d[1],d[2])||1;
 return [Math.atan2(d[0],d[2]),Math.asin(Math.max(-1,Math.min(1,d[1]/len)))] as const;
};
const dirFromYawElev=(yaw:number,elev:number):XYZ=>[
 Math.cos(elev)*Math.sin(yaw),
 Math.sin(elev),
 Math.cos(elev)*Math.cos(yaw),
];
const fmtInt=(n:number|null|undefined)=>typeof n==='number'&&Number.isFinite(n)?n.toLocaleString('ru-RU',{maximumFractionDigits:0}):'—';
const mmss=(s:number)=>`${String(Math.floor(s/60)).padStart(2,'0')}:${String(Math.floor(s%60)).padStart(2,'0')}`;

function startTimeForBeat(beat:number,explicit:boolean):number{
 if(!explicit||beat===0)return FILM_START_TIME_S;
 if(beat===1||beat===2)return 85.5;
 if(beat===3)return 88;
 return 96.5;
}

/**
 * Deterministic hero actor & start time selector for a real coordinator run.
 * Prefers a picker/packer pushing a cart (loaded first, then any cart), then any cart
 * mover, then any moving picker/packer, then any moving actor.
 *
 * On fixture A (coordinator-run), this selects:
 *  - P01 on loaded travel_cart (CART01 carrying C1), 81.00 -> 141.17 s (60.17 s route
 *    north up x = 138 past HEAVY_E/SMALL_E racks).
 *  - startTime_s = 99.0 s (+18 s into the trip so P01 is well inside the straight
 *    perimeter aisle alongside stocked racks with 42.17 s of continuous movement left,
 *    while P02 also starts moving along z = 10).
 */
export function pickRunHeroActor(tl:CoordinatorTimeline|null):RunHeroChoice|null{
 if(!tl||!tl.moving_segments.length)return null;
 const segs=tl.moving_segments;
 const isPickPack=(role:string)=>role==='picker'||role==='packer';

 const chooseAnchor=(list:typeof segs)=>{
  if(!list.length)return null;
  return [...list].sort((a,b)=>a.start_s-b.start_s||a.actor_id.localeCompare(b.actor_id))[0];
 };

 const longSegs=segs.filter(s=>s.end_s-s.start_s>=10);
 const anchor=
  chooseAnchor(longSegs.filter(s=>isPickPack(s.role)&&s.hasCart&&s.loaded))??
  chooseAnchor(longSegs.filter(s=>isPickPack(s.role)&&s.hasCart))??
  chooseAnchor(longSegs.filter(s=>s.hasCart))??
  chooseAnchor(longSegs.filter(s=>isPickPack(s.role)))??
  chooseAnchor(longSegs)??
  chooseAnchor(segs);

 if(!anchor)return null;
 const rawDur=anchor.end_s-anchor.start_s;
 const offset=Math.min(18,Math.max(0,rawDur*0.3));
 const maxStart=Math.max(0,tl.horizon_s-6);
 const startTime_s=Math.round(Math.max(0,Math.min(maxStart,anchor.start_s+offset))*100)/100;

 // Compute continuous movement duration starting at startTime_s for each actor.
 const byActor=new Map<string,typeof segs>();
 for(const s of segs){
  const list=byActor.get(s.actor_id)??[];
  list.push(s);
  byActor.set(s.actor_id,list);
 }

 const continuousAfter=(actorId:string,from:number)=>{
  const list=(byActor.get(actorId)??[]).slice().sort((a,b)=>a.start_s-b.start_s);
  const active=list.find(s=>s.start_s<=from&&s.end_s>from);
  if(!active)return null;
  let end=active.end_s;
  for(const next of list){
   if(next.start_s<=end+0.05&&next.end_s>end)end=next.end_s;
  }
  return {seg:active,dur:end-from};
 };

 const candidates:RunHeroChoice[]=[];
 for(const actorId of byActor.keys()){
  const res=continuousAfter(actorId,startTime_s);
  if(!res)continue;
  candidates.push({
   actorId,
   startTime_s,
   continuousDuration_s:res.dur,
   role:res.seg.role,
   hasCart:res.seg.hasCart,
   loaded:res.seg.loaded,
  });
 }

 const pool=candidates.length?candidates:[{
  actorId:anchor.actor_id,
  startTime_s,
  continuousDuration_s:Math.max(0,anchor.end_s-startTime_s),
  role:anchor.role,
  hasCart:anchor.hasCart,
  loaded:anchor.loaded,
 }];

 const rank=(c:RunHeroChoice)=>
  isPickPack(c.role)&&c.hasCart?0:
  c.hasCart?1:
  isPickPack(c.role)?2:3;

 pool.sort((a,b)=>
  rank(a)-rank(b)||
  b.continuousDuration_s-a.continuousDuration_s||
  a.actorId.localeCompare(b.actorId),
 );
 return pool[0];
}

/** Called synchronously before 3D load so ?film=1&beat=0 never flashes UI on first paint. */
export function readFilmBoot(app:HTMLElement):FilmBoot{
 const q=new URL(location.href).searchParams;
 if(q.get('film')!=='1')return {active:false,initialBeat:0,hasExplicitBeat:false,startTime_s:FILM_START_TIME_S,capture:false,captureFps:60,captureFrom:0,captureTo:FILM_BEAT_COUNT-1,captureHoldS:4};
 const capture=q.get('capture')==='1';
 const rawFps=Number(q.get('fps'));
 const captureFps=Number.isFinite(rawFps)&&rawFps>0?Math.max(1,Math.min(240,rawFps)):60;
 const rawHold=Number(q.get('hold'));
 const captureHoldS=q.get('hold')!==null&&q.get('hold')!.trim()!==''&&Number.isFinite(rawHold)&&rawHold>=0?rawHold:4;
 const raw=q.get('beat');
 const hasExplicitBeat=raw!==null&&raw.trim()!==''&&Number.isFinite(Number(raw));
 const rawFrom=q.get('from');
 const hasFrom=capture&&rawFrom!==null&&rawFrom.trim()!==''&&Number.isFinite(Number(rawFrom));
 const captureFrom=hasFrom?clampBeat(Number(rawFrom)):(hasExplicitBeat?clampBeat(Number(raw)):0);
 const rawTo=q.get('to');
 const hasTo=capture&&rawTo!==null&&rawTo.trim()!==''&&Number.isFinite(Number(rawTo));
 const captureTo=hasTo?Math.max(captureFrom,clampBeat(Number(rawTo))):FILM_BEAT_COUNT-1;
 const initialBeat=capture?captureFrom:(hasExplicitBeat?clampBeat(Number(raw)):0);
 const ui=initialBeat<2||initialBeat===OUTRO_BEAT?'hidden':'visible';
 app.dataset.film='1';
 document.body.dataset.film='1';
 if(capture){
  app.dataset.filmCapture='1';
  document.body.dataset.filmCapture='1';
 }
 app.dataset.filmBeat=String(initialBeat);
 app.dataset.filmUi=ui;
 document.body.dataset.filmUi=ui;
 app.dataset.filmInstant='true';
 document.body.dataset.filmInstant='true';
 return {active:true,initialBeat,hasExplicitBeat:hasExplicitBeat||hasFrom,startTime_s:startTimeForBeat(initialBeat,hasExplicitBeat||hasFrom),capture,captureFps,captureFrom,captureTo,captureHoldS};
}

function el<K extends keyof HTMLElementTagNameMap>(tag:K,cls?:string,text?:string):HTMLElementTagNameMap[K]{
 const node=document.createElement(tag);
 if(cls)node.className=cls;
 if(text!==undefined)node.textContent=text;
 return node;
}

export function createFilmController(ctx:FilmContext,boot:FilmBoot):FilmHandle{
 const perspCam=new THREE.PerspectiveCamera(HERO_FOV_DEG,16/9,0.2,600);
 const runMode=ctx.isRunMode();
 const beat0Ms=runMode?BEAT0_RUN_MS:BEAT0_DEMO_MS;
 const runTl=runMode?ctx.twin.runTimeline('A'):null;
 const runHero=runMode?pickRunHeroActor(runTl):null;
 const heroActorId=runMode?(runHero?.actorId??null):null;
 const heroVehicleId=runMode?null:FILM_HERO_VEHICLE_ID;

 // In run mode, pick the start time deterministically from the real run data.
 const effectiveStartTime_s=runMode
  ?(runHero?runHero.startTime_s:0)
  :boot.startTime_s;

 let beat=boot.initialBeat;
 const captureMode=boot.capture;
 const captureFps=boot.captureFps;
 const captureFrameDtMs=1000/captureFps;
 const captureFrameDtS=1/captureFps;
 const captureFrom=boot.captureFrom;
 const captureTo=boot.captureTo;
 const captureHoldS=boot.captureHoldS;
 const captureBeatDurationMs=(b:number)=>b===0?beat0Ms:b===1?BEAT1_DURATION_MS:b===2?BEAT2_CAPTURE_MS:Math.round(captureHoldS*1000);
 const captureBeatFrames=(b:number)=>Math.max(1,Math.round(captureBeatDurationMs(b)/captureFrameDtMs));
 let totalFrames=0;
 if(captureMode){for(let b=captureFrom;b<=captureTo;b++)totalFrames+=captureBeatFrames(b);}
 let virtualNowMs=0;
 let captureFrameIdx=0;
 let captureBeatFrame=0;
 let captureSimFrame=0;
 let uiTrans:{to:boolean;startMs:number}|null=null;
 let titleTrans:{to:boolean;startMs:number}|null=null;
 let outroTrans:{startMs:number}|null=null;
 const styledCaptureEls=new Set<HTMLElement>();
 const animStarts=new WeakMap<Animation,number>();
 const clockNow=()=>captureMode?virtualNowMs:performance.now();

 let uiVisible=boot.initialBeat>=2&&boot.initialBeat<OUTRO_BEAT;
 let autoplay=captureMode||(!boot.hasExplicitBeat&&boot.initialBeat===0);
 let usingPerspective=false;
 let titleVisible=false;
 let disposed=false;
 let raf=0;
 let beatTimer=0;
 let beatStartedAt=0;
 let titleStartedAt=0;
 let heroFrames=0;

 // Lock chosen camera quadrant for Beat 0 so the angle stays smooth without snapping.
 let lockedQuadrant:{frontSign:1|-1;sideSign:1|-1}|null=null;

 type CraneStart={
  target:XYZ;
  yaw:number;
  elev:number;
  visibleHeight:number;
  fov:number;
 };
 let craneStart:CraneStart|null=null;
 let lastHero:ReturnType<typeof computeHeroCamera>|null=null;

 // Mount minimal title overlay & Beat 6 outro card inside ctx.app (only in film mode).
 const titleEl=el('div','tw-film-title');
 titleEl.setAttribute('aria-hidden','true');
 titleEl.append(
  el('p','tw-film-title-name','QoimaTwin'),
  el('p','tw-film-title-sub','Цифровой двойник склада'),
 );
 const outroEl=el('div','tw-film-outro');
 outroEl.setAttribute('role','region');
 outroEl.setAttribute('aria-label','Итог');
 const outroCard=el('div','tw-film-outro-card');
 outroEl.append(outroCard);
 ctx.app.append(titleEl,outroEl);

 function clearTimers(){
  if(raf){cancelAnimationFrame(raf);raf=0;}
  if(beatTimer){clearTimeout(beatTimer);beatTimer=0;}
 }

 function setTitleVisible(visible:boolean,instant=false){
  titleVisible=visible;
  if(captureMode&&!instant){
   titleTrans={to:visible,startMs:virtualNowMs};
   ctx.app.dataset.filmTitle='visible';
   return;
  }
  if(captureMode){
   titleTrans=null;
   titleEl.style.opacity='';
   titleEl.style.transform='';
   titleEl.style.visibility='';
  }
  ctx.app.dataset.filmTitle=visible?'visible':'hidden';
 }

 function clearCaptureInline(el:HTMLElement){
  el.style.opacity='';
  el.style.transform='';
  el.style.visibility='';
  el.style.pointerEvents='';
  styledCaptureEls.delete(el);
 }

 function clearAllCaptureUiInline(){
  for(const el of [...styledCaptureEls])clearCaptureInline(el);
 }

 function captureUiTargets():{el:HTMLElement;delay:number;opDur:number;trDur:number;offset:[number,number];baseX:string}[]{
  const list:{el:HTMLElement;delay:number;opDur:number;trDur:number;offset:[number,number];baseX:string}[]=[];
  const add=(sel:string,delay:number,opDur:number,trDur:number,offset:[number,number],baseX='0px',guard?:(e:HTMLElement)=>boolean)=>{
   for(const e of document.querySelectorAll<HTMLElement>(sel)){
    if(e.hidden)continue;
    if(guard&&!guard(e))continue;
    list.push({el:e,delay,opDur,trDur,offset,baseX});
   }
  };
  const ctOpen=ctx.app.dataset.controlTower==='open';
  const rightOpen=ctx.app.dataset.right==='true';
  add('header.qs-bar,.tw-tl,.tw-tr',0,540,620,[0,-22]);
  add('.tw-motion-nav',0,540,620,[0,-22],'-50%');
  add('.warehouse-magnifier-toggle',0,540,620,[0,-22],'0px',()=>!rightOpen);
  add('#tw-ct',120,560,640,[-32,0],'0px',e=>e.dataset.open==='true');
  add('#tw-shift,#tw-mini-box',120,560,640,[-32,0],'0px',()=>!ctOpen);
  add('.tw-sheet-left',120,560,640,[-32,0],'0px',e=>e.dataset.open==='true');
  add('.tw-sheet-right',240,560,640,[32,0],'0px',e=>e.dataset.open==='true');
  add('.tw-dock',360,540,620,[0,28]);
  add('#tw-layer',480,580,0,[0,0]);
  return list;
 }

 function updateCaptureTransitions(nowMs:number){
  if(!captureMode)return;
  if(uiTrans){
   const elapsed=Math.max(0,nowMs-uiTrans.startMs);
   const targets=captureUiTargets();
   if(uiTrans.to){
    ctx.app.dataset.filmUi='visible';
    document.body.dataset.filmUi='visible';
    let anyActive=false;
    for(const item of targets){
     const local=elapsed-item.delay;
     const opEnd=item.opDur;
     const trEnd=item.trDur;
     if(local>=Math.max(opEnd,trEnd)){
      clearCaptureInline(item.el);
      continue;
     }
     anyActive=true;
     const opU=local<=0?0:easeOutCss(Math.min(1,local/opEnd));
     const trU=trEnd<=0?1:local<=0?0:easeSpringCss(Math.min(1,local/trEnd));
     item.el.style.opacity=opU.toFixed(4);
     item.el.style.visibility=opU>0.001?'visible':'hidden';
     if(trEnd>0){
      const tx=item.offset[0]*(1-trU);
      const ty=item.offset[1]*(1-trU);
      item.el.style.transform=item.baseX==='0px'
       ?`translate(${tx.toFixed(2)}px,${ty.toFixed(2)}px)`
       :`translate(calc(${item.baseX} + ${tx.toFixed(2)}px),${ty.toFixed(2)}px)`;
     }
     styledCaptureEls.add(item.el);
    }
    if(!anyActive){clearAllCaptureUiInline();uiTrans=null;}
   }else{
    const opU=easeOutCss(Math.min(1,elapsed/180));
    const trU=easeOutCss(Math.min(1,elapsed/200));
    if(elapsed>=200){
     clearAllCaptureUiInline();
     ctx.app.dataset.filmUi='hidden';
     document.body.dataset.filmUi='hidden';
     uiTrans=null;
    }else{
     ctx.app.dataset.filmUi='visible';
     document.body.dataset.filmUi='visible';
     for(const item of targets){
      item.el.style.opacity=(1-opU).toFixed(4);
      item.el.style.pointerEvents='none';
      if(item.trDur>0){
       const tx=item.offset[0]*trU;
       const ty=item.offset[1]*trU;
       item.el.style.transform=item.baseX==='0px'
        ?`translate(${tx.toFixed(2)}px,${ty.toFixed(2)}px)`
        :`translate(calc(${item.baseX} + ${tx.toFixed(2)}px),${ty.toFixed(2)}px)`;
      }
      styledCaptureEls.add(item.el);
     }
    }
   }
  }
  if(titleTrans){
   const elapsed=Math.max(0,nowMs-titleTrans.startMs);
   if(titleTrans.to){
    const opU=easeOutCss(Math.min(1,elapsed/420));
    const trU=easeSpringCss(Math.min(1,elapsed/520));
    if(elapsed>=520){
     titleEl.style.opacity='';
     titleEl.style.transform='';
     titleEl.style.visibility='';
     ctx.app.dataset.filmTitle='visible';
     titleTrans=null;
    }else{
     ctx.app.dataset.filmTitle='visible';
     titleEl.style.opacity=opU.toFixed(4);
     titleEl.style.visibility='visible';
     titleEl.style.transform=`translateY(${((1-trU)*8).toFixed(2)}px)`;
    }
   }else{
    const opU=easeOutCss(Math.min(1,elapsed/520));
    const trU=easeSpringCss(Math.min(1,elapsed/560));
    if(elapsed>=560){
     titleEl.style.opacity='';
     titleEl.style.transform='';
     titleEl.style.visibility='';
     ctx.app.dataset.filmTitle='hidden';
     titleTrans=null;
    }else{
     ctx.app.dataset.filmTitle='visible';
     titleEl.style.opacity=(1-opU).toFixed(4);
     titleEl.style.visibility='visible';
     titleEl.style.transform=`translateY(${(trU*8).toFixed(2)}px)`;
    }
   }
  }
  if(outroTrans){
   const elapsed=Math.max(0,nowMs-outroTrans.startMs);
   if(elapsed>=580){
    outroEl.style.opacity='';
    outroEl.style.visibility='';
    outroCard.style.transform='';
    outroTrans=null;
   }else{
    const opU=easeOutCss(Math.min(1,elapsed/520));
    const trU=easeSpringCss(Math.min(1,elapsed/580));
    outroEl.style.opacity=opU.toFixed(4);
    outroEl.style.visibility=opU>0.001?'visible':'hidden';
    outroCard.style.transform=`translateY(${((1-trU)*12).toFixed(2)}px) scale(${(0.985+0.015*trU).toFixed(4)})`;
   }
  }
 }

 function syncCaptureAnimations(nowMs:number){
  if(!captureMode||typeof document.getAnimations!=='function')return;
  for(const anim of document.documentElement.getAnimations({subtree:true})){
   if(anim.playState==='finished'||anim.playState==='idle')continue;
   const eff=anim.effect as KeyframeEffect|null;
   if(eff?.target instanceof Element&&eff.target.classList.contains('tw-spinner'))continue;
   if(!animStarts.has(anim))animStarts.set(anim,nowMs);
   anim.pause();
   anim.currentTime=Math.max(0,nowMs-animStarts.get(anim)!);
  }
 }

 function setInstant(on:boolean){
  if(on){
   ctx.app.dataset.filmInstant='true';
   document.body.dataset.filmInstant='true';
  }else{
   delete ctx.app.dataset.filmInstant;
   delete document.body.dataset.filmInstant;
  }
 }

 function applyUiState(visible:boolean,instant=false){
  const prev=uiVisible;
  uiVisible=visible;
  const val=visible?'visible':'hidden';
  if(captureMode){
   setInstant(instant);
   if(instant||prev===visible){
    uiTrans=null;
    clearAllCaptureUiInline();
    ctx.app.dataset.filmUi=val;
    document.body.dataset.filmUi=val;
   }else{
    uiTrans={to:visible,startMs:virtualNowMs};
    if(visible){
     ctx.app.dataset.filmUi='visible';
     document.body.dataset.filmUi='visible';
    }
   }
   ctx.twin.setFilmFullBleed(true);
   ctx.layoutPanels();
   return;
  }
  if(instant)setInstant(true);
  ctx.app.dataset.filmUi=val;
  document.body.dataset.filmUi=val;
  ctx.twin.setFilmFullBleed(true);
  ctx.layoutPanels();
  if(instant)requestAnimationFrame(()=>requestAnimationFrame(()=>{if(!disposed)setInstant(false);}));
 }

 function stackedOverviewFrame(dir:XYZ,forBeat2Ui=false):{target:XYZ;span:number}{
  const W=Math.max(1,ctx.host.clientWidth);
  const H=Math.max(1,ctx.host.clientHeight);
  const r=ctx.twin.region()??{x:0,y:0,w:W,h:H};
  const narrow=W<720;
  const showUi=forBeat2Ui||uiVisible;

  let leftEdge=r.x;
  let rightEdge=r.x+r.w;
  if(showUi&&!narrow){
   const ctEl=ctx.app.querySelector<HTMLElement>('#tw-ct');
   const shiftEl=ctx.app.querySelector<HTMLElement>('#tw-shift');
   const ctExpected=forBeat2Ui?!runMode:ctx.app.dataset.controlTower==='open';
   if(ctExpected){
    const w=ctEl&&ctEl.offsetWidth>0?ctEl.offsetLeft+ctEl.offsetWidth:(W<=1540?320:344)+16;
    leftEdge=Math.max(leftEdge,w);
   }else if(shiftEl&&!shiftEl.hidden&&shiftEl.offsetWidth>0){
    leftEdge=Math.max(leftEdge,shiftEl.offsetLeft+shiftEl.offsetWidth);
   }
   const rightSheet=ctx.app.querySelector<HTMLElement>('[data-sheet="now"]');
   const rightExpected=forBeat2Ui?!runMode:ctx.app.dataset.right==='true';
   if(rightExpected){
    const rx=rightSheet&&rightSheet.offsetWidth>0?rightSheet.offsetLeft:W-(W<=1540?336:360)-16;
    rightEdge=Math.min(rightEdge,rx);
   }
  }

  const nav=ctx.app.querySelector<HTMLElement>('.tw-motion-nav');
  const tl=ctx.app.querySelector<HTMLElement>('.tw-tl');
  const dock=ctx.app.querySelector<HTMLElement>('.tw-dock');
  const topChrome=showUi?Math.max(
   r.y,
   (!runMode&&nav&&nav.offsetHeight>0)?nav.offsetTop+nav.offsetHeight:0,
   tl&&tl.offsetHeight>0?tl.offsetTop+tl.offsetHeight:0,
   62,
  ):r.y+12;
  const botChrome=showUi?Math.min(
   r.y+r.h,
   dock&&dock.offsetTop>0?dock.offsetTop:H-76,
  ):r.y+r.h-12;

  const padX=16;
  const padTop=20;
  const padBot=18;
  const freeW=Math.max(160,rightEdge-leftEdge-2*padX);
  const freeLeft=leftEdge+padX;
  const freeCx=freeLeft+freeW/2;
  const freeTop=topChrome+padTop;
  const freeBot=Math.max(freeTop+120,botChrome-padBot);
  const freeH=freeBot-freeTop;
  const freeCy=(freeTop+freeBot)/2;
  const regionCx=r.x+r.w/2;
  const regionCy=r.y+r.h/2;

  const xMin=-6,xMax=150;
  const zMin=-5,zMax=SIDE_SHIFT[2]+77;
  const yMax=6.5,ty=1.5;

  const [,elev]=yawElev(dir);
  const sinE=Math.max(0.25,Math.sin(elev));
  const cosE=Math.cos(elev);
  const worldW=xMax-xMin;
  const worldH=(zMax-zMin)*sinE+yMax*cosE;

  const pxPerM=Math.min(freeW/worldW,freeH/worldH);
  const span=r.w/pxPerM;

  const xMid=(xMin+xMax)/2;
  const zMid=(zMin+zMax)/2;
  const dxPx=freeCx-regionCx;
  const dyPx=freeCy-regionCy;
  const targetX=xMid-dxPx/pxPerM;
  const targetZ=zMid-((yMax/2-ty)*cosE+dyPx/pxPerM)/sinE;
  return {target:[targetX,ty,targetZ],span};
 }

 function heroPose():FilmVehiclePose{
  if(runMode){
   if(heroActorId){
    const ap=ctx.twin.actorPose(heroActorId,'A');
    if(ap)return ap;
   }
   return {x:72,y:0,z:36,yaw:0,moving:false,loaded:false,waiting:false,phase:'idle'};
  }
  return ctx.twin.vehiclePose(FILM_HERO_VEHICLE_ID,'A')??{
   x:73.7,y:0,z:31.6,yaw:0,moving:true,loaded:false,waiting:false,phase:'to-handoff',
  };
 }

 /** Check whether a camera position sits outside the floor envelope or inside any rack box. */
 function isCameraBlocked(x:number,y:number,z:number):boolean{
  if(x<FLOOR_MIN_X||x>FLOOR_MAX_X||z<FLOOR_MIN_Z||z>FLOOR_MAX_Z)return true;
  for(const m of ctx.getModules()){
   const b=m.outer_bounds_world;
   if(y>b.max[1]+0.45)continue;
   if(x>=b.min[0]-RACK_PAD_M&&x<=b.max[0]+RACK_PAD_M&&z>=b.min[2]-RACK_PAD_M&&z<=b.max[2]+RACK_PAD_M)return true;
  }
  return false;
 }

 /** Distance from origin along horizontal ray (dx, dz) to the nearest warehouse outer wall. */
 function distanceToOuterWall(x:number,z:number,dx:number,dz:number):number{
  const len=Math.hypot(dx,dz);
  if(len<1e-6)return 0;
  const ux=dx/len,uz=dz/len;
  let best=Infinity;
  if(ux>1e-6)best=Math.min(best,(144-x)/ux);
  else if(ux<-1e-6)best=Math.min(best,(0-x)/ux);
  if(uz>1e-6)best=Math.min(best,(72-z)/uz);
  else if(uz<-1e-6)best=Math.min(best,(0-z)/uz);
  return Number.isFinite(best)?best:0;
 }

 /** Pick the best low 3/4 quadrant looking into the warehouse interior with no rack clipping. */
 function pickBestQuadrant(p:FilmVehiclePose,frontDist:number,sideOffset:number,camY:number):{frontSign:1|-1;sideSign:1|-1}{
  const fwdX=Math.sin(p.yaw),fwdZ=Math.cos(p.yaw);
  const rightX=Math.cos(p.yaw),rightZ=-Math.sin(p.yaw);
  const conv=ctx.getConveyorCenter();
  const mods=ctx.getModules();

  const options:{frontSign:1|-1;sideSign:1|-1;score:number}[]=[];
  for(const frontSign of [1,-1] as const){
   for(const sideSign of [-1,1] as const){
    const cx=p.x+fwdX*frontDist*frontSign+rightX*sideOffset*sideSign;
    const cz=p.z+fwdZ*frontDist*frontSign+rightZ*sideOffset*sideSign;
    if(isCameraBlocked(cx,camY,cz)){
     options.push({frontSign,sideSign,score:-1000});
     continue;
    }
    const lx=p.x-cx,lz=p.z-cz;
    const lLen=Math.hypot(lx,lz)||1;
    const ux=lx/lLen,uz=lz/lLen;

    let score=frontSign===1?38:0; // Strongly prefer front 3/4 shot (shows driver/face/forks/cart).
    const wallDist=distanceToOuterWall(p.x,p.z,ux,uz);
    // Cap wall-distance credit at 24 m so far interiors tie; penalize close bare outer walls.
    score+=Math.min(24,wallDist);
    if(wallDist<WALL_CLEAR_MARGIN_M)score-=60;

    // Count stocked rack modules visible behind the hero inside the forward cone.
    let racksInView=0;
    for(const m of mods){
     const b=m.outer_bounds_world;
     const mx=(b.min[0]+b.max[0])/2-p.x;
     const mz=(b.min[2]+b.max[2])/2-p.z;
     const d=Math.hypot(mx,mz);
     if(d<3||d>58)continue;
     const dot=(mx*ux+mz*uz)/d;
     if(dot>0.58)racksInView++;
    }
    score+=Math.min(36,racksInView*2.5);

    // Bonus for aiming toward the conveyor / packing line (z ≈ 4).
    const toVx=conv[0]-p.x,toVz=conv[2]-p.z;
    const vLen=Math.hypot(toVx,toVz)||1;
    const convDot=(ux*toVx+uz*toVz)/vLen;
    if(convDot>0.25)score+=convDot*28;

    options.push({frontSign,sideSign,score});
   }
  }
  options.sort((a,b)=>b.score-a.score);
  return {frontSign:options[0].frontSign,sideSign:options[0].sideSign};
 }

 /** Low 3/4 dynamic tracking shot: starts low & slightly to the side of the hero,
  *  swings smoothly round to a low 3/4 front view with a slow push-in and subtle
  *  deterministic gimbal sway (faded to 0 at handover). */
 function resolveSafeCamXZ(px:number,pz:number,desiredX:number,desiredZ:number,camY:number):[number,number]{
  if(!isCameraBlocked(desiredX,camY,desiredZ))return [desiredX,desiredZ];
  const dx=desiredX-px,dz=desiredZ-pz;
  for(const k of [0.85,0.7,0.55,0.4,0.25,0.12]){
   const tx=px+dx*k,tz=pz+dz*k;
   if(!isCameraBlocked(tx,camY,tz))return [tx,tz];
  }
  return [desiredX,desiredZ];
 }

 function openingCamera(now:number){
  const p=heroPose(),s=ctx.isReducedMotion()?BEAT0_DEMO_MS/1000:Math.max(0,Math.min(BEAT0_DEMO_MS,now-beatStartedAt))/1000;
  const c=openingPosition(s),still=ctx.isReducedMotion()?0:1-smoothstep(8,10,s);
  const camPos:XYZ=[c[0]+Math.sin(s*.9)*.05*still,c[1]+Math.sin(s*1.7+.6)*.03*still,c[2]];
  const truck=ctx.twin.truckPose?.('IN_N_STANDARD')??{x:p.x,z:78.5,yaw:0};
  // Turn by angle, not by sliding the look-at point, so the pan stays even while passing the gate.
  const aim=(x:number,y:number,z:number)=>{const d:XYZ=[camPos[0]-x,camPos[1]-y,camPos[2]-z],l=Math.hypot(...d),[yaw,elev]=yawElev([d[0]/l,d[1]/l,d[2]/l]);return {yaw,elev,l};};
  const from=aim(truck.x-2.6,1.75,truck.z),to=aim(p.x,1.04,p.z),w=easeInOutSine((s-1.9)/4.3);
  const yaw=from.yaw+Math.atan2(Math.sin(to.yaw-from.yaw),Math.cos(to.yaw-from.yaw))*w,elev=from.elev+(to.elev-from.elev)*w,dist=from.l+(to.l-from.l)*w,dir=dirFromYawElev(yaw,elev);
  const target:XYZ=[camPos[0]-dir[0]*dist,camPos[1]-dir[1]*dist,camPos[2]-dir[2]*dist];
  return {p,target,camPos,dist,yaw,elev,visibleHeight:2*dist*Math.tan(HERO_FOV_DEG*Math.PI/360)};
 }

 function computeHeroCamera(now:number){
  if(!runMode)return openingCamera(now);
  const p=heroPose();
  const u=ctx.isReducedMotion()?1:clamp01((now-beatStartedAt)/beat0Ms);
  const e=easeInOutSine(u);
  const beatTimeS=u*beat0Ms/1000;
  const isActor=runMode;

  const startAngle=isActor?56*Math.PI/180:60*Math.PI/180;
  const endAngle=isActor?22*Math.PI/180:20*Math.PI/180;
  const startDist=isActor?5.5:7.3;
  const endDist=isActor?4.5:6.1;
  const startY=isActor?1.18:1.28;
  const endY=isActor?1.30:1.48;
  const targetYBase=isActor?0.88:1.04;

  const angle=startAngle+(endAngle-startAngle)*e;
  const radial=startDist+(endDist-startDist)*e;
  const frontDist=Math.cos(angle)*radial;
  const sideOffset=Math.sin(angle)*radial;
  const camYBase=startY+(endY-startY)*e;

  if(!lockedQuadrant){
   lockedQuadrant=pickBestQuadrant(p,Math.cos(endAngle)*endDist,Math.sin(endAngle)*endDist,endY);
  }
  const {frontSign,sideSign}=lockedQuadrant;
  const fwdX=Math.sin(p.yaw),fwdZ=Math.cos(p.yaw);
  const rightX=Math.cos(p.yaw),rightZ=-Math.sin(p.yaw);

  // Subtle deterministic sway/bob from the virtual clock, smoothly damped out before Beat 1 crane.
  const swayFade=ctx.isReducedMotion()?0:(1-smoothstep(0.78,1.0,u));
  const swayLat=Math.sin(beatTimeS*0.95)*0.14*swayFade;
  const swayFwd=Math.sin(beatTimeS*0.62+0.4)*0.08*swayFade;
  const swayY=Math.sin(beatTimeS*1.45+0.6)*0.055*swayFade;
  const swayTargetY=Math.cos(beatTimeS*1.1)*0.025*swayFade;

  const rawSide=sideOffset*sideSign+swayLat;
  const rawFront=frontDist*frontSign+swayFwd;
  const camY=camYBase+swayY;
  const target:XYZ=[p.x,targetYBase+swayTargetY,p.z];
  const [cx,cz]=resolveSafeCamXZ(p.x,p.z,p.x+fwdX*rawFront+rightX*rawSide,p.z+fwdZ*rawFront+rightZ*rawSide,camY);

  const camPos:XYZ=[cx,camY,cz];
  const dx=camPos[0]-target[0],dy=camPos[1]-target[1],dz=camPos[2]-target[2];
  const dist=Math.hypot(dx,dy,dz);
  const dir:XYZ=[dx/dist,dy/dist,dz/dist];
  const [yaw,elev]=yawElev(dir);
  const visibleHeight=2*dist*Math.tan(HERO_FOV_DEG*Math.PI/360);
  return {p,target,camPos,dist,yaw,elev,visibleHeight};
 }

 function applyPerspective(camPos:XYZ,target:XYZ,fov:number,dist:number,shadowSpan=22,effectWeight=1){
  perspCam.fov=fov;
  perspCam.near=Math.max(0.2,dist-550);
  perspCam.far=dist+550;
  perspCam.position.set(camPos[0],camPos[1],camPos[2]);
  perspCam.lookAt(target[0],target[1],target[2]);
  perspCam.updateMatrixWorld();
  usingPerspective=true;
  ctx.twin.setFilmCamera(perspCam,target,shadowSpan,effectWeight);
 }

 /** Shared continuous crane + dolly-zoom curve from Beat 0 hero straight to the final
  *  stacked A+B UI overview framing (used identically by live and capture modes). */
 function applyCraneFrame(uRaw:number):{endFrame:{target:XYZ;span:number};complete:boolean}{
  const u=clamp01(uRaw);
  const start=craneStart!;
  const endFrame=stackedOverviewFrame(CRANE_DIR,true);
  const r=ctx.twin.region()??{w:Math.max(1,ctx.host.clientWidth),h:Math.max(1,ctx.host.clientHeight)};
  const aspect=Math.max(0.5,r.w/Math.max(1,r.h));
  const endVisibleHeight=endFrame.span/aspect;

  // Smootherstep: rests at both ends like a cubic, but its peak speed is 1.9 instead of 3.
  const e=u*u*u*(u*(6*u-15)+10);
  const eElev=easeInOutSine(u);
  const fBlend=smoothstep(0.28,1.0,u);
  const effectWeight=1-easeInOutSine(u);

  const [endYaw,endElev]=yawElev(CRANE_DIR);
  const yawDelta=Math.atan2(Math.sin(endYaw-start.yaw),Math.cos(endYaw-start.yaw));
  const yaw=start.yaw+yawDelta*e;
  const elev=start.elev+(endElev-start.elev)*eElev;

  const target:XYZ=[
   start.target[0]+(endFrame.target[0]-start.target[0])*e,
   start.target[1]+(endFrame.target[1]-start.target[1])*e,
   start.target[2]+(endFrame.target[2]-start.target[2])*e,
  ];
  const visibleHeight=Math.exp(Math.log(start.visibleHeight)+(Math.log(endVisibleHeight)-Math.log(start.visibleHeight))*e);
  const fov=Math.exp(Math.log(start.fov)+(Math.log(BLEND_END_FOV_DEG)-Math.log(start.fov))*fBlend);
  const dist=visibleHeight/(2*Math.tan(fov*Math.PI/360));
  const dir=dirFromYawElev(yaw,elev);
  const camPos:XYZ=[
   target[0]+dir[0]*dist,
   target[1]+dir[1]*dist,
   target[2]+dir[2]*dist,
  ];
  const p=heroPose();
  const ringAlpha=smoothstep(0.30,0.85,u);
  ctx.twin.setFilmRing([p.x,0,p.z],ringAlpha);
  applyPerspective(camPos,target,fov,dist,22+e*68,effectWeight);
  return {endFrame,complete:u>=1};
 }

 function disablePerspective(){
  if(!usingPerspective)return;
  usingPerspective=false;
  ctx.twin.setFilmCamera(null);
 }

 function cutOrFly(target:XYZ,span:number,dir:XYZ,instant:boolean){
  ctx.stopCamera();
  if(instant||ctx.isReducedMotion())ctx.scene.frameAt(target,span,dir);
  else ctx.fly(target,span,dir);
 }

 function renderOutroCard(){
  outroCard.replaceChildren();
  const head=el('div','tw-film-outro-head');
  head.append(el('span','tw-film-outro-eyebrow','Итог'));

  if(runMode&&ctx.isDualRun){
   const badge=el('span','tw-film-outro-badge','Расчёт');
   badge.dataset.source='run';
   head.append(badge);
   outroCard.append(head);

   const titleWrap=el('div');
   titleWrap.append(el('h2','tw-film-outro-title','Сравнение прогонов A и B'));
   const idA=ctx.runIds.A?.slice(0,8)??'—';
   const idB=ctx.runIds.B?.slice(0,8)??'—';
   titleWrap.append(el('p','tw-film-outro-sub',`A ${idA} · B ${idB}`));
   outroCard.append(titleWrap);

   const cmp=ctx.getRunCompare();
   const comparable=cmp?.comparability.comparable??false;
   const table=el('table','tw-film-outro-table');
   const thead=el('thead');
   const hrow=el('tr');
   for(const label of ['Показатель','A','B','Δ','Δ %'])hrow.append(el('th',undefined,label));
   thead.append(hrow);
   const tbody=el('tbody');

   const specs:[string,string][]=[
    ['cycle_mean','Средний цикл заказа'],
    ['cycle_p95','Цикл заказа P95'],
   ];
   for(const [key,fallbackLabel] of specs){
    const row:CompareKpiRow|undefined=cmp?.rows.find(r=>r.key===key);
    const tr=el('tr');
    tr.dataset.outroRow=key;
    tr.append(el('td',undefined,row?.label??fallbackLabel));

    const valA=row&&row.valueA!==null?formatCompareValue(row.valueA,row.unit):'—';
    const valB=row&&row.valueB!==null?formatCompareValue(row.valueB,row.unit):'—';
    const dObj=row&&row.delta!==null?formatCompareDelta(row.delta,row.unit,row.direction,comparable):null;
    const pObj=row&&row.deltaPct!==null?formatCompareDeltaPct(row.deltaPct,row.direction,comparable):null;

    const tdA=el('td',undefined,valA);tdA.dataset.outroCell='A';if(!row||row.valueA===null)tdA.dataset.muted='true';
    const tdB=el('td',undefined,valB);tdB.dataset.outroCell='B';if(!row||row.valueB===null)tdB.dataset.muted='true';
    const tdD=el('td',undefined,dObj?dObj.text:'—');tdD.dataset.outroCell='delta';
    if(dObj)tdD.dataset.sentiment=dObj.sentiment;else tdD.dataset.muted='true';
    const tdP=el('td',undefined,pObj?pObj.text:'—');tdP.dataset.outroCell='deltaPct';
    if(pObj)tdP.dataset.sentiment=pObj.sentiment;else tdP.dataset.muted='true';

    tr.append(tdA,tdB,tdD,tdP);
    tbody.append(tr);
   }
   table.append(thead,tbody);
   outroCard.append(table);

   const foot=el('p','tw-film-outro-foot');
   foot.append(el('span','tw-film-outro-dot'));
   if(cmp){
    foot.dataset.comparable=String(cmp.comparability.comparable);
    const txt=cmp.comparability.comparable
     ?'Сопоставимость: прогоны сопоставимы'
     :`Сопоставимость: ограниченная (${cmp.comparability.shortSummary??'прогоны отличаются'})`;
    foot.append(document.createTextNode(txt));
   }else{
    foot.append(document.createTextNode('Сопоставимость: —'));
   }
   outroCard.append(foot);
   return;
  }

  if(runMode){
   const badge=el('span','tw-film-outro-badge','Расчёт');
   badge.dataset.source='run';
   head.append(badge);
   outroCard.append(head);

   const s=ctx.getRunSummary('A');
   const titleWrap=el('div');
   titleWrap.append(el('h2','tw-film-outro-title',`Сводка расчёта · ${ctx.runIds.A?.slice(0,8)??'—'}`));
   outroCard.append(titleWrap);

   const kv=el('dl','tw-film-outro-kv');
   const items:[string,string][]=[
    ['Заказов',fmtInt(s?.orders_arrived)],
    ['Отобрано',fmtInt(s?.picked)],
    ['Упаковано',fmtInt(s?.packed)],
    ['Отгружено',fmtInt(s?.shipped)],
    ['Горизонт',s?mmss(s.horizon_s):'—'],
   ];
   for(const [k,v] of items){
    const d=el('div');
    d.append(el('dt',undefined,k),el('dd',undefined,v));
    kv.append(d);
   }
   outroCard.append(kv);

   const foot=el('p','tw-film-outro-foot');
   foot.append(el('span','tw-film-outro-dot'),document.createTextNode('Источник: журнал событий V3-координатора'));
   outroCard.append(foot);
   return;
  }

  // Demo mode: show only existing shiftScene summaries labelled explicitly as «демонстрация».
  const badge=el('span','tw-film-outro-badge','демонстрация');
  badge.dataset.source='demo';
  head.append(badge);
  outroCard.append(head);

  const titleWrap=el('div');
  titleWrap.append(el('h2','tw-film-outro-title','Сводка смены'));
  outroCard.append(titleWrap);

  const sA=ctx.getShiftSummary('A');
  const sB=ctx.getShiftSummary('B');
  const table=el('table','tw-film-outro-table');
  const thead=el('thead');
  const hrow=el('tr');
  for(const label of ['Показатель','A · как сейчас','B · после перестройки'])hrow.append(el('th',undefined,label));
  thead.append(hrow);
  const tbody=el('tbody');

  const rows:[string,string,number|undefined,number|undefined][]=[
   ['movements_done','Передач выполнено',sA?.movements_done,sB?.movements_done],
   ['tasks_waiting','В очереди',sA?.tasks_waiting,sB?.tasks_waiting],
   ['late_orders','Просрочено заказов',sA?.late_orders,sB?.late_orders],
   ['workers_waiting','Работников в ожидании',sA?.workers_waiting,sB?.workers_waiting],
  ];
  for(const [key,label,vA,vB] of rows){
   const tr=el('tr');
   tr.dataset.outroRow=key;
   tr.append(el('td',undefined,label));
   const tdA=el('td',undefined,fmtInt(vA));tdA.dataset.outroCell='A';if(typeof vA!=='number')tdA.dataset.muted='true';
   const tdB=el('td',undefined,fmtInt(vB));tdB.dataset.outroCell='B';if(typeof vB!=='number')tdB.dataset.muted='true';
   tr.append(tdA,tdB);
   tbody.append(tr);
  }
  table.append(thead,tbody);
  outroCard.append(table);

  const foot=el('p','tw-film-outro-foot');
  foot.append(el('span','tw-film-outro-dot'));
  const meta=sA
   ?`Демонстрация · ${sA.people} на смене (${sA.registered} штатных + ${sA.extra_crew} демо) · ${sA.vehicles} погрузчиков`
   :'Демонстрация · —';
  foot.append(document.createTextNode(meta));
  outroCard.append(foot);
 }

 function tickHero(now:number){
  raf=0;
  if(disposed||beat!==0)return;
  heroFrames++;
  // Start title & autoplay timers only after frame 1 has compiled/painted and presented.
  if(heroFrames===2){
   titleStartedAt=now;
   beatStartedAt=now;
  }
  const h=computeHeroCamera(now);
  lastHero=h;
  applyPerspective(h.camPos,h.target,HERO_FOV_DEG,h.dist,22,1);
  ctx.twin.setFilmRing(null,0);
  if(titleVisible&&titleStartedAt>0&&now-titleStartedAt>=TITLE_DURATION_MS){
   setTitleVisible(false);
  }
  if(autoplay&&heroFrames>=2&&now-beatStartedAt>=beat0Ms){
   goBeat(1,{fromAutoplay:true});
   return;
  }
  raf=requestAnimationFrame(tickHero);
 }

 function tickCrane(now:number){
  raf=0;
  if(disposed||beat!==1||!craneStart)return;
  const u=clamp01((now-beatStartedAt)/BEAT1_DURATION_MS);
  if(u<1){
   applyCraneFrame(u);
   raf=requestAnimationFrame(tickCrane);
   return;
  }

  const endFrame=stackedOverviewFrame(CRANE_DIR,true);
  const p=heroPose();
  disablePerspective();
  ctx.scene.frameAt(endFrame.target,endFrame.span,CRANE_DIR);
  ctx.twin.setFilmRing([p.x,0,p.z],1);
  ctx.twin.draw();

  if(autoplay){
   goBeat(2,{fromAutoplay:true});
  }else{
   raf=requestAnimationFrame(tickRingTrack);
  }
 }

 function tickRingTrack(){
  raf=0;
  if(disposed)return;
  if(beat===1||beat===2||beat===4){
   const p=heroPose();
   ctx.twin.setFilmRing([p.x,0,p.z],beat===4?0.55:1);
   raf=requestAnimationFrame(tickRingTrack);
  }
 }

 function goBeat(nextRaw:number,options?:{instant?:boolean;fromAutoplay?:boolean}){
  if(disposed)return;
  const next=clampBeat(nextRaw);
  const instant=!!options?.instant;
  if(!options?.fromAutoplay&&!captureMode)autoplay=false;
  clearTimers();
  beat=next;
  beatStartedAt=clockNow();
  ctx.app.dataset.filmBeat=String(beat);
  delete ctx.app.dataset.filmFocus;
  if(captureMode){
   outroTrans=null;
   outroEl.style.opacity='';
   outroEl.style.visibility='';
   outroCard.style.transform='';
  }

  ctx.endPresent();
  ctx.setPop(null);
  ctx.setSearch(false);
  ctx.setPlan(false);
  ctx.select(null);

  if(beat===0){
   lockedQuadrant=null;
   titleStartedAt=captureMode?virtualNowMs:0;
   heroFrames=0;
   ctx.setSheet(null);
   ctx.controlTower?.setOpen(false);
   applyUiState(false,instant);
   setTitleVisible(true,true);
   if(!heroPose().moving)ctx.seek(effectiveStartTime_s);
   const h=computeHeroCamera(beatStartedAt);
   lastHero=h;
   ctx.scene.frameAt(h.target,22,[0,1,0]);
   applyPerspective(h.camPos,h.target,HERO_FOV_DEG,h.dist);
   ctx.twin.setFilmRing(null,0);
   if(!captureMode){ctx.twin.draw();raf=requestAnimationFrame(tickHero);}
   return;
  }

  setTitleVisible(false,true);

  if(beat===1){
   ctx.setSheet(null);
   ctx.controlTower?.setOpen(false);
   applyUiState(false,instant);
   const endFrame=stackedOverviewFrame(CRANE_DIR,true);
   if(!captureMode&&(instant||ctx.isReducedMotion())){
    disablePerspective();
    const p=heroPose();
    ctx.scene.frameAt(endFrame.target,endFrame.span,CRANE_DIR);
    ctx.twin.setFilmRing([p.x,0,p.z],1);
    ctx.twin.draw();
    if(autoplay){
     beatTimer=window.setTimeout(()=>goBeat(2,{fromAutoplay:true}),300);
    }else{
     raf=requestAnimationFrame(tickRingTrack);
    }
    return;
   }
   const h=lastHero??computeHeroCamera(beatStartedAt);
   craneStart={target:[...h.target] as XYZ,yaw:h.yaw,elev:h.elev,visibleHeight:h.visibleHeight,fov:HERO_FOV_DEG};
   if(!captureMode)raf=requestAnimationFrame(tickCrane);
   return;
  }

  // Beats 2..6 use the standard OrthographicCamera.
  disablePerspective();

  if(beat===2){
   const before=ctx.scene.frameState();
   if(!runMode){
    ctx.controlTower?.setCopy('A');
    ctx.controlTower?.setOpen(true);
    ctx.setSheet('now');
   }else{
    ctx.setSheet(null);
    ctx.controlTower?.setOpen(false);
   }
   applyUiState(true,instant);
   const p=heroPose();
   ctx.twin.setFilmRing([p.x,0,p.z],1);
   const f=stackedOverviewFrame(CRANE_DIR);
   const matchesBefore=Math.hypot(before.target[0]-f.target[0],before.target[2]-f.target[2])<0.05&&Math.abs(before.span-f.span)<0.05;
   if(instant||ctx.isReducedMotion()||matchesBefore){
    ctx.stopCamera();
    ctx.scene.frameAt(f.target,f.span,CRANE_DIR);
   }else{
    ctx.stopCamera();
    ctx.fly(f.target,f.span,CRANE_DIR,BEAT2_REVEAL_MS);
   }
   if(!captureMode){
    if(autoplay){
     beatTimer=window.setTimeout(()=>{autoplay=false;},BEAT2_REVEAL_MS);
    }
    raf=requestAnimationFrame(tickRingTrack);
   }
   return;
  }

  if(beat===3){
   ctx.setSheet(null);
   if(!runMode){
    ctx.app.dataset.filmFocus='control-tower';
    ctx.controlTower?.setCopy('A');
    ctx.controlTower?.setOpen(true);
   }else{
    ctx.app.dataset.filmFocus='shift';
    ctx.controlTower?.setOpen(false);
   }
   applyUiState(true,instant);
   ctx.twin.setFilmRing(null,0);
   const f=stackedOverviewFrame(CONTROL_TOWER_DIR);
   cutOrFly(f.target,f.span,CONTROL_TOWER_DIR,instant);
   return;
  }

  if(beat===4){
   ctx.app.dataset.filmFocus='zone';
   ctx.setSheet(null);
   ctx.controlTower?.setOpen(false);
   applyUiState(true,instant);
   const p=heroPose();
   const zoneTarget:XYZ=runMode
    ?[p.x,0.9,p.z]
    :[p.x+1.5,1.0,Math.max(12,Math.min(p.z-3,24))];
   ctx.twin.setFilmRing([p.x,0,p.z],0.55);
   cutOrFly(zoneTarget,34,BUSY_ZONE_DIR,instant);
   if(!captureMode)raf=requestAnimationFrame(tickRingTrack);
   return;
  }

  if(beat===5){
   ctx.setSheet(null);
   ctx.controlTower?.setOpen(false);
   applyUiState(true,instant);
   ctx.twin.setFilmRing(null,0);
   const f=stackedOverviewFrame(HOME_DIR);
   cutOrFly(f.target,f.span,HOME_DIR,instant);
   return;
  }

  // Beat 6 («Итог»): calm centred outro card over the dimmed overview.
  ctx.setPlaying(false);
  ctx.setSheet(null);
  ctx.controlTower?.setOpen(false);
  applyUiState(false,instant);
  ctx.twin.setFilmRing(null,0);
  renderOutroCard();
  if(captureMode&&!instant)outroTrans={startMs:virtualNowMs};
  const f=stackedOverviewFrame(HOME_DIR);
  cutOrFly(f.target,f.span,HOME_DIR,instant);
 }

 function updateCaptureBeatState(){
  if(beat===0){
   const h=computeHeroCamera(virtualNowMs);
   lastHero=h;
   applyPerspective(h.camPos,h.target,HERO_FOV_DEG,h.dist,22,1);
   ctx.twin.setFilmRing(null,0);
   if(titleVisible&&virtualNowMs-titleStartedAt>=TITLE_DURATION_MS){
    setTitleVisible(false,false);
   }
   return;
  }
  if(beat===1&&craneStart){
   const u=clamp01(captureBeatFrame/captureBeatFrames(1));
   applyCraneFrame(u);
   return;
  }
  if(beat===2||beat===4){
   const p=heroPose();
   ctx.twin.setFilmRing([p.x,0,p.z],beat===4?0.55:1);
  }
 }

 async function captureStep():Promise<CaptureStepResult>{
  if(disposed||captureFrameIdx>=totalFrames){
   return {done:true,frame:captureFrameIdx,totalFrames,beat,t:ctx.getTime?.()??effectiveStartTime_s,virtualTimeMs:virtualNowMs};
  }
  if(captureFrameIdx>0){
   virtualNowMs=captureFrameIdx*captureFrameDtMs;
   captureBeatFrame++;
   ctx.setCaptureClockMs?.(virtualNowMs);
   if(captureBeatFrame>=captureBeatFrames(beat)){
    if(beat<captureTo){
     const prevBeat=beat;
     captureBeatFrame=0;
     if(prevBeat===1){
      const endFrame=stackedOverviewFrame(CRANE_DIR,true);
      disablePerspective();
      ctx.scene.frameAt(endFrame.target,endFrame.span,CRANE_DIR);
     }
     goBeat(prevBeat+1,{instant:false,fromAutoplay:true});
    }else{
     return {done:true,frame:captureFrameIdx,totalFrames,beat,t:ctx.getTime?.()??effectiveStartTime_s,virtualTimeMs:virtualNowMs};
    }
   }
   if(beat!==OUTRO_BEAT){
    captureSimFrame++;
    ctx.seek(effectiveStartTime_s+captureSimFrame*captureFrameDtS,true);
   }
   ctx.advanceFly?.(virtualNowMs);
  }else{
   virtualNowMs=0;
   captureSimFrame=0;
   ctx.setCaptureClockMs?.(0);
   ctx.advanceFly?.(0);
  }
  updateCaptureBeatState();
  updateCaptureTransitions(virtualNowMs);
  syncCaptureAnimations(virtualNowMs);
  ctx.twin.renderCaptureFrame?.(virtualNowMs);

  const renderedFrame=captureFrameIdx;
  captureFrameIdx++;
  await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
  return {
   done:captureFrameIdx>=totalFrames,
   frame:renderedFrame,
   totalFrames,
   beat,
   t:ctx.getTime?.()??effectiveStartTime_s,
   virtualTimeMs:virtualNowMs,
  };
 }

 function toggleUi(){
  if(disposed)return;
  autoplay=false;
  applyUiState(!uiVisible,false);
  if(beat>=2&&!usingPerspective){
   ctx.twin.draw();
  }
 }

 function restart(){
  if(disposed)return;
  autoplay=true;
  ctx.setSpeed(1);
  ctx.seek(effectiveStartTime_s);
  ctx.setPlaying(true);
  goBeat(0,{instant:true,fromAutoplay:true});
 }

 function onKeyDown(e:KeyboardEvent){
  if(disposed||!ctx.isReady()||e.altKey||e.ctrlKey||e.metaKey)return;
  const target=e.target as HTMLElement|null;
  if(target?.closest('input,textarea,select,[role="slider"]'))return;

  if(e.key==='ArrowRight'||e.code==='Space'||e.key===' '){
   e.preventDefault();e.stopImmediatePropagation();
   goBeat(Math.min(FILM_BEAT_COUNT-1,beat+1));
   return;
  }
  if(e.key==='ArrowLeft'){
   e.preventDefault();e.stopImmediatePropagation();
   goBeat(Math.max(0,beat-1));
   return;
  }
  if(e.code==='KeyR'||e.key==='r'||e.key==='R'||e.key==='к'||e.key==='К'){
   e.preventDefault();e.stopImmediatePropagation();
   restart();
   return;
  }
  if(e.code==='KeyH'||e.key==='h'||e.key==='H'||e.key==='р'||e.key==='Р'){
   e.preventDefault();e.stopImmediatePropagation();
   toggleUi();
   return;
  }
  if(e.code==='KeyP'||e.key==='p'||e.key==='P'||e.key==='з'||e.key==='З'){
   e.preventDefault();e.stopImmediatePropagation();
   ctx.setPlaying(!ctx.isPlaying());
  }
 }

 document.addEventListener('keydown',onKeyDown,true);

 // Start film playback at 1x on the deterministic start time and enter the requested beat.
 if(captureMode)ctx.twin.setFilmCaptureMode?.(true);
 ctx.twin.setFilmMode(true);
 if(!runMode)ctx.twin.setFilmTruck?.('IN_N_STANDARD',FILM_TRUCK_CYCLE_S-FILM_START_TIME_S);
 ctx.twin.setFilmFullBleed(true);
 ctx.setSpeed(1);
 ctx.seek(effectiveStartTime_s);
 const reducedEntry=!captureMode&&!boot.hasExplicitBeat&&boot.initialBeat===0&&ctx.isReducedMotion();
 const entryBeat=reducedEntry?2:boot.initialBeat;
 if(reducedEntry)autoplay=false;
 ctx.setPlaying(entryBeat!==OUTRO_BEAT&&!captureMode);
 goBeat(entryBeat,{instant:true,fromAutoplay:autoplay});

 if(captureMode){
  const captureApi:FilmCaptureApi={
   step:captureStep,
   done:()=>disposed||captureFrameIdx>=totalFrames,
   project:(points:XYZ[])=>{
    if(ctx.twin.projectPoints)return ctx.twin.projectPoints(points);
    return points.map(()=>({x:0,y:0,visible:false}));
   },
   totalFrames,
   fps:captureFps,
   from:captureFrom,
   to:captureTo,
   hold:captureHoldS,
   frame:()=>captureFrameIdx,
  };
  (window as unknown as {__QOIMA_FILM_CAPTURE__?:FilmCaptureApi}).__QOIMA_FILM_CAPTURE__=captureApi;
 }

 return {
  get beat(){return beat;},
  get uiVisible(){return uiVisible;},
  goBeat,
  toggleUi,
  restart,
  snapshot:()=>({
   active:true as const,
   beat,
   uiVisible,
   titleVisible,
   outroVisible:beat===OUTRO_BEAT,
   runMode,
   dualRun:runMode&&ctx.isDualRun,
   heroVehicle:heroVehicleId,
   heroActor:heroActorId,
   startTime_s:effectiveStartTime_s,
   usingPerspective,
   autoplay,
   effects:ctx.twin.filmEffectsState(),
   frameMs:ctx.twin.filmFrameStats(),
  }),
  dispose(){
   if(disposed)return;
   disposed=true;
   clearTimers();
   if(captureMode){
    clearAllCaptureUiInline();
    delete (window as unknown as {__QOIMA_FILM_CAPTURE__?:FilmCaptureApi}).__QOIMA_FILM_CAPTURE__;
    delete ctx.app.dataset.filmCapture;
    delete document.body.dataset.filmCapture;
   }
   document.removeEventListener('keydown',onKeyDown,true);
   titleEl.remove();
   outroEl.remove();
   delete ctx.app.dataset.filmTitle;
   disablePerspective();
   ctx.twin.setFilmMode(false);ctx.twin.setFilmTruck?.(null);
   ctx.twin.setFilmFullBleed(false);
   ctx.twin.setFilmRing(null,0);
  },
 };
}
