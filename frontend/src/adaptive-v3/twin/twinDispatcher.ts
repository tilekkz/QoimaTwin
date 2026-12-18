import type {WarehouseBundle,XYZ} from '../warehouseTypes';
import {ATMO_ZONES,type Variant} from './twinScenario';
import type {TwinShiftGenerator} from './twinShift';
import {SHIFT_DURATION_S,SHIFT_PROBLEMS} from './twinShiftProblems';
import {ROBOT_EVENTS,ROBOT_KIND_LABEL,type AssignmentDecision} from './twinRobots';

/**
 * Dispatcher (M3): deterministic rules over the measured shift model.
 *
 * Integrity boundary: the forecast pass (`buildDispatcherTimeline`) reads only what the model
 * exposes second by second — buffer occupancy, late orders, worker and vehicle phases — and
 * only for times ≤ the moment of the decision. The authored incident list is read in exactly
 * one place, `evaluateForecasts`, which scores the warnings against copy A's red zones.
 */

export type DispatchWhy={inputs:{label:string;value:number|string;unit?:string;source:string}[];rule:string;result:string};
export type DispatchRule={id:string;title:string;metric:string;threshold:number;unit:string;window_s:number;horizon_s:number;text:string};
export type DispatchStatus='active'|'confirmed'|'prevented'|'expired';
export type DispatchAlert={id:string;rule_id:string;zone_id:string;at_s:number;predicted_at_s:number|null;status:DispatchStatus;
  /** When the final status became known (observation or end of horizon); before that it reads as active. */
  settled_s:number|null;title:string;text:string;why:DispatchWhy;
  /** Every zone the warning covers; `zone_id` is the one the camera flies to. */
  zone_ids?:string[]};
export type DispatchRecommendation={id:string;at_s:number;zone_id:string;text:string;applied:boolean;outcome:string|null;why:DispatchWhy};
export type DispatchAssignment={task_id:string;at_s:number;robot_id:string;kind:'amr'|'agv';action:string;
  candidates:{robot_id:string;eta_s:number|null;outcome:string}[];why:DispatchWhy};
export type DispatchEvaluation={problems:{problem_id:string;zone_id:string;title:string;red_at_s:number;warned_at_s:number|null;lead_s:number|null;reason:string|null}[]};
export type DispatcherBlock={copy:'A'|'C';mode:'advisory'|'automatic';rules:DispatchRule[];alerts:DispatchAlert[];
  recommendations:DispatchRecommendation[];assignments:DispatchAssignment[];evaluation:DispatchEvaluation|null;
  source_kind:'visual_fixture';engine_operation:false};

const BUFFER_FULL=.9,BUFFER_WINDOW_S=10,BUFFER_HORIZON_S=180;
const LATE_SLOPE=.1,LATE_WINDOW_S=60;
const PACK_HELP_WINDOW_S=10;
export const DISPATCH_RULES:readonly DispatchRule[]=[
 {id:'inbound-buffer-full',title:'Полный входной буфер',metric:'Заполнение буфера приёмки',threshold:BUFFER_FULL*100,unit:'%',window_s:BUFFER_WINDOW_S,horizon_s:BUFFER_HORIZON_S,
  text:`Если буфер приёмки заполнен на ${BUFFER_FULL*100}% и больше дольше ${BUFFER_WINDOW_S} с, погрузчик этих ворот не сможет взять или сдать паллету: в его зоне ожидается перекрытие проезда в ближайшие ${BUFFER_HORIZON_S/60} мин.`},
 {id:'late-orders-growth',title:'Рост просрочки',metric:'Скорость роста просроченных заказов',threshold:LATE_SLOPE,unit:'заказ/с',window_s:LATE_WINDOW_S,horizon_s:0,
  text:`Если число просроченных заказов растёт быстрее ${LATE_SLOPE} в секунду (${LATE_SLOPE*60} в минуту) на окне ${LATE_WINDOW_S} с, буферы отгрузки начнут опаздывать к рейсам. Предупреждение держится, пока рост не замедлится на целое окно.`},
 {id:'packing-help',title:'Упаковщики ждут помощь',metric:'Упаковщики в ожидании помощи',threshold:1,unit:'чел.',window_s:PACK_HELP_WINDOW_S,horizon_s:0,
  text:`Если хотя бы один упаковщик ждёт помощи дольше ${PACK_HELP_WINDOW_S} с, перевести на упаковку столько же комплектовщиков из спокойной зоны отбора, где их больше всего.`},
];
const ruleById=new Map(DISPATCH_RULES.map(r=>[r.id,r]));

type Port={port_id:string;direction:string;service_node_world_pos:XYZ;finite_buffer_capacity:{allocations:{zone_id:string}[]}};
// Same zone names as the rest of the twin; a few staging buffers are not in that list.
const ZONE_RU:Record<string,string>={STAGE_IN_N_E:'Приёмка северо-восток',STAGE_OUT_E_B2B:'Отгрузка B2B',...Object.fromEntries(ATMO_ZONES.map(z=>[z.id,z.label]))};
export const dispatchZoneLabel=(id:string)=>ZONE_RU[id]??id;
const mmss=(s:number)=>{const v=Math.max(0,Math.round(s));return `${String(Math.floor(v/60)).padStart(2,'0')}:${String(v%60).padStart(2,'0')}`;};
const flat=(a:XYZ,b:XYZ)=>Math.hypot(a[0]-b[0],a[2]-b[2]);
const round=(v:number,d=2)=>Math.round(v*10**d)/10**d;
/** Russian decimal comma for numbers inside sentences. */
const ru=(v:number)=>String(v).replace('.',',');

/** Least-squares slope of y over the last `window`+1 samples ending at index i (1 sample = 1 s). */
export function trailingSlope(y:ArrayLike<number>,i:number,window:number){
 const n=Math.min(window,i)+1;if(n<2)return 0;let sx=0,sy=0,sxy=0,sxx=0;
 for(let k=0;k<n;k++){const v=y[i-n+1+k];sx+=k;sy+=v;sxy+=k*v;sxx+=k*k;}
 return (n*sxy-sx*sy)/(n*sxx-sx*sx);
}

/** Every decision for one variant, computed causally second by second. Yields between chunks
 * so the page can build it in idle time. */
export function* buildDispatcherTimeline(bundle:WarehouseBundle,shift:TwinShiftGenerator,variant:Variant){
 const ports=bundle.layout.data.ports as Port[],N=Math.floor(SHIFT_DURATION_S)+1;
 const zonesOf=(dir:string)=>[...new Set(ports.filter(p=>p.direction===dir).flatMap(p=>p.finite_buffer_capacity.allocations.map(a=>a.zone_id)))];
 // Which forklift serves which gate: its route starts at that gate's service node.
 const gateOf=(points:XYZ[])=>ports.find(p=>flat(p.service_node_world_pos,points[0])<1)??null;
 const forklifts=shift.fleet.map((f,vehicle)=>({id:f.id,vehicle,zone:f.zone,gate:gateOf(f.paths[variant].points),actor:shift.actors.find(a=>a.id===f.actor)!}));
 const stagingZone=(id:string)=>id.slice('DEMO-STAGE-'.length,id.lastIndexOf('-'));
 const capacity=new Map<string,number>();
 for(const s of shift.sample(variant,0).staging){const z=stagingZone(s.id);capacity.set(z,(capacity.get(z)??0)+1);}
 const inZones=zonesOf('inbound').filter(z=>capacity.has(z)),outZones=zonesOf('outbound').filter(z=>capacity.has(z));
 const outCapacity=outZones.reduce((n,z)=>n+capacity.get(z)!,0);

 const late=new Float32Array(N),blocked=forklifts.map(()=>new Uint8Array(N));
 const alerts:DispatchAlert[]=[],recommendations:DispatchRecommendation[]=[];
 const bufferSince=new Map<string,number>(),bufferOpen=new Set<string>();let lateOpen:DispatchAlert|null=null;
 let lateCalm=-1,helpSince=-1,helpOpen=false;

 for(let t=0;t<N;t++){
  yield;
  const f=shift.sample(variant,t);
  late[t]=f.summary.late_orders;
  const counts=new Map<string,number>();for(const s of f.staging)if(s.visible){const z=stagingZone(s.id);counts.set(z,(counts.get(z)??0)+1);}
  const occupancy=(z:string)=>(counts.get(z)??0)/(capacity.get(z)??1);
  let help=0;for(const w of f.workers)if(w.role==='packer'&&w.phase==='needs-help')help++;
  // Observed blockage is the model's own 'blocked' phase, not an ordinary stop at a rack.
  forklifts.forEach((k,i)=>{blocked[i][t]=f.vehicles[k.vehicle]?.phase==='blocked'?1:0;});

  // Rule 1 · full inbound buffer → the forklift of that gate will block its aisle.
  for(const z of inZones){
   const occ=occupancy(z);
   if(occ<BUFFER_FULL){bufferSince.delete(z);bufferOpen.delete(z);continue;}
   if(!bufferSince.has(z))bufferSince.set(z,t);
   if(t-bufferSince.get(z)!<BUFFER_WINDOW_S||bufferOpen.has(z))continue;
   bufferOpen.add(z);
   for(const k of forklifts.filter(k=>k.gate?.finite_buffer_capacity.allocations.some(a=>a.zone_id===z))){
    const next=k.actor.jobs[variant].find(j=>j.start>=t)??null,predicted=next?round(next.start,1):null;
    alerts.push({id:`${variant}:buffer:${z}:${k.id}:${t}`,rule_id:'inbound-buffer-full',zone_id:k.zone,at_s:t,predicted_at_s:predicted,status:'active',settled_s:null,
     title:`${k.id} упрётся в полный буфер`,text:`Буфер «${dispatchZoneLabel(z)}» заполнен; следующий рейс ${k.id} ${predicted===null?'не запланирован':'в '+mmss(predicted)}. Ожидается перекрытие проезда в зоне «${dispatchZoneLabel(k.zone)}».`,
     why:{inputs:[
      {label:'Заполнение буфера',value:Math.round(occ*100),unit:'%',source:`shift.sample('${variant}',t).staging · ${z}`},
      {label:'Мест в буфере',value:capacity.get(z)!,source:`staging cells · ${z}`},
      {label:'Заполнен с',value:mmss(bufferSince.get(z)!),source:'тот же ряд по секундам'},
      {label:'Погрузчик ворот',value:`${k.id} (${k.gate!.port_id})`,source:'маршрут погрузчика начинается у этих ворот'},
      {label:'Следующий рейс',value:predicted===null?'—':mmss(predicted),source:`shift.actors[${k.actor.id}].jobs.${variant}`},
     ],rule:ruleById.get('inbound-buffer-full')!.text,result:`Предупреждение в ${mmss(t)} для зоны «${dispatchZoneLabel(k.zone)}».`}});
    // Recommendation: the nearest forklift that is not standing frees space in this buffer.
    const gate=k.gate!.service_node_world_pos,helper=forklifts.filter(o=>o!==k&&!f.vehicles[o.vehicle].waiting)
     .map(o=>({o,d:flat([f.vehicles[o.vehicle].x,0,f.vehicles[o.vehicle].z],gate)})).sort((a,b)=>a.d-b.d||a.o.id.localeCompare(b.o.id))[0];
    if(helper)recommendations.push({id:`${variant}:rec:buffer:${z}:${k.id}:${t}`,at_s:t,zone_id:z,applied:false,outcome:null,
     text:`Отправить ${helper.o.id} освободить буфер «${dispatchZoneLabel(z)}» (${Math.round(helper.d)} м до ворот), чтобы ${k.id} не встал.`,
     why:{inputs:[
      {label:'Заполнение буфера',value:Math.round(occ*100),unit:'%',source:`staging · ${z}`},
      {label:'Ближайший не стоящий погрузчик',value:helper.o.id,source:`shift.sample('${variant}',t).vehicles`},
      {label:'Расстояние до ворот',value:Math.round(helper.d),unit:'м',source:'по прямой до точки обслуживания ворот'},
     ],rule:'Из погрузчиков, которые сейчас не стоят, выбрать ближайший к воротам полного буфера.',result:`${helper.o.id} → ${k.gate!.port_id}.`}});
   }
  }

  // Rule 2 · late orders grow faster than the threshold → outbound buffers will miss trucks.
  const lateSlope=trailingSlope(late,t,LATE_WINDOW_S);
  if(t>=LATE_WINDOW_S&&lateSlope>=LATE_SLOPE){
   lateCalm=-1;
   if(!lateOpen){
    const predicted=round(t+Math.max(0,outCapacity-late[t])/lateSlope,1);
    // The camera goes to the fullest outbound buffer right now (ties: layout order).
    const focus=[...outZones].sort((a,b)=>occupancy(b)-occupancy(a))[0];
    lateOpen={id:`${variant}:late:${t}`,rule_id:'late-orders-growth',zone_id:focus,zone_ids:[...outZones],at_s:t,predicted_at_s:predicted,status:'active',settled_s:null,
     title:'Отгрузка не успеет к рейсам',text:`Просрочка растёт на ${ru(round(lateSlope*60,1))} заказа в минуту; при таком темпе её объём превысит ${outCapacity} мест во всех буферах отгрузки к ${mmss(predicted)}.`,
     why:{inputs:[
      {label:'Просрочено сейчас',value:late[t],unit:'заказ.',source:`shift.sample('${variant}',t).summary.late_orders`},
      {label:'Рост за последние 60 с',value:round(lateSlope*60,1),unit:'заказ/мин',source:'наклон по МНК, окно 60 с'},
      {label:'Мест в буферах отгрузки',value:outCapacity,source:'staging cells · STAGE_OUT_*'},
     ],rule:ruleById.get('late-orders-growth')!.text,result:`Предупреждение в ${mmss(t)}; рубеж ${outCapacity} просроченных — около ${mmss(predicted)}.`}};
    alerts.push(lateOpen);
   }
  }else if(lateOpen){
   if(lateCalm<0)lateCalm=t;
   if(t-lateCalm>=LATE_WINDOW_S){if(lateOpen.status==='active'){lateOpen.status='expired';lateOpen.settled_s=t;}lateOpen=null;}
  }
  // A trend warning is confirmed when an outbound buffer is actually observed full; it keeps
  // standing (no duplicate) until the growth calms down.
  if(lateOpen?.status==='active'&&outZones.some(z=>occupancy(z)>=BUFFER_FULL)){lateOpen.status='confirmed';lateOpen.settled_s=t;}

  // Rule 3 · packers waiting for help → move free pickers to packing.
  if(help>=1){if(helpSince<0)helpSince=t;}else{helpSince=-1;helpOpen=false;}
  if(helpSince>=0&&t-helpSince>=PACK_HELP_WINDOW_S&&!helpOpen){
   helpOpen=true;
   // Take people from the picking zone that is calm now (no picker stuck in an incident) and has the most pickers.
   const pickers=new Map<string,number>(),troubled=new Set<string>();
   for(const w of f.workers)if(w.role==='picker'){pickers.set(w.zone,(pickers.get(w.zone)??0)+1);if(w.phase==='wait-replenishment')troubled.add(w.zone);}
   const [fromZone,count]=[...pickers].filter(([z])=>!troubled.has(z)).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))[0]??[null,0],move=Math.min(help,count);
   recommendations.push({id:`${variant}:rec:packing:${t}`,at_s:t,zone_id:'PACKING_LIGHT_LINE',applied:false,outcome:null,
    text:move>0?`Перевести ${move} чел. с отбора (${dispatchZoneLabel(fromZone!)}) на упаковку.`:'Упаковщики ждут помощь, но свободных комплектовщиков сейчас нет.',
    why:{inputs:[
     {label:'Упаковщиков ждут помощь',value:help,unit:'чел.',source:`shift.sample('${variant}',t).workers · phase=needs-help`},
     {label:'Ждут с',value:mmss(helpSince),source:'тот же ряд по секундам'},
     {label:'Комплектовщиков в спокойной зоне',value:count,unit:'чел.',source:`workers · role=picker${fromZone?' · '+fromZone:''}, без фазы wait-replenishment`},
    ],rule:ruleById.get('packing-help')!.text,result:move>0?`${move} чел.: ${dispatchZoneLabel(fromZone!)} → упаковка.`:'Перевод невозможен.'}});
  }
 }
 // Event warnings settle by observation: the forklift is seen stopping within the horizon (confirmed) or not (expired).
 for(const a of alerts)if(a.rule_id==='inbound-buffer-full'){
  const i=forklifts.findIndex(k=>a.id.includes(`:${k.id}:`)),end=Math.min(N-1,a.at_s+BUFFER_HORIZON_S);
  let seen=-1;for(let t=a.at_s+1;t<=end&&seen<0;t++)if(blocked[i][t]===1&&blocked[i][t-1]===0)seen=t;
  a.status=seen>=0?'confirmed':'expired';a.settled_s=seen>=0?seen:end;
 }
 return {variant,alerts,recommendations};
}
export type DispatcherTimeline={variant:Variant;alerts:DispatchAlert[];recommendations:DispatchRecommendation[]};
export function createDispatcherTimeline(bundle:WarehouseBundle,shift:TwinShiftGenerator,variant:Variant):DispatcherTimeline{
 const steps=buildDispatcherTimeline(bundle,shift,variant);for(;;){const n=steps.next();if(n.done)return n.value;}
}

/** Scores the warnings against copy A's authored red zones. Prediction code never reads these. */
export function evaluateForecasts(alerts:readonly DispatchAlert[]):DispatchEvaluation{
 const UNPREDICTABLE:Record<string,string>={
  'late-inbound':'Начинается в первую секунду смены: до неё у модели нет данных.',
  'gate-queue':'Начинается на 20-й секунде смены: окна наблюдения не хватает.',
  'belt-jam':'Внезапная остановка ленты: износ и поломки в модели не моделируются.',
  'pick-overload':'Срочная волна заказов задана сценарием; до неё в модели нет сигнала.',
  'packing-crew':'Нехватка людей задана сценарием; до начала в модели нет сигнала.',
  'replenishment':'Запасы ячеек в модели не расходуются — истощение предсказать не по чему.',
  'oversize':'Габарит груза в модели не хранится до подачи к стеллажу.',
 };
 // A warning counts for a red zone only if it named that zone before the red onset and was still
 // standing: an event warning within its horizon, a trend warning not yet expired.
 const standing=(a:DispatchAlert,at:number)=>a.rule_id==='inbound-buffer-full'?at<=a.at_s+BUFFER_HORIZON_S:!(a.status==='expired'&&a.settled_s!==null&&a.settled_s<=at);
 return {problems:SHIFT_PROBLEMS.map(p=>{
  const hit=alerts.filter(a=>(a.zone_ids??[a.zone_id]).includes(p.zone)&&a.at_s<p.start&&standing(a,p.start)).sort((a,b)=>a.at_s-b.at_s)[0]??null;
  return {problem_id:p.id,zone_id:p.zone,title:p.title,red_at_s:p.start,warned_at_s:hit?hit.at_s:null,lead_s:hit?round(p.start-hit.at_s,1):null,
   reason:hit?null:UNPREDICTABLE[p.id]??'В модели нет измеримого предвестника.'};
 })};
}

const visible=(a:DispatchAlert,t:number):DispatchAlert=>({...a,status:a.settled_s!==null&&a.settled_s<=t?a.status:'active'});

/** What the page shows at time t: only decisions already made by then, with statuses known by then. */
export function dispatcherBlockA(timeline:DispatcherTimeline,evaluation:DispatchEvaluation,t:number):DispatcherBlock{
 return {copy:'A',mode:'advisory',rules:[...DISPATCH_RULES],alerts:timeline.alerts.filter(a=>a.at_s<=t).map(a=>visible(a,t)),
  recommendations:timeline.recommendations.filter(r=>r.at_s<=t),assignments:[],evaluation,source_kind:'visual_fixture',engine_operation:false};
}

const RESPONSE_RU:Record<string,string>={'belt-jam':'Затор конвейера','pick-overload':'Перегрузка отбора','forklift-block':'Перекрытие проезда погрузчиком'};
export function dispatcherBlockC(timeline:DispatcherTimeline,decisions:readonly AssignmentDecision[],t:number):DispatcherBlock{
 // Decisions are logged in dispatch order; departures are not monotone, so order by departure here.
 const recent=decisions.filter(d=>d.at_s<=t).sort((a,b)=>a.at_s-b.at_s||a.task_id.localeCompare(b.task_id)).slice(-8).reverse();
 return {copy:'C',mode:'automatic',rules:[...DISPATCH_RULES],alerts:timeline.alerts.filter(a=>a.at_s<=t).map(a=>visible(a,t)),
  recommendations:ROBOT_EVENTS.filter(e=>e.at_s<=t).map(e=>({id:`C:rec:${e.kind}:${e.at_s}`,at_s:e.at_s,zone_id:e.zone_id,applied:true,text:e.action,
   outcome:e.resolved_at_s<=t?`Закрыто за ${round(e.resolved_at_s-e.at_s,0)} с`:'Выполняется',
   why:{inputs:[
    {label:'Событие',value:RESPONSE_RU[e.kind]??e.kind,source:'robots.robot_events'},
    {label:'Начало',value:mmss(e.at_s),source:'robot_events · at_s'},
    {label:'Окно реакции',value:round(e.resolved_at_s-e.at_s,0),unit:'с',source:'ROBOT_EVENTS · постановочное допущение модели C'},
   ],rule:'В модели C на этот инцидент задана реакция системы (демонстрационное допущение, а не измерение реального склада).',result:`${e.action}.`}})),
  assignments:recent.map(d=>{
   const chosen=d.candidates.find(c=>c.outcome==='chosen')!,tried=d.candidates.filter(c=>c.outcome!=='not-tried');
   const runner=tried.find(c=>c.outcome!=='chosen')??null,conflicts=tried.filter(c=>c.outcome==='path-conflict').length;
   return {task_id:d.task_id,at_s:d.at_s,robot_id:d.robot_id,kind:d.kind,action:d.action,
    // Up to six checked candidates in ETA order; the winner is always among them even if it ranked lower.
    candidates:(tried.indexOf(chosen)<6?tried.slice(0,6):[...tried.slice(0,5),chosen]).map(c=>({robot_id:c.robot_id,eta_s:c.eta_s,outcome:c.outcome})),
    why:{inputs:[
     {label:'Задание выпущено',value:mmss(d.release_s),source:'shift.actors[*].jobs.B · release'},
     {label:'Проверено кандидатов',value:tried.length,unit:`из ${d.candidates.length}`,source:'robots.decisions[*].candidates'},
     {label:`Оценка ${d.robot_id}`,value:mmss(chosen.eta_s),source:'свободен + путь док → отбор → упаковка / скорость'},
     ...(runner?[{label:`Оценка ${runner.robot_id}`,value:mmss(runner.eta_s),source:'следующий проверенный кандидат'}]:[]),
     {label:'Отклонено из-за пересечения маршрута',value:conflicts,source:'резервирование клеток пола по времени'},
    ],rule:`Жадное назначение: ${ROBOT_KIND_LABEL[d.kind]} сортируются по оценке времени; первые ${d.kind==='amr'?10:8} проверяются на сетке резервирования проходов; выигрывает маршрут без пересечений, который заканчивается раньше.`,
    result:`${d.robot_id} выезжает в ${mmss(d.at_s)}, завершит в ${mmss(d.finish_s)}${d.charging?' (сначала подзарядка)':''}.`}};}),
  evaluation:null,source_kind:'visual_fixture',engine_operation:false};
}
