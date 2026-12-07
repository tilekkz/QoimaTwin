import {ATMO_ZONES,type ZoneSample} from './twinScenario';
import {SHIFT_PROBLEMS} from './twinShiftProblems';

export type ControlCopy='A'|'B';
export type ControlTone='neutral'|'ok'|'warn'|'sos'|'robot'|'muted';
export type ControlAlertLevel='sos'|'warn'|'ok';
export type ControlPhaseTone='work'|'yield'|'charge'|'wait';
export type ControlBatteryTone='normal'|'low'|'crit'|'unknown';
export type DispatcherAlertStatusTone='warn'|'sos'|'ok'|'muted'|'neutral';
export type DispatcherModeTone='advisory'|'automatic'|'neutral';

export interface DispatcherWhyInput{
 label:string;
 value:number|string;
 unit?:string;
 source:string;
}

export interface DispatcherWhy{
 inputs:readonly DispatcherWhyInput[];
 rule:string;
 result:string;
}

export interface DispatcherRule{
 id:string;
 title:string;
 metric:string;
 threshold:number;
 unit:string;
 window_s:number;
 horizon_s:number;
 text:string;
}

export interface DispatcherAlert{
 id:string;
 rule_id:string;
 zone_id:string;
 at_s:number;
 predicted_at_s:number|null;
 status:'active'|'confirmed'|'prevented'|'expired'|string;
 title:string;
 text:string;
 why:DispatcherWhy;
}

export interface DispatcherRecommendation{
 id:string;
 at_s:number;
 zone_id:string;
 text:string;
 applied:boolean;
 outcome:string|null;
 why:DispatcherWhy;
}

export interface DispatcherAssignmentCandidate{
 robot_id:string;
 eta_s:number|null;
 outcome:'chosen'|'later-finish'|'path-conflict'|'needs-charge'|'not-tried'|string;
}

export interface DispatcherAssignment{
 task_id:string;
 at_s:number;
 robot_id:string;
 kind:'amr'|'agv'|string;
 action:string;
 candidates:readonly DispatcherAssignmentCandidate[];
 why:DispatcherWhy;
}

export interface DispatcherEvaluationProblem{
 problem_id:string;
 zone_id:string;
 title:string;
 red_at_s:number;
 warned_at_s:number|null;
 lead_s:number|null;
 reason:string|null;
}

export interface DispatcherEvaluation{
 problems:readonly DispatcherEvaluationProblem[];
}

export interface DispatcherBlock{
 copy:'A'|'C'|string;
 mode:'advisory'|'automatic'|string;
 rules:readonly DispatcherRule[];
 alerts:readonly DispatcherAlert[];
 recommendations:readonly DispatcherRecommendation[];
 assignments:readonly DispatcherAssignment[];
 evaluation:DispatcherEvaluation|null;
 source_kind:'visual_fixture'|string;
 engine_operation:boolean;
}

export interface DispatcherSnapshotPair{
 A:DispatcherBlock;
 second:DispatcherBlock|null;
}

export interface ShiftSummarySnapshot{
 people:number;
 registered?:number;
 extra_crew?:number;
 vehicles?:number;
 trucks?:number;
 movements_done:number;
 tasks_waiting:number;
 workers_waiting:number;
 late_orders:number;
 belt_visible?:number;
 staging_cargo?:number;
 incoming_orders?:number;
}

export interface ShiftVariantSnapshot{
 summary:ShiftSummarySnapshot;
 active_problems:readonly string[];
 workers?:readonly {id:string;role:string;phase:string;waiting:boolean;moving?:boolean;loaded?:boolean}[];
}

export interface WarehouseMotionSnapshot{
 at_s?:number;
 A?:ShiftVariantSnapshot|null;
 B?:ShiftVariantSnapshot|null;
 C?:ShiftVariantSnapshot|null;
}

export interface RobotTaskSnapshot{
 id:string;
 release_s:number;
 action:string;
}

export interface RobotSnapshotItem{
 id:string;
 kind:'amr'|'agv'|'arm'|'drone'|string;
 position:[number,number,number];
 yaw:number;
 phase:string;
 battery:number|null;
 task:RobotTaskSnapshot|null;
}

export interface RobotEventSnapshot{
 at_s:number;
 zone_id:string;
 kind:string;
 resolved_at_s?:number|null;
 action?:string|null;
}

export interface RobotsSnapshotBlock{
 copy:'C'|string;
 assumptions?:Record<string,unknown>;
 robots:readonly RobotSnapshotItem[];
 summary:{
  working:number;
  yielding:number;
  charging:number;
  waiting:number;
  [key:string]:number;
 };
 robot_events?:readonly RobotEventSnapshot[];
 source_kind:'visual_fixture'|string;
 engine_operation:boolean;
}

export interface ControlTowerSnapshot{
 phase:string;
 mode?:string;
 t:number;
 playing?:boolean;
 atmosphere?:{
  A?:Record<string,ZoneSample>|null;
  B?:Record<string,ZoneSample>|null;
  C?:Record<string,ZoneSample>|null;
 }|null;
 warehouse_motion?:WarehouseMotionSnapshot|null;
 robots?:RobotsSnapshotBlock|null;
 dispatcher?:DispatcherSnapshotPair|null;
 source_kind?:string;
 engine_operation?:boolean;
}

export interface ControlKpiItem{
 id:string;
 label:string;
 value:number|null;
 display:string;
 unit:string;
 sub:string;
 tone:ControlTone;
 source:string;
 formula:string;
 wide?:boolean;
}

export interface ControlAlertItem{
 id:string;
 level:ControlAlertLevel;
 levelLabel:string;
 at_s:number;
 timeLabel:string;
 zone_id:string;
 zoneLabel:string;
 title:string;
 text:string;
 action:string|null;
 reaction_s:number|null;
 source:string;
}

export interface ControlFleetRow{
 id:string;
 kind:string;
 kindLabel:string;
 taskLabel:string;
 taskTitle:string;
 batteryPct:number|null;
 batteryTone:ControlBatteryTone;
 phase:string;
 phaseLabel:string;
 phaseTone:ControlPhaseTone;
 position:[number,number,number]|null;
}

export interface ControlDispatcherWhyInput{
 label:string;
 valueText:string;
 source:string;
}

export interface ControlDispatcherWhy{
 inputs:ControlDispatcherWhyInput[];
 rule:string;
 result:string;
}

export interface ControlDispatcherRuleItem{
 id:string;
 title:string;
 metric:string;
 thresholdText:string;
 window_s:number|null;
 horizon_s:number|null;
 text:string;
}

export interface ControlDispatcherAlertItem{
 id:string;
 rule_id:string;
 ruleTitle:string;
 zone_id:string;
 zoneLabel:string;
 at_s:number;
 atLabel:string;
 predicted_at_s:number|null;
 predictedLabel:string|null;
 lead_s:number|null;
 timingText:string;
 status:string;
 statusLabel:string;
 statusTone:DispatcherAlertStatusTone;
 title:string;
 text:string;
 why:ControlDispatcherWhy;
}

export interface ControlDispatcherRecommendationItem{
 id:string;
 at_s:number;
 timeLabel:string;
 zone_id:string;
 zoneLabel:string;
 text:string;
 applied:boolean;
 outcome:string|null;
 statusLabel:string;
 why:ControlDispatcherWhy;
}

export interface ControlDispatcherCandidateItem{
 robot_id:string;
 eta_s:number|null;
 etaLabel:string;
 outcome:string;
 outcomeLabel:string;
 chosen:boolean;
}

export interface ControlDispatcherAssignmentItem{
 id:string;
 task_id:string;
 at_s:number;
 timeLabel:string;
 robot_id:string;
 kind:string;
 kindLabel:string;
 action:string;
 candidates:ControlDispatcherCandidateItem[];
 why:ControlDispatcherWhy;
}

export interface ControlDispatcherEvaluationRow{
 problem_id:string;
 zone_id:string;
 zoneLabel:string;
 title:string;
 red_at_s:number|null;
 redAtLabel:string;
 warned_at_s:number|null;
 warnedAtLabel:string;
 lead_s:number|null;
 leadLabel:string;
 reason:string|null;
 unpredictable:boolean;
 warnedEarly:boolean;
}

export interface ControlDispatcherEvaluationSummary{
 warnedEarly:number;
 predictable:number;
 unpredictable:number;
 total:number;
 text:string;
}

export interface ControlDispatcherEvaluationModel{
 summary:ControlDispatcherEvaluationSummary;
 problems:ControlDispatcherEvaluationRow[];
}

export interface ControlDispatcherModel{
 copy:string;
 mode:string;
 modeLabel:string;
 modeTone:DispatcherModeTone;
 rules:ControlDispatcherRuleItem[];
 alerts:ControlDispatcherAlertItem[];
 recommendations:ControlDispatcherRecommendationItem[];
 assignments:ControlDispatcherAssignmentItem[];
 showAssignments:boolean;
 evaluation:ControlDispatcherEvaluationModel|null;
 countLabel:string;
}

export interface ControlTowerViewModel{
 state:'ready'|'loading'|'error'|'empty';
 stateMessage:string;
 copy:ControlCopy;
 copyCode:'A'|'B'|'C';
 secondCopyCode:'B'|'C';
 copySubtitle:string;
 at_s:number|null;
 timeLabel:string;
 hasRobots:boolean;
 hasDispatcher:boolean;
 kpis:ControlKpiItem[];
 alerts:ControlAlertItem[];
 fleet:ControlFleetRow[];
 fleetSummaryText:string;
 dispatcher:ControlDispatcherModel|null;
}

export const FLEET_EMPTY_HINT='Роботы работают в режиме C · Автоматизация';

const ZONE_EXTRA:Record<string,string>={
 FLEX_W:'FLEX запад',
 FLEX_E:'FLEX восток',
 RESERVE_W:'Резерв запад',
 RESERVE_E:'Резерв восток',
 STAGE_IN_W_BULK:'Приёмка запад · навал',
 STAGE_IN_E_PARCEL:'Приёмка восток · посылки',
 STAGE_IN_N_W:'Приёмка север-запад',
 STAGE_IN_N_E:'Приёмка север-восток',
 STAGE_OUT_E_B2B:'Отгрузка восток · B2B',
 STAGE_OUT_W_RETAIL:'Отгрузка запад · розница',
};

const PROBLEM_BY_ID=new Map(SHIFT_PROBLEMS.map(p=>[p.id,p]));

const ROBOT_KIND_RU:Record<string,string>={
 amr:'AMR',
 agv:'Погрузчик',
 arm:'Манипулятор',
 drone:'Дрон',
};

const ROBOT_PHASE_RU:Record<string,{label:string;tone:ControlPhaseTone}>={
 working:{label:'Работает',tone:'work'},
 yielding:{label:'Уступает',tone:'yield'},
 charging:{label:'Заряжается',tone:'charge'},
 waiting:{label:'Ожидает',tone:'wait'},
};

const ROBOT_EVENT_KIND_RU:Record<string,string>={
 jam:'Затор на линии',
 'belt-jam':'Затор конвейера',
 yield:'Уступка человеку',
 yielding:'Уступка человеку',
 reroute:'Перестроение маршрута',
 charge:'Уход на зарядку',
 charging:'Зарядка робота',
 packing:'Балансировка упаковки',
 'gate-queue':'Очередь у ворот',
 replenishment:'Пополнение стеллажа',
 blocked:'Перекрытие проезда',
 'late-truck':'Задержка приёмки',
 'slot-fit':'Проверка габарита',
 'late-order':'Риск опоздания заказа',
 'pick-overload':'Перегрузка отбора',
 'forklift-block':'Перекрытие проезда погрузчиком',
};

const SOS_EVENT_KINDS=new Set(['sos','jam','belt-jam','blocked','overload','collision','gate-queue','late-order']);

const DISPATCHER_ALERT_STATUS_RU:Record<string,{label:string;tone:DispatcherAlertStatusTone}>={
 active:{label:'Активен',tone:'warn'},
 confirmed:{label:'Подтверждён',tone:'sos'},
 prevented:{label:'Предотвращён',tone:'ok'},
 expired:{label:'Истёк',tone:'muted'},
};

const DISPATCHER_CANDIDATE_OUTCOME_RU:Record<string,string>={
 chosen:'Выбран',
 'later-finish':'Позже финиш',
 'path-conflict':'Конфликт пути',
 'needs-charge':'Нужен заряд',
 'not-tried':'Не проверялся',
};

const DISPATCHER_MODE_RU:Record<string,{label:string;tone:DispatcherModeTone}>={
 advisory:{label:'Подсказки · не выполняются',tone:'advisory'},
 automatic:{label:'Автоматически',tone:'automatic'},
};

const finite=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v);

const fmtInt=(n:number)=>Math.round(n).toLocaleString('ru-RU');

export function formatShiftClock(seconds:number):string{
 if(!finite(seconds))return '--:--';
 const clamped=Math.max(0,Math.floor(seconds));
 const mm=String(Math.floor(clamped/60)).padStart(2,'0');
 const ss=String(clamped%60).padStart(2,'0');
 return `${mm}:${ss}`;
}

export function controlZoneLabel(zoneId:string):string{
 return ATMO_ZONES.find(z=>z.id===zoneId)?.label??ZONE_EXTRA[zoneId]??zoneId;
}

function hasUsableRobots(snapshot:ControlTowerSnapshot|null|undefined):snapshot is ControlTowerSnapshot&{robots:RobotsSnapshotBlock}{
 return !!snapshot?.robots&&Array.isArray(snapshot.robots.robots);
}

function resolveMotionVariant(snapshot:ControlTowerSnapshot,copy:ControlCopy):{key:'A'|'B'|'C';data:ShiftVariantSnapshot|null}{
 const motion=snapshot.warehouse_motion;
 if(!motion)return {key:copy,data:null};
 if(copy==='A')return {key:'A',data:motion.A??null};
 if(motion.C)return {key:'C',data:motion.C};
 return {key:'B',data:motion.B??null};
}

function resolveAtmosphere(snapshot:ControlTowerSnapshot,copy:ControlCopy):{key:'A'|'B'|'C';data:Record<string,ZoneSample>|null}{
 const atmo=snapshot.atmosphere;
 if(!atmo)return {key:copy,data:null};
 if(copy==='A')return {key:'A',data:atmo.A??null};
 if(atmo.C)return {key:'C',data:atmo.C};
 return {key:'B',data:atmo.B??null};
}

function inferPhase(raw:string|null|undefined):{label:string;tone:ControlPhaseTone}{
 const phase=typeof raw==='string'?raw.trim():'';
 if(!phase)return {label:'—',tone:'wait'};
 const known=ROBOT_PHASE_RU[phase];
 if(known)return known;
 const lower=phase.toLowerCase();
 if(lower.includes('charge'))return {label:phase,tone:'charge'};
 if(lower.includes('yield'))return {label:phase,tone:'yield'};
 if(lower.includes('wait')||lower.includes('idle'))return {label:phase,tone:'wait'};
 return {label:phase,tone:'work'};
}

function validPosition(pos:unknown):[number,number,number]|null{
 if(!Array.isArray(pos)||pos.length<3)return null;
 const [x,y,z]=pos;
 return finite(x)&&finite(y)&&finite(z)?[x,y,z]:null;
}

function activeRobotEvents(robots:RobotsSnapshotBlock,t:number){
 const list=Array.isArray(robots.robot_events)?robots.robot_events:[];
 let unresolved=0,resolved=0;
 for(const ev of list){
  if(!finite(ev.at_s)||ev.at_s>t)continue;
  if(finite(ev.resolved_at_s)&&ev.resolved_at_s<=t)resolved++;
  else unresolved++;
 }
 return {unresolved,resolved};
}

export function extractControlKpis(snapshot:ControlTowerSnapshot|null|undefined,copy:ControlCopy):ControlKpiItem[]{
 if(!snapshot||snapshot.phase!=='ready')return [];
 const {key:motionKey,data:motion}=resolveMotionVariant(snapshot,copy);
 if(!motion?.summary)return [];

 const s=motion.summary;
 const t=finite(snapshot.t)?snapshot.t:0;
 const robotsForCopy=copy==='B'&&hasUsableRobots(snapshot)?snapshot.robots:null;

 const tasksWaiting=finite(s.tasks_waiting)?Math.max(0,Math.round(s.tasks_waiting)):null;
 const incoming=finite(s.incoming_orders)?Math.max(0,Math.round(s.incoming_orders)):null;
 const lateOrders=finite(s.late_orders)?Math.max(0,Math.round(s.late_orders)):null;
 const movementsDone=finite(s.movements_done)?Math.max(0,Math.round(s.movements_done)):null;

 const people=finite(s.people)&&s.people>0?Math.round(s.people):null;
 const workersWaiting=finite(s.workers_waiting)?Math.max(0,Math.round(s.workers_waiting)):null;
 const waitingPct=people!==null&&workersWaiting!==null
  ?Math.max(0,Math.min(100,Math.round((workersWaiting/people)*100)))
  :null;

 const rawProblems=Array.isArray(motion.active_problems)?motion.active_problems:[];
 let problemSos=0,problemWarn=0;
 for(const id of rawProblems){
  const p=PROBLEM_BY_ID.get(id);
  if(p?.state==='sos')problemSos++;
  else problemWarn++;
 }
 const rEvents=robotsForCopy?activeRobotEvents(robotsForCopy,t):{unresolved:0,resolved:0};
 const activeProblemsCount=rawProblems.length+rEvents.unresolved;

 const kpis:ControlKpiItem[]=[
  {
   id:'tasks_waiting',
   label:'Заказы в очереди',
   value:tasksWaiting,
   display:tasksWaiting===null?'—':fmtInt(tasksWaiting),
   unit:'шт',
   sub:incoming!==null?`пришло ${fmtInt(incoming)}`:'',
   tone:tasksWaiting===null?'muted':tasksWaiting>=20?'sos':tasksWaiting>=8?'warn':tasksWaiting===0?'ok':'neutral',
   source:`warehouse_motion.${motionKey}.summary.tasks_waiting`,
   formula:'Число заданий смены, поступивших к текущему моменту t, но ещё не взятых в работу (summary.tasks_waiting).',
  },
  {
   id:'late_orders',
   label:'Просрочено',
   value:lateOrders,
   display:lateOrders===null?'—':fmtInt(lateOrders),
   unit:'шт',
   sub:lateOrders===null?'нет данных':lateOrders>0?'превышен срок':'в графике',
   tone:lateOrders===null?'muted':lateOrders>=5?'sos':lateOrders>0?'warn':'ok',
   source:`warehouse_motion.${motionKey}.summary.late_orders`,
   formula:'Число поступивших заданий смены, для которых плановый срок due ≤ t, но выполнение ещё не завершено (summary.late_orders).',
  },
  {
   id:'movements_done',
   label:'Передач выполнено',
   value:movementsDone,
   display:movementsDone===null?'—':fmtInt(movementsDone),
   unit:'шт',
   sub:finite(s.belt_visible)?`на ленте: ${fmtInt(s.belt_visible)}`:'',
   tone:movementsDone===null?'muted':movementsDone>0?'ok':'neutral',
   source:`warehouse_motion.${motionKey}.summary.movements_done`,
   formula:'Суммарное число завершённых циклов перемещения и передачи груза с начала смены (summary.movements_done).',
  },
  {
   id:'workers_waiting_pct',
   label:'Работники в ожидании',
   value:waitingPct,
   display:waitingPct===null?'—':`${waitingPct}%`,
   unit:'%',
   sub:people!==null&&workersWaiting!==null?`${fmtInt(workersWaiting)} из ${fmtInt(people)} чел.`:'нет данных',
   tone:waitingPct===null?'muted':waitingPct>=25?'sos':waitingPct>=10?'warn':'ok',
   source:`warehouse_motion.${motionKey}.summary.workers_waiting / warehouse_motion.${motionKey}.summary.people`,
   formula:'Доля работников смены в состоянии ожидания на момент t: round(workers_waiting / people × 100%).',
  },
 ];

 if(robotsForCopy){
  const total=robotsForCopy.robots.length;
  const workingRaw=finite(robotsForCopy.summary?.working)?Math.max(0,robotsForCopy.summary.working):robotsForCopy.robots.filter(r=>r.phase==='working').length;
  const yieldingRaw=finite(robotsForCopy.summary?.yielding)?Math.max(0,robotsForCopy.summary.yielding):robotsForCopy.robots.filter(r=>r.phase==='yielding').length;
  const chargingRaw=finite(robotsForCopy.summary?.charging)?Math.max(0,robotsForCopy.summary.charging):robotsForCopy.robots.filter(r=>r.phase==='charging').length;
  const clampedWorking=total>0?Math.min(total,workingRaw):0;
  const utilPct=total>0?Math.round((clampedWorking/total)*100):0;

  const batteries=robotsForCopy.robots
   .map(r=>r.battery)
   .filter(finite)
   .map(b=>Math.max(0,Math.min(1,b)));
  const avgBatteryPct=batteries.length>0
   ?Math.round((batteries.reduce((sum,b)=>sum+b,0)/batteries.length)*100)
   :null;
  const minBatteryPct=batteries.length>0
   ?Math.round(Math.min(...batteries)*100)
   :null;

  kpis.push(
   {
    id:'fleet_utilization_pct',
    label:'Загрузка флота',
    value:utilPct,
    display:`${utilPct}%`,
    unit:'%',
    sub:total>0?(yieldingRaw>0?`${fmtInt(clampedWorking)} раб. · ${fmtInt(yieldingRaw)} уст.`:`${fmtInt(clampedWorking)} из ${fmtInt(total)} ед.`):'нет роботов',
    tone:total>0?'robot':'muted',
    source:'robots.summary.working / robots.robots.length',
    formula:'Доля роботов в активной работе: round(summary.working / robots.length × 100%).',
   },
   {
    id:'fleet_battery_pct',
    label:'Средний заряд флота',
    value:avgBatteryPct,
    display:avgBatteryPct===null?'—':`${avgBatteryPct}%`,
    unit:'%',
    sub:avgBatteryPct===null?'нет данных':chargingRaw>0?`${fmtInt(chargingRaw)} на ЗУ`:`мин. ${minBatteryPct}%`,
    tone:avgBatteryPct===null?'muted':avgBatteryPct<25?'sos':avgBatteryPct<45?'warn':'robot',
    source:'robots.robots[*].battery',
    formula:'Среднее арифметическое поля battery (0..1) по всем роботам флота: round(avg(battery) × 100%).',
   }
  );
 }

 const problemParts:string[]=[];
 if(problemSos>0)problemParts.push(`${problemSos} SOS`);
 if(problemWarn+rEvents.unresolved>0)problemParts.push(`${problemWarn+rEvents.unresolved} внимание`);
 if(rEvents.resolved>0)problemParts.push(`решено: ${rEvents.resolved}`);

 kpis.push({
  id:'active_problems',
  label:'Активные проблемы',
  value:activeProblemsCount,
  display:fmtInt(activeProblemsCount),
  unit:'пробл.',
  sub:problemParts.length?problemParts.join(' · '):'все участки в норме',
  tone:problemSos>0?'sos':activeProblemsCount>0?'warn':'ok',
  source:robotsForCopy?`warehouse_motion.${motionKey}.active_problems, robots.robot_events`:`warehouse_motion.${motionKey}.active_problems`,
  formula:robotsForCopy
   ?'Число активных инцидентов смены (active_problems.length) плюс число нерешённых событий в robots.robot_events на момент t.'
   :'Число активных инцидентов смены в текущем снимке (active_problems.length).',
  wide:true,
 });

 return kpis;
}

const ALERT_RANK:Record<ControlAlertLevel,number>={sos:3,warn:2,ok:1};

export function extractControlAlerts(snapshot:ControlTowerSnapshot|null|undefined,copy:ControlCopy):ControlAlertItem[]{
 if(!snapshot||snapshot.phase!=='ready')return [];
 const t=finite(snapshot.t)?snapshot.t:0;
 const {key:motionKey,data:motion}=resolveMotionVariant(snapshot,copy);
 const {key:atmoKey,data:atmo}=resolveAtmosphere(snapshot,copy);
 const items:ControlAlertItem[]=[];
 const coveredZones=new Set<string>();

 if(motion&&Array.isArray(motion.active_problems)){
  for(const id of motion.active_problems){
   const problem=PROBLEM_BY_ID.get(id);
   if(problem){
    const level:ControlAlertLevel=problem.state==='sos'?'sos':'warn';
    coveredZones.add(problem.zone);
    items.push({
     id:`prob:${id}`,
     level,
     levelLabel:level==='sos'?'SOS':'Внимание',
     at_s:problem.start,
     timeLabel:formatShiftClock(problem.start),
     zone_id:problem.zone,
     zoneLabel:controlZoneLabel(problem.zone),
     title:problem.title,
     text:problem.cause,
     action:null,
     reaction_s:null,
     source:`warehouse_motion.${motionKey}.active_problems`,
    });
   }
  }
 }

 if(atmo){
  for(const [zoneId,sample] of Object.entries(atmo)){
   if(!sample||(sample.state!=='sos'&&sample.state!=='danger')||coveredZones.has(zoneId))continue;
   const level:ControlAlertLevel=sample.state==='sos'?'sos':'warn';
   const since=finite(sample.since_s)?sample.since_s:t;
   items.push({
    id:`atmo:${atmoKey}:${zoneId}`,
    level,
    levelLabel:level==='sos'?'SOS':'Внимание',
    at_s:since,
    timeLabel:formatShiftClock(since),
    zone_id:zoneId,
    zoneLabel:controlZoneLabel(zoneId),
    title:controlZoneLabel(zoneId),
    text:sample.cause||(level==='sos'?'Критическое состояние участка':'Участок под риском'),
    action:null,
    reaction_s:null,
    source:`atmosphere.${atmoKey}.${zoneId}`,
   });
  }
 }

 if(copy==='B'&&hasUsableRobots(snapshot)&&Array.isArray(snapshot.robots.robot_events)){
  snapshot.robots.robot_events.forEach((ev,index)=>{
   if(!finite(ev.at_s)||ev.at_s>t)return;
   const resolved=finite(ev.resolved_at_s)&&ev.resolved_at_s<=t;
   const reaction_s=resolved?Math.max(0,Math.round(ev.resolved_at_s!-ev.at_s)):null;
   const kindKey=typeof ev.kind==='string'?ev.kind:'event';
   const level:ControlAlertLevel=resolved?'ok':SOS_EVENT_KINDS.has(kindKey)?'sos':'warn';
   const zoneId=typeof ev.zone_id==='string'&&ev.zone_id?ev.zone_id:'PACKING_LIGHT_LINE';
   const title=ROBOT_EVENT_KIND_RU[kindKey]??kindKey;
   const action=typeof ev.action==='string'&&ev.action.trim()?ev.action.trim():resolved?'Решено автоматически':null;
   items.push({
    id:`robot:${index}:${zoneId}:${Math.round(ev.at_s)}`,
    level,
    levelLabel:level==='sos'?'SOS':level==='warn'?'Внимание':'Решено',
    at_s:ev.at_s,
    timeLabel:formatShiftClock(ev.at_s),
    zone_id:zoneId,
    zoneLabel:controlZoneLabel(zoneId),
    title,
    text:resolved?`${title} в зоне «${controlZoneLabel(zoneId)}»`:`${title} · зона «${controlZoneLabel(zoneId)}»`,
    action,
    reaction_s,
    source:`robots.robot_events[${index}]`,
   });
  });
 }

 return items.sort((a,b)=>ALERT_RANK[b.level]-ALERT_RANK[a.level]||b.at_s-a.at_s||a.id.localeCompare(b.id));
}

export function extractControlFleet(snapshot:ControlTowerSnapshot|null|undefined,copy:ControlCopy):ControlFleetRow[]{
 if(!snapshot||snapshot.phase!=='ready'||copy!=='B'||!hasUsableRobots(snapshot))return [];
 return snapshot.robots.robots.map(r=>{
  const id=typeof r.id==='string'&&r.id?r.id:'ROBOT';
  const kind=typeof r.kind==='string'&&r.kind?r.kind:'robot';
  const kindLabel=ROBOT_KIND_RU[kind]??kind;
  const batteryPct=finite(r.battery)?Math.round(Math.max(0,Math.min(1,r.battery))*100):null;
  const batteryTone:ControlBatteryTone=batteryPct===null?'unknown':batteryPct<20?'crit':batteryPct<35?'low':'normal';
  const phaseInfo=inferPhase(r.phase);
  const taskAction=r.task&&typeof r.task.action==='string'&&r.task.action.trim()?r.task.action.trim():'';
  const taskId=r.task&&typeof r.task.id==='string'&&r.task.id.trim()?r.task.id.trim():'';
  const taskLabel=taskAction||taskId||'Ожидает';
  const taskTitle=taskId&&taskAction?`${taskId}: ${taskAction}`:taskLabel;
  return {
   id,
   kind,
   kindLabel,
   taskLabel,
   taskTitle,
   batteryPct,
   batteryTone,
   phase:typeof r.phase==='string'?r.phase:'',
   phaseLabel:phaseInfo.label,
   phaseTone:phaseInfo.tone,
   position:validPosition(r.position),
  };
 });
}

function fmtNum(v:number):string{
 if(Math.abs(v-Math.round(v))<1e-6)return fmtInt(v);
 return (Math.round(v*100)/100).toLocaleString('ru-RU',{maximumFractionDigits:2});
}

function normalizeWhy(raw:DispatcherWhy|null|undefined):ControlDispatcherWhy{
 const rawInputs=Array.isArray(raw?.inputs)?raw.inputs:[];
 const inputs:ControlDispatcherWhyInput[]=rawInputs.map(item=>{
  const label=typeof item?.label==='string'&&item.label.trim()?item.label.trim():'—';
  let valStr='—';
  if(typeof item?.value==='number'){
   valStr=Number.isFinite(item.value)?fmtNum(item.value):'—';
  }else if(typeof item?.value==='string'&&item.value.trim()){
   valStr=item.value.trim();
  }
  const unit=typeof item?.unit==='string'&&item.unit.trim()?item.unit.trim():'';
  const valueText=valStr!=='—'&&unit?`${valStr} ${unit}`:valStr;
  const source=typeof item?.source==='string'&&item.source.trim()?item.source.trim():'—';
  return {label,valueText,source};
 });
 const rule=typeof raw?.rule==='string'&&raw.rule.trim()?raw.rule.trim():'Правило не указано';
 const result=typeof raw?.result==='string'&&raw.result.trim()?raw.result.trim():'Результат не указан';
 return {inputs,rule,result};
}

export function computeDispatcherEvaluationSummary(
 problems:readonly DispatcherEvaluationProblem[]|null|undefined,
):ControlDispatcherEvaluationModel{
 const list=Array.isArray(problems)?problems:[];
 let warnedEarly=0;
 let unpredictable=0;
 const rows:ControlDispatcherEvaluationRow[]=list.map((p,idx)=>{
  const problemId=typeof p?.problem_id==='string'&&p.problem_id.trim()?p.problem_id.trim():`problem-${idx+1}`;
  const zoneId=typeof p?.zone_id==='string'&&p.zone_id.trim()?p.zone_id.trim():'';
  const title=typeof p?.title==='string'&&p.title.trim()?p.title.trim():problemId;
  const redAt=finite(p?.red_at_s)?p.red_at_s:null;
  const warnedAt=finite(p?.warned_at_s)?p.warned_at_s:null;
  const lead=finite(p?.lead_s)
   ?p.lead_s
   :(redAt!==null&&warnedAt!==null?redAt-warnedAt:null);
  const reason=typeof p?.reason==='string'&&p.reason.trim()?p.reason.trim():null;
  const isUnpredictable=warnedAt===null&&reason!==null;
  const isWarnedEarly=!isUnpredictable&&warnedAt!==null&&lead!==null&&lead>0;
  if(isUnpredictable)unpredictable++;
  if(isWarnedEarly)warnedEarly++;
  const leadLabel=lead===null
   ?'—'
   :`${lead>0?'+':''}${Math.round(lead)} с`;
  return {
   problem_id:problemId,
   zone_id:zoneId,
   zoneLabel:zoneId?controlZoneLabel(zoneId):'—',
   title,
   red_at_s:redAt,
   redAtLabel:redAt===null?'—':formatShiftClock(redAt),
   warned_at_s:warnedAt,
   warnedAtLabel:warnedAt===null?'—':formatShiftClock(warnedAt),
   lead_s:lead,
   leadLabel,
   reason,
   unpredictable:isUnpredictable,
   warnedEarly:isWarnedEarly,
  };
 });
 const total=rows.length;
 const predictable=Math.max(0,total-unpredictable);
 return {
  summary:{
   warnedEarly,
   predictable,
   unpredictable,
   total,
   // Out of all problems, so a partial result is never read as 100%.
   text:`Предупреждено заранее: ${warnedEarly} из ${total}; без предвестника в модели: ${unpredictable}`,
  },
  problems:rows,
 };
}

export function extractControlDispatcher(
 snapshot:ControlTowerSnapshot|null|undefined,
 copy:ControlCopy,
):ControlDispatcherModel|null{
 if(!snapshot||snapshot.phase!=='ready'||!snapshot.dispatcher)return null;
 const block=copy==='A'?snapshot.dispatcher.A:snapshot.dispatcher.second;
 if(!block||typeof block!=='object')return null;

 const t=finite(snapshot.t)?snapshot.t:null;
 const rawCopy=typeof block.copy==='string'&&block.copy.trim()?block.copy.trim():(copy==='A'?'A':'C');
 const rawMode=typeof block.mode==='string'&&block.mode.trim()?block.mode.trim():'';
 const modeMeta=DISPATCHER_MODE_RU[rawMode]??{label:rawMode||'—',tone:'neutral' as DispatcherModeTone};

 const rawRules=Array.isArray(block.rules)?block.rules:[];
 const rules:ControlDispatcherRuleItem[]=rawRules.map((r,idx)=>{
  const id=typeof r?.id==='string'&&r.id.trim()?r.id.trim():`rule-${idx+1}`;
  const title=typeof r?.title==='string'&&r.title.trim()?r.title.trim():id;
  const metric=typeof r?.metric==='string'&&r.metric.trim()?r.metric.trim():'—';
  const unit=typeof r?.unit==='string'&&r.unit.trim()?r.unit.trim():'';
  const thresholdText=finite(r?.threshold)?`${fmtNum(r.threshold)}${unit?` ${unit}`:''}`:'—';
  const window_s=finite(r?.window_s)?Math.max(0,Math.round(r.window_s)):null;
  const horizon_s=finite(r?.horizon_s)?Math.max(0,Math.round(r.horizon_s)):null;
  const text=typeof r?.text==='string'&&r.text.trim()?r.text.trim():'';
  return {id,title,metric,thresholdText,window_s,horizon_s,text};
 });
 const ruleById=new Map(rules.map(r=>[r.id,r]));

 const rawAlerts=Array.isArray(block.alerts)?block.alerts:[];
 const alerts:ControlDispatcherAlertItem[]=[];
 for(let i=0;i<rawAlerts.length;i++){
  const a=rawAlerts[i];
  if(!a||typeof a!=='object')continue;
  if(t!==null&&finite(a.at_s)&&a.at_s>t)continue;
  const at_s=finite(a.at_s)?a.at_s:0;
  const atLabel=finite(a.at_s)?formatShiftClock(a.at_s):'--:--';
  const predicted_at_s=finite(a.predicted_at_s)?a.predicted_at_s:null;
  const predictedLabel=predicted_at_s!==null?formatShiftClock(predicted_at_s):null;
  const lead_s=predicted_at_s!==null&&finite(a.at_s)?Math.round(predicted_at_s-a.at_s):null;
  const timingText=predictedLabel!==null
   ?(lead_s!==null&&lead_s>=0
    ?`предупреждение в ${atLabel} → ожидается в ${predictedLabel} (через ${lead_s} с)`
    :`предупреждение в ${atLabel} → ожидается в ${predictedLabel}`)
   :`предупреждение в ${atLabel} → время порога не определено`;
  const rawStatus=typeof a.status==='string'&&a.status.trim()?a.status.trim():'active';
  const statusInfo=DISPATCHER_ALERT_STATUS_RU[rawStatus]??{label:rawStatus,tone:'neutral' as DispatcherAlertStatusTone};
  const ruleId=typeof a.rule_id==='string'&&a.rule_id.trim()?a.rule_id.trim():'—';
  const ruleTitle=ruleById.get(ruleId)?.title??ruleId;
  const zoneId=typeof a.zone_id==='string'&&a.zone_id.trim()?a.zone_id.trim():'';
  const id=typeof a.id==='string'&&a.id.trim()?a.id.trim():`d-alert-${i}`;
  const title=typeof a.title==='string'&&a.title.trim()?a.title.trim():ruleTitle;
  const text=typeof a.text==='string'&&a.text.trim()?a.text.trim():'';
  alerts.push({
   id,
   rule_id:ruleId,
   ruleTitle,
   zone_id:zoneId,
   zoneLabel:zoneId?controlZoneLabel(zoneId):'—',
   at_s,
   atLabel,
   predicted_at_s,
   predictedLabel,
   lead_s,
   timingText,
   status:rawStatus,
   statusLabel:statusInfo.label,
   statusTone:statusInfo.tone,
   title,
   text,
   why:normalizeWhy(a.why),
  });
 }

 const rawRecs=Array.isArray(block.recommendations)?block.recommendations:[];
 const recommendations:ControlDispatcherRecommendationItem[]=[];
 for(let i=0;i<rawRecs.length;i++){
  const r=rawRecs[i];
  if(!r||typeof r!=='object')continue;
  if(t!==null&&finite(r.at_s)&&r.at_s>t)continue;
  const at_s=finite(r.at_s)?r.at_s:0;
  const timeLabel=finite(r.at_s)?formatShiftClock(r.at_s):'--:--';
  const zoneId=typeof r.zone_id==='string'&&r.zone_id.trim()?r.zone_id.trim():'';
  const id=typeof r.id==='string'&&r.id.trim()?r.id.trim():`d-rec-${i}`;
  const text=typeof r.text==='string'&&r.text.trim()?r.text.trim():'—';
  const applied=Boolean(r.applied);
  const outcome=typeof r.outcome==='string'&&r.outcome.trim()?r.outcome.trim():null;
  const statusLabel=applied
   ?(outcome?`Сделано: ${outcome}`:'Сделано')
   :'Упущено';
  recommendations.push({
   id,
   at_s,
   timeLabel,
   zone_id:zoneId,
   zoneLabel:zoneId?controlZoneLabel(zoneId):'—',
   text,
   applied,
   outcome,
   statusLabel,
   why:normalizeWhy(r.why),
  });
 }

 const rawAssignments=Array.isArray(block.assignments)?block.assignments:[];
 const assignmentsAll:ControlDispatcherAssignmentItem[]=[];
 for(let i=0;i<rawAssignments.length;i++){
  const a=rawAssignments[i];
  if(!a||typeof a!=='object')continue;
  if(t!==null&&finite(a.at_s)&&a.at_s>t)continue;
  const at_s=finite(a.at_s)?a.at_s:0;
  const timeLabel=finite(a.at_s)?formatShiftClock(a.at_s):'--:--';
  const taskId=typeof a.task_id==='string'&&a.task_id.trim()?a.task_id.trim():`T-${i+1}`;
  const robotId=typeof a.robot_id==='string'&&a.robot_id.trim()?a.robot_id.trim():'ROBOT';
  const kind=typeof a.kind==='string'&&a.kind.trim()?a.kind.trim():'robot';
  const kindLabel=ROBOT_KIND_RU[kind]??kind;
  const action=typeof a.action==='string'&&a.action.trim()?a.action.trim():taskId;
  const rawCands:readonly DispatcherAssignmentCandidate[]=Array.isArray(a.candidates)?a.candidates:[];
  const candidates:ControlDispatcherCandidateItem[]=rawCands.map((c,ci)=>{
   const cid=typeof c?.robot_id==='string'&&c.robot_id.trim()?c.robot_id.trim():`R-${ci+1}`;
   const eta=finite(c?.eta_s)?c.eta_s:null;
   const etaLabel=eta===null?'—':`${fmtNum(eta)} с`;
   const outcome=typeof c?.outcome==='string'&&c.outcome.trim()?c.outcome.trim():'—';
   const outcomeLabel=DISPATCHER_CANDIDATE_OUTCOME_RU[outcome]??outcome;
   return {
    robot_id:cid,
    eta_s:eta,
    etaLabel,
    outcome,
    outcomeLabel,
    chosen:outcome==='chosen',
   };
  });
  assignmentsAll.push({
   id:`${taskId}:${Math.round(at_s)}:${robotId}`,
   task_id:taskId,
   at_s,
   timeLabel,
   robot_id:robotId,
   kind,
   kindLabel,
   action,
   candidates,
   why:normalizeWhy(a.why),
  });
 }
 const assignments=assignmentsAll.length>8?assignmentsAll.slice(-8):assignmentsAll;
 const showAssignments=rawCopy==='C'||rawMode==='automatic'||assignments.length>0;

 const evaluation=block.evaluation&&Array.isArray(block.evaluation.problems)
  ?computeDispatcherEvaluationSummary(block.evaluation.problems)
  :null;

 const totalDecisions=alerts.length+recommendations.length+(showAssignments?assignments.length:0);
 const countLabel=String(totalDecisions);

 return {
  copy:rawCopy,
  mode:rawMode,
  modeLabel:modeMeta.label,
  modeTone:modeMeta.tone,
  rules,
  alerts,
  recommendations,
  assignments,
  showAssignments,
  evaluation,
  countLabel,
 };
}

export function computeControlTowerModel(snapshot:ControlTowerSnapshot|null|undefined,copy:ControlCopy):ControlTowerViewModel{
 const hasRobots=hasUsableRobots(snapshot);
 const hasDispatcher=!!snapshot?.dispatcher;
 const secondCopyCode:'B'|'C'=(hasRobots&&snapshot.robots.copy==='C')||snapshot?.dispatcher?.second?.copy==='C'?'C':'B';
 const copyCode:'A'|'B'|'C'=copy==='A'?'A':secondCopyCode;
 const copySubtitle=copyCode==='A'
  ?'Как сейчас (ручной склад)'
  :copyCode==='C'
   ?'Автоматизация · роботы'
   :'После перестройки';

 if(!snapshot||snapshot.phase==='initial'||snapshot.phase==='loading'){
  return {
   state:'loading',
   stateMessage:'Снимок модели подготавливается. Показатели, тревоги и флот появятся сразу после загрузки смены.',
   copy,copyCode,secondCopyCode,copySubtitle,
   at_s:null,timeLabel:'--:--',hasRobots,hasDispatcher:false,
   kpis:[],alerts:[],fleet:[],fleetSummaryText:'',dispatcher:null,
  };
 }

 if(snapshot.phase==='error'||snapshot.phase==='disposed'){
  return {
   state:'error',
   stateMessage:'Снимок модели недоступен. Повторите загрузку склада, чтобы восстановить телеметрию.',
   copy,copyCode,secondCopyCode,copySubtitle,
   at_s:null,timeLabel:'--:--',hasRobots,hasDispatcher:false,
   kpis:[],alerts:[],fleet:[],fleetSummaryText:'',dispatcher:null,
  };
 }

 const {data:motion}=resolveMotionVariant(snapshot,copy);
 if(!motion?.summary){
  return {
   state:'empty',
   stateMessage:'Данные смены отсутствуют в текущем снимке модели.',
   copy,copyCode,secondCopyCode,copySubtitle,
   at_s:finite(snapshot.t)?snapshot.t:null,
   timeLabel:formatShiftClock(snapshot.t),
   hasRobots,hasDispatcher,
   kpis:[],alerts:[],fleet:[],fleetSummaryText:'',dispatcher:null,
  };
 }

 const kpis=extractControlKpis(snapshot,copy);
 const alerts=extractControlAlerts(snapshot,copy);
 const fleet=extractControlFleet(snapshot,copy);
 const dispatcher=extractControlDispatcher(snapshot,copy);
 const fleetSummaryText=copy==='B'&&hasRobots
  ?`${fleet.length} ед.`
  :'';

 return {
  state:'ready',
  stateMessage:'',
  copy,copyCode,secondCopyCode,copySubtitle,
  at_s:finite(snapshot.t)?snapshot.t:0,
  timeLabel:formatShiftClock(snapshot.t),
  hasRobots,
  hasDispatcher,
  kpis,
  alerts,
  fleet,
  fleetSummaryText,
  dispatcher,
 };
}
