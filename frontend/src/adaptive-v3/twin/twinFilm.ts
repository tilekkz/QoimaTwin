/**
 * Filming mode ('режим съёмки') for QoimaTwin V3 (?film=1).
 *
 * Deterministic 6-beat sequence for screen-recording a contest video:
 *  - Beat 0 (HERO, ~5 s): UI hidden, low 3/4 front PerspectiveCamera (fov 35 deg)
 *    tracking the native forklift rig on DEMO-FL3 along the central spine aisle.
 *  - Beat 1 (CRANE, 2.5 s, easeInOutCubic): rises above racks, swings to top-down
 *    overview of Warehouse A while blending PerspectiveCamera (fov 35 -> 2 deg)
 *    seamlessly into OrthographicCamera; fades in a subtle highlight ring on DEMO-FL3.
 *  - Beat 2 (UI REVEAL, ~1.2 s): reveals real twin UI (top nav, left Control Tower,
 *    right status sheet, bottom timeline dock, in-scene layer) staggered 120 ms apart
 *    with both stacked warehouses (A + B) framed cleanly inside the free area between
 *    the side panels, top nav and bottom dock. Autoplay stops here.
 *  - Beat 3: KPI / Control Tower panel emphasised alongside both stacked warehouses (A + B)
 *    framed completely inside the free viewport area.
 *  - Beat 4: Close-up on busy southern transfer / packing junction with workers + forklift.
 *  - Beat 5: Full A/B comparison overview framed completely inside the free viewport area.
 *
 * All numbers shown in panels come strictly from the existing twin computations.
 */
import './twinFilm.css';
import * as THREE from 'three';
import type {XYZ} from '../warehouseTypes';
import type {ControlTowerHandle} from './twinControlTower';
import {SIDE_SHIFT} from './twinRender';
import type {Variant} from './twinScenario';

/**
 * Chosen hero forklift and start time (verified from twinShift.ts seed 0x514f494d):
 * - DEMO-FL3 drives straight down the 8.2 m wide CLEAR_CENTRAL_SPINE aisle (x = 73.7,
 *   z = 65.0 -> 14.7) for 23.5 continuous seconds (t = 73.5..97.0 s) at 2.1 m/s, loaded
 *   with a pallet.
 * - Starting at t = 78.0 s places DEMO-FL3 at (73.7, 0, 55.6) flanked by stocked
 *   STANDARD/LONG racks, with 17+ workers and 3 other forklifts moving simultaneously.
 * - After Beat 0 (5 s) + Beat 1 (2.5 s), t reaches 85.5 s — matching the twin's canonical
 *   showcase window with live KPIs, alerts and dispatcher rules active.
 */
export const FILM_HERO_VEHICLE_ID='DEMO-FL3';
export const FILM_START_TIME_S=78;
export const FILM_BEAT_COUNT=6;

const BEAT0_DURATION_MS=5000;
const BEAT1_DURATION_MS=2500;
const BEAT2_REVEAL_MS=1200;

const HERO_FOV_DEG=35;
const BLEND_END_FOV_DEG=2;
const WH_A_TARGET:XYZ=[72,1.5,36];
const CRANE_DIR:XYZ=[0,2.8,1];
const CONTROL_TOWER_DIR:XYZ=[0,1.45,1];
const BUSY_ZONE_DIR:XYZ=[0.55,0.95,1];
const HOME_DIR:XYZ=[0,1.15,1];

export type FilmVehiclePose={
 x:number;y:number;z:number;yaw:number;
 moving:boolean;loaded:boolean;waiting:boolean;phase:string;
};

export type FilmContext={
 app:HTMLElement;
 host:HTMLElement;
 scene:{
  frameAt(target:XYZ,span:number,dir?:XYZ):void;
  frameState():{target:XYZ;span:number;dir:XYZ};
 };
 twin:{
  setFilmCamera(cam:THREE.PerspectiveCamera|null):void;
  setFilmFullBleed(on:boolean):void;
  setFilmRing(pos:XYZ|null,alpha?:number):void;
  setHeroVehicle(id:string|null,v?:Variant):void;
  vehiclePose(id:string,v?:Variant):FilmVehiclePose|null;
  region():{x:number;y:number;w:number;h:number}|null;
  draw():void;
 };
 controlTower?:ControlTowerHandle;
 setSheet(name:string|null):void;
 setPop(which:'menu'|null):void;
 setSearch(open:boolean):void;
 setPlan(open:boolean):void;
 select(id:string|null):void;
 endPresent():void;
 seek(next:number):void;
 setSpeed(next:number):void;
 setPlaying(next:boolean):void;
 isPlaying():boolean;
 fly(target:XYZ,span:number,dir?:XYZ):void;
 stopCamera():void;
 overview():{target:XYZ;span:number};
 layoutPanels():void;
 isReducedMotion():boolean;
 isReady():boolean;
};

export type FilmBoot={
 readonly active:boolean;
 readonly initialBeat:number;
 readonly hasExplicitBeat:boolean;
 readonly startTime_s:number;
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
  heroVehicle:string;
  startTime_s:number;
  usingPerspective:boolean;
  autoplay:boolean;
 };
 dispose():void;
};

const clampBeat=(n:number)=>Math.max(0,Math.min(FILM_BEAT_COUNT-1,Math.trunc(n)));
const easeInOutCubic=(x:number)=>x<.5?4*x*x*x:1-Math.pow(-2*x+2,3)/2;
const yawElev=(d:XYZ)=>{
 const len=Math.hypot(d[0],d[1],d[2])||1;
 return [Math.atan2(d[0],d[2]),Math.asin(Math.max(-1,Math.min(1,d[1]/len)))] as const;
};
const dirFromYawElev=(yaw:number,elev:number):XYZ=>[
 Math.cos(elev)*Math.sin(yaw),
 Math.sin(elev),
 Math.cos(elev)*Math.cos(yaw),
];

function startTimeForBeat(beat:number,explicit:boolean):number{
 if(!explicit||beat===0)return FILM_START_TIME_S;
 if(beat===1||beat===2)return 85.5;
 if(beat===3)return 88;
 return 96.5;
}

/** Called synchronously before 3D load so ?film=1&beat=0 never flashes UI on first paint. */
export function readFilmBoot(app:HTMLElement):FilmBoot{
 const q=new URL(location.href).searchParams;
 if(q.get('film')!=='1')return {active:false,initialBeat:0,hasExplicitBeat:false,startTime_s:FILM_START_TIME_S};
 const raw=q.get('beat');
 const hasExplicitBeat=raw!==null&&raw.trim()!==''&&Number.isFinite(Number(raw));
 const initialBeat=hasExplicitBeat?clampBeat(Number(raw)):0;
 const ui=initialBeat<2?'hidden':'visible';
 app.dataset.film='1';
 document.body.dataset.film='1';
 app.dataset.filmBeat=String(initialBeat);
 app.dataset.filmUi=ui;
 document.body.dataset.filmUi=ui;
 app.dataset.filmInstant='true';
 document.body.dataset.filmInstant='true';
 return {active:true,initialBeat,hasExplicitBeat,startTime_s:startTimeForBeat(initialBeat,hasExplicitBeat)};
}

export function createFilmController(ctx:FilmContext,boot:FilmBoot):FilmHandle{
 const perspCam=new THREE.PerspectiveCamera(HERO_FOV_DEG,16/9,0.2,600);
 let beat=boot.initialBeat;
 let uiVisible=boot.initialBeat>=2;
 let autoplay=!boot.hasExplicitBeat&&boot.initialBeat===0;
 let usingPerspective=false;
 let disposed=false;
 let raf=0;
 let beatTimer=0;
 let beatStartedAt=0;

 type CraneStart={
  target:XYZ;
  yaw:number;
  elev:number;
  visibleHeight:number;
  fov:number;
 };
 let craneStart:CraneStart|null=null;
 let lastHero:ReturnType<typeof computeHeroCamera>|null=null;

 function clearTimers(){
  if(raf){cancelAnimationFrame(raf);raf=0;}
  if(beatTimer){clearTimeout(beatTimer);beatTimer=0;}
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
  uiVisible=visible;
  const val=visible?'visible':'hidden';
  if(instant)setInstant(true);
  ctx.app.dataset.filmUi=val;
  document.body.dataset.filmUi=val;
  ctx.twin.setFilmFullBleed(!visible);
  ctx.layoutPanels();
  if(instant)requestAnimationFrame(()=>requestAnimationFrame(()=>{if(!disposed)setInstant(false);}));
 }

 function warehouseASpan(dir:XYZ):number{
  const w=Math.max(1,ctx.host.clientWidth);
  const h=Math.max(1,ctx.host.clientHeight);
  const r=ctx.twin.region()??{w,h};
  const aspect=Math.max(0.5,r.w/Math.max(1,r.h));
  const [,elev]=yawElev(dir);
  const projectedDepth=72*Math.sin(elev)+6.5*Math.cos(elev);
  // Fit 144 m width and 72 m depth comfortably with breathing margin.
  return Math.max(158,(projectedDepth+16)*aspect);
 }

 /**
  * Frames both stacked warehouses (A + aisle + B) completely inside the free area
  * bounded by the active left/right panels (from twin.region()), top nav and bottom dock.
  * Compensates target Z for vertical asymmetry between top nav and bottom dock so neither
  * warehouse clips into UI chrome.
  */
 function stackedOverviewFrame(dir:XYZ):{target:XYZ;span:number}{
  const W=Math.max(1,ctx.host.clientWidth);
  const H=Math.max(1,ctx.host.clientHeight);
  const r=ctx.twin.region()??{x:14,y:14,w:Math.max(240,W-28),h:Math.max(160,H-28)};

  // Measure resting (untransformed) chrome bounds so in-flight CSS reveal transitions do not skew framing.
  const nav=ctx.app.querySelector<HTMLElement>('.tw-motion-nav');
  const tl=ctx.app.querySelector<HTMLElement>('.tw-tl');
  const dock=ctx.app.querySelector<HTMLElement>('.tw-dock');
  const topChrome=Math.max(
   r.y,
   nav&&nav.offsetHeight>0?nav.offsetTop+nav.offsetHeight:0,
   tl&&tl.offsetHeight>0?tl.offsetTop+tl.offsetHeight:0,
   62,
  );
  const botChrome=Math.min(
   r.y+r.h,
   dock&&dock.offsetTop>0?dock.offsetTop:H-76,
  );

  const padX=16;
  const padTop=20;
  const padBot=18;
  const freeW=Math.max(160,r.w-2*padX);
  const freeTop=topChrome+padTop;
  const freeBot=Math.max(freeTop+120,botChrome-padBot);
  const freeH=freeBot-freeTop;
  const freeCy=(freeTop+freeBot)/2;
  const regionCy=r.y+r.h/2;

  // World footprint of A (z: 0..72) + aisle + B (z: SIDE_SHIFT[2]..SIDE_SHIFT[2]+72),
  // including side trucks/docks (x: -6..150) and north/south docked trucks (z: -5..161), wall height 6.5 m.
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

  // Shift target Z so the projected vertical midpoint of A+B lands directly on freeCy.
  const zMid=(zMin+zMax)/2;
  const dyPx=freeCy-regionCy;
  const targetZ=zMid-((yMax/2-ty)*cosE+dyPx/pxPerM)/sinE;
  const targetX=(xMin+xMax)/2;
  return {target:[targetX,ty,targetZ],span};
 }

 function heroPose():FilmVehiclePose{
  return ctx.twin.vehiclePose(FILM_HERO_VEHICLE_ID,'A')??{
   x:73.7,y:0,z:52,yaw:Math.PI,moving:true,loaded:true,waiting:false,phase:'to-slot',
  };
 }

 /** Low 3/4 front tracking shot framing the 2.1 m tall native forklift at ~45% frame height. */
 function computeHeroCamera(now:number){
  const p=heroPose();
  const elapsed=Math.max(0,Math.min(1,(now-beatStartedAt)/BEAT0_DURATION_MS));
  const drift=ctx.isReducedMotion()?0:elapsed;
  const fwdX=Math.sin(p.yaw),fwdZ=Math.cos(p.yaw);
  // Lateral vector into the open centre of the 8.2 m central spine (x = 73.7 -> ~71.5).
  const rightX=Math.cos(p.yaw),rightZ=-Math.sin(p.yaw);
  const sideOffset=2.65-0.45*drift; // stays centered inside the aisle (zero rack clipping)
  const frontDist=6.75-0.25*drift;
  const camY=1.44+0.14*drift;
  const target:XYZ=[p.x,1.04,p.z];
  const camPos:XYZ=[
   p.x+fwdX*frontDist+rightX*sideOffset,
   camY,
   p.z+fwdZ*frontDist+rightZ*sideOffset,
  ];
  const dx=camPos[0]-target[0],dy=camPos[1]-target[1],dz=camPos[2]-target[2];
  const dist=Math.hypot(dx,dy,dz);
  const dir:XYZ=[dx/dist,dy/dist,dz/dist];
  const [yaw,elev]=yawElev(dir);
  const visibleHeight=2*dist*Math.tan(HERO_FOV_DEG*Math.PI/360);
  return {p,target,camPos,dist,yaw,elev,visibleHeight};
 }

 function applyPerspective(camPos:XYZ,target:XYZ,fov:number,dist:number){
  perspCam.fov=fov;
  perspCam.near=Math.max(0.2,dist-450);
  perspCam.far=dist+450;
  perspCam.position.set(camPos[0],camPos[1],camPos[2]);
  perspCam.lookAt(target[0],target[1],target[2]);
  perspCam.updateMatrixWorld();
  usingPerspective=true;
  ctx.twin.setFilmCamera(perspCam);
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

 function tickHero(now:number){
  raf=0;
  if(disposed||beat!==0)return;
  const h=computeHeroCamera(now);
  lastHero=h;
  // Keep directional key shadow frustum locked onto the hero forklift.
  ctx.scene.frameAt(h.target,22,[0,1,0]);
  applyPerspective(h.camPos,h.target,HERO_FOV_DEG,h.dist);
  ctx.twin.setFilmRing(null,0);
  ctx.twin.draw();
  if(autoplay&&now-beatStartedAt>=BEAT0_DURATION_MS){
   goBeat(1,{fromAutoplay:true});
   return;
  }
  raf=requestAnimationFrame(tickHero);
 }

 function tickCrane(now:number){
  raf=0;
  if(disposed||beat!==1||!craneStart)return;
  const u=Math.max(0,Math.min(1,(now-beatStartedAt)/BEAT1_DURATION_MS));
  const e=easeInOutCubic(u);
  // Lift elevation slightly ahead of yaw swing so the camera clears 6.5 m racks before orbiting.
  const elevEase=1-Math.pow(1-u,2.2);
  const p=heroPose();
  const [endYaw,endElev]=yawElev(CRANE_DIR);
  const yawDelta=Math.atan2(Math.sin(endYaw-craneStart.yaw),Math.cos(endYaw-craneStart.yaw));
  const yaw=craneStart.yaw+yawDelta*e;
  const elev=craneStart.elev+(endElev-craneStart.elev)*elevEase;
  const endSpan=warehouseASpan(CRANE_DIR);
  const r=ctx.twin.region()??{w:Math.max(1,ctx.host.clientWidth),h:Math.max(1,ctx.host.clientHeight)};
  const aspect=Math.max(0.5,r.w/Math.max(1,r.h));
  const endVisibleHeight=endSpan/aspect;

  const target:XYZ=[
   p.x+(WH_A_TARGET[0]-p.x)*e,
   1.06+(WH_A_TARGET[1]-1.06)*e,
   p.z+(WH_A_TARGET[2]-p.z)*e,
  ];
  const visibleHeight=Math.exp(Math.log(craneStart.visibleHeight)+(Math.log(endVisibleHeight)-Math.log(craneStart.visibleHeight))*e);
  const fov=Math.exp(Math.log(craneStart.fov)+(Math.log(BLEND_END_FOV_DEG)-Math.log(craneStart.fov))*e);
  const dist=visibleHeight/(2*Math.tan(fov*Math.PI/360));
  const dir=dirFromYawElev(yaw,elev);
  const camPos:XYZ=[
   target[0]+dir[0]*dist,
   target[1]+dir[1]*dist,
   target[2]+dir[2]*dist,
  ];
  const ringAlpha=Math.max(0,Math.min(1,(u-0.2)/0.6));
  ctx.twin.setFilmRing([p.x,0,p.z],ringAlpha);

  if(u<1){
   applyPerspective(camPos,target,fov,dist);
   ctx.twin.draw();
   raf=requestAnimationFrame(tickCrane);
   return;
  }

  // Seamless hand-off from PerspectiveCamera (fov 2 deg) to OrthographicCamera at identical framing.
  disablePerspective();
  ctx.scene.frameAt(WH_A_TARGET,endSpan,CRANE_DIR);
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
  if(!options?.fromAutoplay)autoplay=false;
  clearTimers();
  beat=next;
  beatStartedAt=performance.now();
  ctx.app.dataset.filmBeat=String(beat);
  delete ctx.app.dataset.filmFocus;

  ctx.endPresent();
  ctx.setPop(null);
  ctx.setSearch(false);
  ctx.setPlan(false);
  ctx.select(null);
  ctx.twin.setHeroVehicle(FILM_HERO_VEHICLE_ID,'A');

  if(beat===0){
   ctx.setSheet(null);
   ctx.controlTower?.setOpen(false);
   applyUiState(false,instant);
   if(!heroPose().moving)ctx.seek(FILM_START_TIME_S);
   const h=computeHeroCamera(beatStartedAt);
   lastHero=h;
   ctx.scene.frameAt(h.target,22,[0,1,0]);
   applyPerspective(h.camPos,h.target,HERO_FOV_DEG,h.dist);
   ctx.twin.setFilmRing(null,0);
   ctx.twin.draw();
   raf=requestAnimationFrame(tickHero);
   return;
  }

  if(beat===1){
   ctx.setSheet(null);
   ctx.controlTower?.setOpen(false);
   applyUiState(false,instant);
   const endSpan=warehouseASpan(CRANE_DIR);
   if(instant||ctx.isReducedMotion()){
    disablePerspective();
    const p=heroPose();
    ctx.scene.frameAt(WH_A_TARGET,endSpan,CRANE_DIR);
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
   craneStart={target:h.target,yaw:h.yaw,elev:h.elev,visibleHeight:h.visibleHeight,fov:HERO_FOV_DEG};
   raf=requestAnimationFrame(tickCrane);
   return;
  }

  // Beats 2..5 use the standard OrthographicCamera with real twin UI revealed.
  disablePerspective();

  if(beat===2){
   ctx.controlTower?.setCopy('A');
   ctx.controlTower?.setOpen(true);
   ctx.setSheet('now');
   applyUiState(true,instant);
   const p=heroPose();
   ctx.twin.setFilmRing([p.x,0,p.z],1);
   const f=stackedOverviewFrame(CRANE_DIR);
   cutOrFly(f.target,f.span,CRANE_DIR,instant);
   if(autoplay){
    beatTimer=window.setTimeout(()=>{autoplay=false;},BEAT2_REVEAL_MS);
   }
   raf=requestAnimationFrame(tickRingTrack);
   return;
  }

  if(beat===3){
   ctx.app.dataset.filmFocus='control-tower';
   ctx.setSheet(null);
   ctx.controlTower?.setCopy('A');
   ctx.controlTower?.setOpen(true);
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
   // Frame the live forklift together with the adjacent busy transfer/packing workers.
   const zoneTarget:XYZ=[p.x+1.5,1.0,Math.max(12,Math.min(p.z-3,24))];
   ctx.twin.setFilmRing([p.x,0,p.z],0.55);
   cutOrFly(zoneTarget,34,BUSY_ZONE_DIR,instant);
   raf=requestAnimationFrame(tickRingTrack);
   return;
  }

  // Beat 5: back to full A/B comparison overview framed cleanly inside free chrome bounds.
  ctx.setSheet(null);
  ctx.controlTower?.setOpen(false);
  applyUiState(true,instant);
  ctx.twin.setFilmRing(null,0);
  const f=stackedOverviewFrame(HOME_DIR);
  cutOrFly(f.target,f.span,HOME_DIR,instant);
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
  ctx.seek(FILM_START_TIME_S);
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
 ctx.setSpeed(1);
 ctx.seek(boot.startTime_s);
 ctx.setPlaying(true);
 goBeat(boot.initialBeat,{instant:true,fromAutoplay:autoplay});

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
   heroVehicle:FILM_HERO_VEHICLE_ID,
   startTime_s:boot.startTime_s,
   usingPerspective,
   autoplay,
  }),
  dispose(){
   if(disposed)return;
   disposed=true;
   clearTimers();
   document.removeEventListener('keydown',onKeyDown,true);
   disablePerspective();
   ctx.twin.setFilmFullBleed(false);
   ctx.twin.setFilmRing(null,0);
   ctx.twin.setHeroVehicle(null);
  },
 };
}
