import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
import {chromium} from '@playwright/test';

// Match Vite's extensionless TS imports when running unit checks directly in Node.
registerHooks({
 resolve(specifier,context,next){
  try{return next(specifier,context);}
  catch(error){
   if(specifier.startsWith('.')){
    const tsUrl=new URL(specifier+'.ts',context.parentURL);
    if(existsSync(tsUrl))return {url:tsUrl.href,shortCircuit:true};
   }
   throw error;
  }
 },
});

const {
 computeControlTowerModel,
 computeDispatcherEvaluationSummary,
 extractControlAlerts,
 extractControlDispatcher,
 extractControlFleet,
 extractControlKpis,
 FLEET_EMPTY_HINT,
 formatShiftClock,
}=await import('../src/adaptive-v3/twin/twinControlKpi.ts');
const {sampleAtmosphere}=await import('../src/adaptive-v3/twin/twinScenario.ts');
const {SHIFT_PROBLEMS}=await import('../src/adaptive-v3/twin/twinShiftProblems.ts');

const frontend=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=path.dirname(frontend);
const shotsDir=path.join(root,'work/ai-stage0/stage3-shots');
const origin=process.env.QOIMA_QA_ORIGIN??'http://127.0.0.1:4196';
const unitOnly=process.argv.includes('--unit-only');

function assertAllKpisValid(kpis,label){
 assert(Array.isArray(kpis)&&kpis.length>=5,`Expected >=5 KPIs (${label}), got ${kpis?.length}`);
 for(const kpi of kpis){
  assert(typeof kpi.id==='string'&&kpi.id.length>0,`KPI missing id (${label})`);
  assert(typeof kpi.label==='string'&&kpi.label.length>0,`KPI missing label (${label})`);
  assert(typeof kpi.unit==='string'&&kpi.unit.length>0,`KPI missing unit (${kpi.id})`);
  assert(typeof kpi.source==='string'&&kpi.source.length>0,`KPI missing source (${kpi.id})`);
  assert(typeof kpi.formula==='string'&&kpi.formula.length>10,`KPI missing formula (${kpi.id})`);
  assert(typeof kpi.display==='string'&&kpi.display.length>0,`KPI missing display (${kpi.id})`);
  assert(!kpi.display.includes('NaN')&&!kpi.display.includes('Infinity'),`KPI display invalid: ${kpi.display}`);
  if(kpi.value!==null){
   assert(typeof kpi.value==='number'&&Number.isFinite(kpi.value),`KPI value not finite (${kpi.id}): ${kpi.value}`);
  }
 }
}

function makeSyntheticShiftSnapshot(t,{robots=null,dispatcher=null}={}){
 const activeA=SHIFT_PROBLEMS
  .filter(p=>t>=p.start&&(t<p.end||(t===1800&&p.end===1800)))
  .map(p=>p.id);
 const people=72;
 const waitingA=Math.min(people,Math.round(8+activeA.length*6));
 const queuedA=Math.round(t*0.09+activeA.length*4);
 const lateA=Math.round(Math.max(0,(t-120)*0.025)+activeA.length*2);
 const doneA=Math.round(t*0.42);
 const doneB=Math.round(t*0.58);
 return {
  phase:'ready',
  mode:'side',
  t,
  playing:false,
  atmosphere:{A:sampleAtmosphere('A',t),B:sampleAtmosphere('B',t)},
  warehouse_motion:{
   at_s:t,
   A:{
    summary:{
     people,registered:24,extra_crew:48,vehicles:6,trucks:4,
     movements_done:doneA,tasks_waiting:queuedA,workers_waiting:waitingA,
     late_orders:lateA,belt_visible:18,staging_cargo:12,incoming_orders:doneA+queuedA,
    },
    active_problems:activeA,
   },
   B:{
    summary:{
     people,registered:24,extra_crew:48,vehicles:6,trucks:4,
     movements_done:doneB,tasks_waiting:2,workers_waiting:1,
     late_orders:0,belt_visible:14,staging_cargo:6,incoming_orders:doneB+2,
    },
    active_problems:[],
   },
  },
  robots,
  dispatcher,
  source_kind:'visual_fixture',
  engine_operation:false,
 };
}

function makeDispatcherFixture(){
 const rules=[
  {
   id:'R-PACK-QUEUE',
   title:'Рост очереди на упаковке',
   metric:'belt_visible_rate',
   threshold:0.25,
   unit:'кор/с',
   window_s:30,
   horizon_s:45,
   text:'Если поток коробок на ветке упаковки превышает пропускную способность 0.25 кор/с в окне 30 с — предупредить за 45 с до затора.',
  },
  {
   id:'R-PICK-WAIT',
   title:'Ожидание комплектовщиков в отборе',
   metric:'workers_waiting_pct',
   threshold:20,
   unit:'%',
   window_s:20,
   horizon_s:30,
   text:'Если доля работников в ожидании достигает 20% за 20 с — сформировать рекомендацию перераспределения.',
  },
  {
   id:'R-ROBOT-ETA',
   title:'Жадное назначение роботов по ETA',
   metric:'robot_eta_s',
   threshold:60,
   unit:'с',
   window_s:10,
   horizon_s:15,
   text:'Выбрать свободного робота с минимальным расчётным временем прибытия без конфликта проезда и при заряде выше порога.',
  },
 ];

 return {
  A:{
   copy:'A',
   mode:'advisory',
   rules,
   alerts:[
    {
     id:'A-ALT-1',
     rule_id:'R-PACK-QUEUE',
     zone_id:'PACKING_LIGHT_LINE',
     at_s:34,
     predicted_at_s:58,
     status:'confirmed',
     title:'Риск затора на линии упаковки PK03',
     text:'Очередь коробок на входе ветки PK03 растёт быстрее скорости упаковки.',
     why:{
      inputs:[
       {label:'Коробок на ленте',value:18,unit:'шт',source:'warehouse_motion.A.summary.belt_visible'},
       {label:'Темп прироста',value:0.32,unit:'кор/с',source:'dispatcher.A.window_30s.belt_rate'},
       {label:'Порог правила',value:0.25,unit:'кор/с',source:'rules.R-PACK-QUEUE.threshold'},
      ],
      rule:'R-PACK-QUEUE: темп прироста 0.32 > 0.25 кор/с за 30 с → порог затора через 24 с.',
      result:'Сформировано предупреждение в 00:34 (подтвердилось в 00:58 в зоне PACKING_LIGHT_LINE).',
     },
    },
    {
     id:'A-ALT-2',
     rule_id:'R-PICK-WAIT',
     zone_id:'SMALL_E',
     at_s:52,
     predicted_at_s:72,
     status:'active',
     title:'Перегрузка проходов отбора',
     text:'Тележки комплектовщиков накапливаются перед передачей из ряда SMALL_E.',
     why:{
      inputs:[
       {label:'Ожидание работников',value:24,unit:'%',source:'warehouse_motion.A.summary.workers_waiting'},
       {label:'Заказов в очереди',value:16,unit:'шт',source:'warehouse_motion.A.summary.tasks_waiting'},
      ],
      rule:'R-PICK-WAIT: workers_waiting_pct ≥ 20% в окне 20 с.',
      result:'Предупреждение для зоны SMALL_E в 00:52; порог ожидается в 01:12.',
     },
    },
    {
     id:'A-ALT-FUTURE',
     rule_id:'R-PACK-QUEUE',
     zone_id:'STAGE_OUT_S_EXPRESS',
     at_s:240,
     predicted_at_s:280,
     status:'active',
     title:'Будущее предупреждение (не должно попадать при t=85)',
     text:'Фильтруется по at_s <= t.',
     why:{inputs:[],rule:'future',result:'filtered'},
    },
   ],
   recommendations:[
    {
     id:'A-REC-1',
     at_s:36,
     zone_id:'PACKING_LIGHT_LINE',
     text:'Перевести 2 упаковщиков на ветку PK02 и разгрузить вход PK03.',
     applied:false,
     outcome:'В копии A решения не выполняются автоматически',
     why:{
      inputs:[
       {label:'Свободные посты',value:'PK02',source:'layout.zones.PACKING_LIGHT_LINE'},
       {label:'Очередь на PK03',value:18,unit:'кор.',source:'warehouse_motion.A.summary.belt_visible'},
      ],
      rule:'При риске затора на PK03 перераспределить поток на свободную ветку PK02.',
      result:'Подсказка показана в 00:36; в ручной копии A осталась без выполнения.',
     },
    },
   ],
   assignments:[],
   evaluation:{
    problems:[
     {problem_id:'late-inbound',zone_id:'STAGE_IN_N_W',title:'Опаздывает машина',red_at_s:0,warned_at_s:null,lead_s:null,reason:'Внешнее событие в 00:00 — нет предшествующего сигнала в очереди'},
     {problem_id:'gate-queue',zone_id:'STAGE_IN_W_BULK',title:'Затор у ворот',red_at_s:20,warned_at_s:5,lead_s:15,reason:null},
     {problem_id:'belt-jam',zone_id:'PACKING_LIGHT_LINE',title:'Конвейер остановлен',red_at_s:58,warned_at_s:34,lead_s:24,reason:null},
     {problem_id:'pick-overload',zone_id:'SMALL_E',title:'Отбор перегружен',red_at_s:72,warned_at_s:52,lead_s:20,reason:null},
     {problem_id:'oversize',zone_id:'LONG_E',title:'Груз не входит в ячейку',red_at_s:600,warned_at_s:null,lead_s:null,reason:'Габаритное несоответствие обнаруживается на проверке у стеллажа'},
    ],
   },
   source_kind:'visual_fixture',
   engine_operation:false,
  },
  second:{
   copy:'C',
   mode:'automatic',
   rules,
   alerts:[
    {
     id:'C-ALT-1',
     rule_id:'R-PACK-QUEUE',
     zone_id:'PACKING_LIGHT_LINE',
     at_s:34,
     predicted_at_s:58,
     status:'prevented',
     title:'Угроза затора на линии упаковки PK03',
     text:'Поток перенаправлен до заполнения буфера PK03.',
     why:{
      inputs:[
       {label:'Коробок на ленте',value:11,unit:'шт',source:'warehouse_motion.C.summary.belt_visible'},
       {label:'Запас буфера PK02',value:84,unit:'%',source:'robots.summary.working'},
      ],
      rule:'R-PACK-QUEUE: прогноз превышения порога 0.25 кор/с за 24 с.',
      result:'Автоматически включён обход через PK02 — затор предотвращён.',
     },
    },
   ],
   recommendations:[
    {
     id:'C-REC-1',
     at_s:36,
     zone_id:'PACKING_LIGHT_LINE',
     text:'Перенаправить поток коробок на пост PK02 и подключить манипулятор ARM-01.',
     applied:true,
     outcome:'очередь на PK03 стабилизирована за 16 с',
     why:{
      inputs:[
       {label:'Загрузка ARM-01',value:62,unit:'%',source:'robots.ARM-01.phase'},
       {label:'Очередь PK03',value:11,unit:'кор.',source:'warehouse_motion.C.summary.belt_visible'},
      ],
      rule:'В режиме C рекомендация применяется автоматически при свободном ресурсе.',
      result:'Команда исполнена в 00:36; тревога закрыта за 16 с.',
     },
    },
   ],
   assignments:[
    {
     task_id:'TASK-C-101',
     at_s:42,
     robot_id:'AMR-01',
     kind:'amr',
     action:'ST02 → Упаковка PK01',
     candidates:[
      {robot_id:'AMR-01',eta_s:14,outcome:'chosen'},
      {robot_id:'AMR-02',eta_s:21,outcome:'later-finish'},
      {robot_id:'AMR-03',eta_s:null,outcome:'needs-charge'},
      {robot_id:'AMR-04',eta_s:17,outcome:'path-conflict'},
     ],
     why:{
      inputs:[
       {label:'ETA AMR-01',value:14,unit:'с',source:'dispatcher.C.eta.AMR-01'},
       {label:'Заряд AMR-01',value:84,unit:'%',source:'robots.AMR-01.battery'},
       {label:'Резерв прохода',value:'свободен',source:'aisles.SMALL_E.lock'},
      ],
      rule:'R-ROBOT-ETA: минимальное время прибытия среди роботов без конфликта пути и с зарядом > 22%.',
      result:'Назначен AMR-01 (ETA 14 с); AMR-02 позже, AMR-04 конфликт пути, AMR-03 на зарядке.',
     },
    },
    {
     task_id:'TASK-C-102',
     at_s:60,
     robot_id:'AGV-01',
     kind:'agv',
     action:'Паллета HEAVY_W → Буфер B2B',
     candidates:[
      {robot_id:'AGV-01',eta_s:19.5,outcome:'chosen'},
      {robot_id:'AGV-02',eta_s:26,outcome:'later-finish'},
      {robot_id:'AGV-03',eta_s:null,outcome:'not-tried'},
     ],
     why:{
      inputs:[
       {label:'ETA AGV-01',value:19.5,unit:'с',source:'dispatcher.C.eta.AGV-01'},
       {label:'Заряд AGV-01',value:65,unit:'%',source:'robots.AGV-01.battery'},
      ],
      rule:'R-ROBOT-ETA: жадный выбор автономного погрузчика с наименьшим ETA.',
      result:'Назначен AGV-01 (ETA 19,5 с).',
     },
    },
   ],
   evaluation:null,
   source_kind:'visual_fixture',
   engine_operation:false,
  },
 };
}

function makeRobotsFixture(){
 return {
  copy:'C',
  assumptions:{amr_speed_m_s:1.4,charge_threshold:0.22},
  robots:[
   {id:'AMR-01',kind:'amr',position:[42,0,28],yaw:1.57,phase:'working',battery:0.84,task:{id:'T-101',release_s:40,action:'ST02 → PK01'}},
   {id:'AMR-02',kind:'amr',position:[56,0,19],yaw:0,phase:'with-picker',battery:0.72,task:{id:'T-102',release_s:55,action:'Сопровождение P04'}},
   {id:'AGV-01',kind:'agv',position:[24,0,44],yaw:3.14,phase:'yielding',battery:0.65,task:{id:'T-103',release_s:60,action:'Паллета HEAVY_W'}},
   {id:'ARM-01',kind:'arm',position:[96,0,14],yaw:0,phase:'working',battery:1.0,task:{id:'T-104',release_s:10,action:'Сортировка PK02'}},
   {id:'DRN-01',kind:'drone',position:[74,4.5,58],yaw:0.5,phase:'to-charge',battery:0.23,task:null},
   {id:'AMR-03',kind:'amr',position:[12,0,62],yaw:0,phase:'charging',battery:0.18,task:null},
   {id:'AMR-04',kind:'amr',position:[64,0,32],yaw:0,phase:'custom-calibration-phase',battery:0.91,task:null},
  ],
  summary:{working:3,yielding:1,charging:1,waiting:0},
  robot_events:[
   {at_s:58,zone_id:'PACKING_LIGHT_LINE',kind:'jam',resolved_at_s:74,action:'Поток перенаправлен на PK02'},
   {at_s:80,zone_id:'SMALL_E',kind:'yield',resolved_at_s:84,action:'AMR-02 уступил проход'},
   {at_s:82,zone_id:'STAGE_IN_W_BULK',kind:'gate-queue',resolved_at_s:null,action:'Ожидает окно буфера'},
   {at_s:140,zone_id:'HEAVY_W',kind:'reroute',resolved_at_s:150,action:'Будущее событие'},
  ],
  source_kind:'visual_fixture',
  engine_operation:false,
 };
}

function runUnitChecks(){
 const unitResults=[];

 // 1. Honest non-ready states
 for(const [label,snap,expectedState] of [
  ['null',null,'loading'],
  ['loading',{phase:'loading',t:0},'loading'],
  ['error',{phase:'error',t:85},'error'],
  ['empty-motion',{phase:'ready',t:85,warehouse_motion:null},'empty'],
 ]){
  const vm=computeControlTowerModel(snap,'A');
  assert.equal(vm.state,expectedState,`Non-ready state mismatch for ${label}`);
  assert(vm.stateMessage.length>10,`State message required for ${label}`);
  assert.deepEqual(vm.kpis,[]);
  assert.deepEqual(vm.alerts,[]);
  assert.deepEqual(vm.fleet,[]);
 }
 unitResults.push({case:'non-ready-honest-states',passed:true});

 // 2. Multiple shift moments for A and B (without robots)
 for(const t of [0,85,200,660,950,1500,1800]){
  const snap=makeSyntheticShiftSnapshot(t);
  const vmA=computeControlTowerModel(snap,'A');
  const vmA2=computeControlTowerModel(snap,'A');
  assert.deepEqual(vmA,vmA2,`Deterministic output at t=${t}`);
  assert.equal(vmA.state,'ready');
  assert.equal(vmA.copyCode,'A');
  assert.equal(vmA.secondCopyCode,'B');
  assert.equal(vmA.hasRobots,false);
  assert.equal(vmA.timeLabel,formatShiftClock(t));
  assertAllKpisValid(vmA.kpis,`A@${t}`);
  assert.equal(vmA.kpis.length,5,'5 base KPIs when robots absent');

  const kpiMap=Object.fromEntries(vmA.kpis.map(k=>[k.id,k]));
  assert.equal(kpiMap.tasks_waiting.value,snap.warehouse_motion.A.summary.tasks_waiting);
  assert.equal(kpiMap.late_orders.value,snap.warehouse_motion.A.summary.late_orders);
  assert.equal(kpiMap.movements_done.value,snap.warehouse_motion.A.summary.movements_done);
  assert.equal(kpiMap.workers_waiting_pct.value,Math.round(snap.warehouse_motion.A.summary.workers_waiting/72*100));
  assert.equal(kpiMap.active_problems.value,snap.warehouse_motion.A.active_problems.length);
  assert.equal(vmA.alerts.length,snap.warehouse_motion.A.active_problems.length);
  assert.equal(vmA.fleet.length,0);

  const vmB=computeControlTowerModel(snap,'B');
  assert.equal(vmB.copyCode,'B');
  assertAllKpisValid(vmB.kpis,`B@${t}`);
  assert.equal(vmB.kpis.length,5);
  assert.equal(vmB.alerts.length,0,'B has 0 active alerts without robots');
  assert.equal(vmB.fleet.length,0);
 }
 unitResults.push({case:'multi-timestamp-kpi-and-alerts',passed:true});

 // 3. Robots contract fixture (Copy C) + unknown phases + resolved/active events
 const robotsFixture=makeRobotsFixture();
 const snapC=makeSyntheticShiftSnapshot(85,{robots:robotsFixture});
 const vmC=computeControlTowerModel(snapC,'B');
 assert.equal(vmC.state,'ready');
 assert.equal(vmC.copyCode,'C');
 assert.equal(vmC.secondCopyCode,'C');
 assert.equal(vmC.hasRobots,true);
 assertAllKpisValid(vmC.kpis,'C@85');
 assert.equal(vmC.kpis.length,7,'5 base + 2 robot KPIs in C');
 const cMap=Object.fromEntries(vmC.kpis.map(k=>[k.id,k]));
 assert.equal(cMap.fleet_utilization_pct.value,Math.round(3/7*100));
 assert.equal(cMap.fleet_battery_pct.value,Math.round((0.84+0.72+0.65+1.0+0.23+0.18+0.91)/7*100));
 assert.equal(cMap.active_problems.value,1,'1 unresolved robot event at t=85');

 // Alerts in C at t=85: 1 unresolved SOS + 2 resolved OK, future t=140 excluded
 assert.equal(vmC.alerts.length,3);
 assert.equal(vmC.alerts.filter(a=>a.level==='ok').length,2);
 assert.equal(vmC.alerts.filter(a=>a.level==='sos').length,1);
 const resolvedJam=vmC.alerts.find(a=>a.zone_id==='PACKING_LIGHT_LINE');
 assert(resolvedJam&&resolvedJam.level==='ok'&&resolvedJam.reaction_s===16&&resolvedJam.action.includes('PK02'));

 // Fleet rows preserve unknown phases without crashing
 assert.equal(vmC.fleet.length,7);
 assert.equal(vmC.fleet.find(r=>r.id==='AMR-02').phaseLabel,'with-picker');
 assert.equal(vmC.fleet.find(r=>r.id==='DRN-01').phaseLabel,'to-charge');
 assert.equal(vmC.fleet.find(r=>r.id==='AMR-04').phaseLabel,'custom-calibration-phase');
 assert.equal(vmC.fleet.find(r=>r.id==='AMR-01').phaseLabel,'Работает');
 assert.equal(vmC.fleet.find(r=>r.id==='AGV-01').kindLabel,'Погрузчик');
 unitResults.push({case:'robots-contract-fixture-and-unknown-phases',passed:true});

 // 4. Edge cases: zero people, empty robots array, NaN/Infinity fields
 const edgeSnap={
  phase:'ready',
  t:Number.NaN,
  warehouse_motion:{
   A:{summary:{people:0,movements_done:Number.NaN,tasks_waiting:Infinity,workers_waiting:0,late_orders:-5},active_problems:[]},
   B:{summary:{people:0,movements_done:0,tasks_waiting:0,workers_waiting:0,late_orders:0},active_problems:[]},
  },
  robots:{
   copy:'C',
   robots:[{id:'R-BAD',kind:'experimental',position:[NaN,0,0],yaw:0,phase:'',battery:Number.NaN,task:null}],
   summary:{working:Number.NaN,yielding:0,charging:0,waiting:0},
   robot_events:[],
   source_kind:'visual_fixture',
   engine_operation:false,
  },
 };
 const edgeA=computeControlTowerModel(edgeSnap,'A');
 assertAllKpisValid(edgeA.kpis,'edge-A');
 const edgeC=computeControlTowerModel(edgeSnap,'B');
 assertAllKpisValid(edgeC.kpis,'edge-C');
 assert.equal(edgeC.fleet[0].batteryPct,null);
 assert.equal(edgeC.fleet[0].position,null);
 assert.equal(edgeC.fleet[0].kindLabel,'experimental');

 const emptyFleetSnap={...edgeSnap,robots:{...edgeSnap.robots,robots:[]}};
 const emptyFleetC=computeControlTowerModel(emptyFleetSnap,'B');
 assertAllKpisValid(emptyFleetC.kpis,'empty-fleet-C');
 assert.equal(emptyFleetC.kpis.find(k=>k.id==='fleet_utilization_pct').value,0);
 assert.equal(emptyFleetC.kpis.find(k=>k.id==='fleet_battery_pct').value,null);
 unitResults.push({case:'edge-cases-no-nan-infinity',passed:true});

 // 5. Dispatcher fixture extraction: A (advisory + evaluation) and C (automatic + assignments)
 const dispFixture=makeDispatcherFixture();
 const snapDisp=makeSyntheticShiftSnapshot(85,{robots:robotsFixture,dispatcher:dispFixture});
 const dispA=extractControlDispatcher(snapDisp,'A');
 const dispA2=extractControlDispatcher(snapDisp,'A');
 assert.deepEqual(dispA,dispA2,'Dispatcher extraction must be deterministic');
 assert(dispA,'Dispatcher A extracted');
 assert.equal(dispA.modeLabel,'Подсказки · не выполняются');
 assert.equal(dispA.modeTone,'advisory');
 assert.equal(dispA.alerts.length,2,'Future alert at_s=240 excluded at t=85');
 assert.equal(dispA.alerts[0].timingText,'предупреждение в 00:34 → ожидается в 00:58 (через 24 с)');
 assert.equal(dispA.alerts[0].statusLabel,'Подтверждён');
 assert.equal(dispA.alerts[0].why.inputs.length,3);
 assert.equal(dispA.recommendations.length,1);
 assert.equal(dispA.recommendations[0].statusLabel,'Упущено');
 assert.equal(dispA.showAssignments,false,'No robot assignments section in A');
 assert(dispA.evaluation,'Evaluation present in A');
 assert.equal(dispA.evaluation.summary.warnedEarly,3);
 assert.equal(dispA.evaluation.summary.predictable,3);
 assert.equal(dispA.evaluation.summary.unpredictable,2);
 assert.equal(dispA.evaluation.summary.text,'Предупреждено заранее: 3 из 5; без предвестника в модели: 2');

 const dispC=extractControlDispatcher(snapDisp,'B');
 assert(dispC,'Dispatcher C extracted for second copy');
 assert.equal(dispC.modeLabel,'Автоматически');
 assert.equal(dispC.modeTone,'automatic');
 assert.equal(dispC.alerts.length,1);
 assert.equal(dispC.alerts[0].statusLabel,'Предотвращён');
 assert.equal(dispC.recommendations[0].statusLabel,'Сделано: очередь на PK03 стабилизирована за 16 с');
 assert.equal(dispC.showAssignments,true);
 assert.equal(dispC.assignments.length,2);
 assert.equal(dispC.assignments[0].candidates.filter(c=>c.chosen).length,1);
 assert.equal(dispC.assignments[0].candidates[0].outcomeLabel,'Выбран');
 assert.equal(dispC.assignments[0].candidates[2].etaLabel,'—');
 assert.equal(dispC.assignments[0].candidates[2].outcomeLabel,'Нужен заряд');
 assert.equal(dispC.evaluation,null,'No evaluation table in C');
 unitResults.push({case:'dispatcher-fixture-A-and-C',passed:true});

 // 6. Dispatcher edge cases: empty arrays, unknown strings, nulls, evaluation math, >8 cap
 const nullDispSnap=makeSyntheticShiftSnapshot(85,{dispatcher:null});
 assert.equal(extractControlDispatcher(nullDispSnap,'A'),null);
 assert.equal(extractControlDispatcher(nullDispSnap,'B'),null);

 const secondNullSnap=makeSyntheticShiftSnapshot(85,{
  dispatcher:{A:dispFixture.A,second:null},
 });
 assert(extractControlDispatcher(secondNullSnap,'A')!==null);
 assert.equal(extractControlDispatcher(secondNullSnap,'B'),null);

 const emptyAndUnknownSnap=makeSyntheticShiftSnapshot(120,{
  dispatcher:{
   A:{
    copy:'A',
    mode:'shadow-audit',
    rules:[],
    alerts:[{
     id:'UNK-1',
     rule_id:'rule-custom-v9',
     zone_id:'UNKNOWN_ZONE_X',
     at_s:50,
     predicted_at_s:null,
     status:'escalated-manual',
     title:'Нестандартный прогноз',
     text:'Проверка неизвестных строк и null.',
     why:{inputs:[],rule:'custom-rule',result:'custom-result'},
    }],
    recommendations:[{
     id:'UNK-REC',
     at_s:55,
     zone_id:'UNKNOWN_ZONE_X',
     text:'Тестовая рекомендация',
     applied:true,
     outcome:null,
     why:{inputs:[{label:'x',value:Number.NaN,unit:'ед',source:'src.x'}],rule:'r',result:'ok'},
    }],
    assignments:[],
    evaluation:{problems:[]},
    source_kind:'visual_fixture',
    engine_operation:false,
   },
   second:{
    copy:'C',
    mode:'automatic',
    rules:[],
    alerts:[],
    recommendations:[],
    assignments:Array.from({length:10},(_,i)=>({
     task_id:`T-${i+1}`,
     at_s:10+i*5,
     robot_id:`SH-${i+1}`,
     kind:'shuttle',
     action:`Перевозка #${i+1}`,
     candidates:[{robot_id:`SH-${i+1}`,eta_s:null,outcome:'battery-swap-queued'}],
     why:{inputs:[],rule:'r',result:'res'},
    })),
    evaluation:null,
    source_kind:'visual_fixture',
    engine_operation:false,
   },
  },
 });
 const unkA=extractControlDispatcher(emptyAndUnknownSnap,'A');
 assert.equal(unkA.modeLabel,'shadow-audit','Unknown mode preserved as-is');
 assert.equal(unkA.alerts[0].statusLabel,'escalated-manual','Unknown alert status preserved as-is');
 assert.equal(unkA.alerts[0].ruleTitle,'rule-custom-v9','Unknown rule_id preserved as-is');
 assert.equal(unkA.alerts[0].predictedLabel,null);
 assert(unkA.alerts[0].timingText.includes('00:50'));
 assert.equal(unkA.recommendations[0].statusLabel,'Сделано','applied=true with null outcome handled');
 assert.equal(unkA.recommendations[0].why.inputs[0].valueText,'—','NaN input formatted safely');
 assert.equal(unkA.evaluation.summary.text,'Предупреждено заранее: 0 из 0; без предвестника в модели: 0');

 const unkC=extractControlDispatcher(emptyAndUnknownSnap,'B');
 assert.equal(unkC.alerts.length,0);
 assert.equal(unkC.recommendations.length,0);
 assert.equal(unkC.assignments.length,8,'Assignments capped to last 8');
 assert.equal(unkC.assignments[0].task_id,'T-3','Keeps latest 8 assignments');
 assert.equal(unkC.assignments[0].kindLabel,'shuttle','Unknown robot kind preserved as-is');
 assert.equal(unkC.assignments[0].candidates[0].outcomeLabel,'battery-swap-queued','Unknown candidate outcome preserved as-is');
 assert.equal(unkC.assignments[0].candidates[0].etaLabel,'—');

 // Explicit evaluation summary math check (warned early vs missed vs late vs unpredictable vs derived lead)
 const evalCheck=computeDispatcherEvaluationSummary([
  {problem_id:'p1',zone_id:'SMALL_E',title:'P1',red_at_s:100,warned_at_s:70,lead_s:30,reason:null},
  {problem_id:'p2',zone_id:'SMALL_E',title:'P2',red_at_s:120,warned_at_s:95,lead_s:null,reason:null}, // derived lead=+25
  {problem_id:'p3',zone_id:'SMALL_E',title:'P3',red_at_s:140,warned_at_s:140,lead_s:0,reason:null}, // not early
  {problem_id:'p4',zone_id:'SMALL_E',title:'P4',red_at_s:160,warned_at_s:null,lead_s:null,reason:null}, // predictable but missed
  {problem_id:'p5',zone_id:'SMALL_E',title:'P5',red_at_s:0,warned_at_s:null,lead_s:null,reason:'Внешняя причина'}, // unpredictable
 ]);
 assert.equal(evalCheck.summary.warnedEarly,2);
 assert.equal(evalCheck.summary.predictable,4);
 assert.equal(evalCheck.summary.unpredictable,1);
 assert.equal(evalCheck.summary.text,'Предупреждено заранее: 2 из 5; без предвестника в модели: 1');
 assert.equal(evalCheck.problems[1].leadLabel,'+25 с');
 unitResults.push({case:'dispatcher-empty-unknown-nulls-and-eval-math',passed:true});

 return unitResults;
}

async function runBrowserChecks(){
 const parsed=new URL(origin);
 assert(parsed.protocol==='http:'&&parsed.hostname==='127.0.0.1','Localhost HTTP preview origin required');
 await mkdir(shotsDir,{recursive:true});

 const browserResults=[];
 const pageErrors=[];
 const consoleErrors=[];

 const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']});
 try{
  const context=await browser.newContext({viewport:{width:1920,height:1080},reducedMotion:'reduce'});
  await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort('blockedbyclient'));
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>pageErrors.push(e.message));
  page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text());});

  const frames=()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const snap=async()=>JSON.parse(await page.evaluate(()=>JSON.stringify(window.__QOIMA_TWIN_V3__.snapshot())));
  const region=()=>page.evaluate(()=>window.__QOIMA_TWIN_V3__.region());

  await page.goto(origin+'/twin-v3.html',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>window.__QOIMA_TWIN_V3__?.snapshot().phase==='ready',null,{timeout:30000});
  await frames();

  // 1. Open panel from dock button
  const ctBtn=page.locator('#tw-ct-btn');
  await ctBtn.waitFor({state:'visible'});
  assert.equal(await ctBtn.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#tw-ct').getAttribute('data-open'),'false');

  await ctBtn.click();
  await frames();
  assert.equal(await ctBtn.getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('#tw-ct').getAttribute('data-open'),'true');
  const panelText=await page.locator('#tw-ct').innerText();
  const fleetText=await page.locator('#tw-ct [data-ct-fleet-body]').innerText();
  const kpiText=await page.locator('#tw-ct [data-ct-kpi-grid]').innerText();
  assert(panelText.includes('Центр управления'),'Header title present');
  assert(panelText.includes('Синтетическая модель · демонстрация'),'Honest demo badge present');
  assert(panelText.includes('Измерено моделью'),'Measured provenance badge present');
  assert(kpiText.includes('Заказы в очереди')&&kpiText.includes('Работники в ожидании'),'KPI labels visible');
  assert(fleetText.includes(FLEET_EMPTY_HINT),`Fleet empty hint missing. Got: ${fleetText}`);
  browserResults.push({case:'open-from-dock-and-honest-labels',passed:true});

  // 2. Live KPI parity against twinControlKpi.ts at t=85 and t=950, plus copy switch A <-> B
  for(const t of [85,950]){
   await page.evaluate(sec=>window.__QOIMA_TWIN_V3__.seek(sec),t);
   await frames();
   const s=await snap();
   const expectedA=extractControlKpis(s,'A');
   for(const k of expectedA){
    const val=await page.locator(`#tw-ct .tw-ct-kpi[data-kpi-id="${k.id}"] [data-kpi-val]`).innerText();
    assert.equal(val,k.display,`DOM KPI ${k.id} mismatch at t=${t}: got ${val}, want ${k.display}`);
   }
  }
  await page.evaluate(()=>window.__QOIMA_TWIN_V3__.seek(85));
  await frames();

  // Screenshot 1 (stage2 check preserved without overwriting stage2-shots)
  // Expand KPI formula & source detail
  const waitTile=page.locator('#tw-ct .tw-ct-kpi[data-kpi-id="workers_waiting_pct"]');
  await waitTile.click();
  await frames();
  assert.equal(await waitTile.getAttribute('aria-expanded'),'true');
  const detailText=await page.locator('#tw-ct-kpi-detail').innerText();
  assert(detailText.includes('warehouse_motion.A.summary.workers_waiting'),'Source field path shown');
  assert(detailText.includes('workers_waiting / people'),'Formula shown');
  await page.locator('#tw-ct [data-ct-kpi-close]').click();
  await frames();
  assert.equal(await waitTile.getAttribute('aria-expanded'),'false');
  browserResults.push({case:'live-kpi-parity-and-formula-detail',passed:true});

  // 3. Copy switch A -> B -> A
  const btnB=page.locator('#tw-ct [data-ct-copy="B"]');
  const btnA=page.locator('#tw-ct [data-ct-copy="A"]');
  await btnB.click();
  await frames();
  assert.equal(await btnB.getAttribute('aria-pressed'),'true');
  assert.equal(await btnA.getAttribute('aria-pressed'),'false');
  const sB=await snap();
  for(const k of extractControlKpis(sB,'B')){
   const val=await page.locator(`#tw-ct .tw-ct-kpi[data-kpi-id="${k.id}"] [data-kpi-val]`).innerText();
   assert.equal(val,k.display,`Copy B KPI ${k.id} mismatch`);
  }
  assert((await page.locator('#tw-ct [data-ct-fleet-body]').innerText()).includes(FLEET_EMPTY_HINT));
  await btnA.click();
  await frames();
  assert.equal(await btnA.getAttribute('aria-pressed'),'true');
  browserResults.push({case:'copy-switch-A-B',passed:true});

  // 4. Alerts feed in A: click alert moves camera to zone + filter pills + section collapse
  const alertsBefore=await page.locator('#tw-ct .tw-ct-alert').count();
  const expectedAlerts=extractControlAlerts(await snap(),'A');
  assert.equal(alertsBefore,expectedAlerts.length,'DOM alerts count matches model');
  assert(alertsBefore>=3,'Multiple active alerts at t=85');

  const camBefore=(await snap()).motion.camera;
  const firstAlert=page.locator('#tw-ct .tw-ct-alert[data-zone="PACKING_LIGHT_LINE"]').first();
  await firstAlert.click();
  await frames();
  const camAfter=(await snap()).motion.camera;
  const movedDist=Math.hypot(
   camAfter.target[0]-camBefore.target[0],
   camAfter.target[2]-camBefore.target[2],
  );
  assert(movedDist>5||Math.abs(camAfter.span-camBefore.span)>10,`Clicking alert must move camera (dist=${movedDist}, dSpan=${Math.abs(camAfter.span-camBefore.span)})`);
  assert.equal(await firstAlert.getAttribute('aria-pressed'),'true');

  // Filter SOS only
  await page.locator('#tw-ct [data-ct-filter="sos"]').click();
  await frames();
  const sosCount=await page.locator('#tw-ct .tw-ct-alert').count();
  assert.equal(sosCount,expectedAlerts.filter(a=>a.level==='sos').length);
  await page.locator('#tw-ct [data-ct-filter="all"]').click();
  await frames();

  // Collapse & expand fleet section
  const fleetHead=page.locator('#tw-ct [data-ct-collapse="fleet"]');
  await fleetHead.click();
  assert.equal(await fleetHead.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#tw-ct-sec-fleet').isHidden(),true);
  await fleetHead.click();
  assert.equal(await fleetHead.getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('#tw-ct-sec-fleet').isVisible(),true);
  browserResults.push({case:'alerts-camera-fly-filter-and-collapse',passed:true,movedDist:Math.round(movedDist*10)/10,spanBefore:Math.round(camBefore.span),spanAfter:Math.round(camAfter.span)});

  // 4b. Dispatcher section on the real dispatcher block (stage-3 core): the UI must show exactly what the snapshot holds.
  const clock=s=>{const v=Math.max(0,Math.round(s));return `${String(Math.floor(v/60)).padStart(2,'0')}:${String(v%60).padStart(2,'0')}`;};
  const attr=v=>v.replace(/"/g,'\\"');
  await page.locator('button[data-copy="C"]').click();
  await page.waitForFunction(()=>{const s=window.__QOIMA_TWIN_V3__?.snapshot();return s?.robots?.copy==='C'&&!!s?.dispatcher?.second;},null,{timeout:90000});
  await page.evaluate(()=>window.__QOIMA_TWIN_V3__.seek(320));
  await frames();
  const realA=(await snap()).dispatcher.A;
  assert(realA.alerts.length>=2&&realA.recommendations.length>=1&&realA.evaluation,'Real dispatcher A has decisions at 05:20');

  const dispSec=page.locator('#tw-ct [data-ct-section="dispatcher"]');
  const dispHead=page.locator('#tw-ct [data-ct-collapse="dispatcher"]');
  const dispTextA=await dispSec.innerText();
  assert(dispTextA.includes('Диспетчер (правила)'),'Dispatcher section title visible');
  assert(dispTextA.includes('Измерено моделью'),'Measured provenance tag visible on dispatcher');
  assert(!/ИИ предсказал/i.test(dispTextA),'Must never claim AI predicted');
  assert(dispTextA.includes('Подсказки · не выполняются'),'Advisory mode badge in A');
  for(const al of realA.alerts){
   assert(dispTextA.includes(al.title),'Alert shown: '+al.title);
   if(al.predicted_at_s!==null)assert(dispTextA.includes(`предупреждение в ${clock(al.at_s)} → ожидается в ${clock(al.predicted_at_s)}`),'Forecast timing line for '+al.id);
  }
  assert(dispTextA.includes('Упущено'),'Missed recommendation label in A');
  const evalRows=realA.evaluation.problems,warnedN=evalRows.filter(p=>p.lead_s!==null).length,noSignal=evalRows.filter(p=>p.lead_s===null).length;
  assert(dispTextA.includes(`Предупреждено заранее: ${warnedN} из ${evalRows.length}; без предвестника в модели: ${noSignal}`),'Evaluation summary matches the dispatcher data');
  assert(dispTextA.includes(evalRows.find(p=>p.reason).reason),'Unpredictable reason visible in A');

  // Collapse and re-expand dispatcher section
  await dispHead.click();
  assert.equal(await dispHead.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#tw-ct-sec-dispatcher').isHidden(),true);
  await dispHead.click();
  assert.equal(await dispHead.getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('#tw-ct-sec-dispatcher').isVisible(),true);

  if(await page.locator('#tw-home').isVisible()){await page.locator('#tw-home').click();await frames();}
  await page.evaluate(()=>{const panel=document.getElementById('tw-ct'),sec=panel?.querySelector('[data-ct-section="dispatcher"]');if(panel&&sec)panel.scrollTop=Math.max(0,sec.offsetTop-8);});
  await frames();
  await page.screenshot({path:path.join(shotsDir,'stage3-dispatcher-copy-a.png')});

  // Forecast click moves the camera to the warned zone
  if(await page.locator('#tw-home').isVisible()){await page.locator('#tw-home').click();await frames();}
  const focusAlert=realA.alerts.find(a=>a.zone_id==='HEAVY_W')??realA.alerts[0];
  const dispCamBefore=(await snap()).motion.camera;
  const dispForecastBtn=page.locator(`#tw-ct [data-disp-alert="${attr(focusAlert.id)}"] [data-disp-focus-zone="${focusAlert.zone_id}"]`);
  await dispForecastBtn.scrollIntoViewIfNeeded();
  await dispForecastBtn.click();
  await frames();
  const dispCamAfter=(await snap()).motion.camera;
  const dispMovedDist=Math.hypot(dispCamAfter.target[0]-dispCamBefore.target[0],dispCamAfter.target[2]-dispCamBefore.target[2]);
  assert(dispMovedDist>5||Math.abs(dispCamAfter.span-dispCamBefore.span)>10,`Clicking dispatcher forecast must move camera (dist=${dispMovedDist})`);

  // «Почему?»: three steps with the real inputs, and it survives refreshes
  const whyBtnA=page.locator(`#tw-ct [data-disp-alert="${attr(focusAlert.id)}"] .tw-ct-why-btn`);
  assert.equal(await whyBtnA.getAttribute('aria-expanded'),'false');
  await whyBtnA.click();
  await frames();
  assert.equal(await whyBtnA.getAttribute('aria-expanded'),'true');
  const whyBodyA=page.locator('#'+await whyBtnA.getAttribute('aria-controls'));
  assert.equal(await whyBodyA.isVisible(),true);
  const whyTextA=await whyBodyA.innerText();
  assert(/входные данные/i.test(whyTextA)&&/правило/i.test(whyTextA)&&/результат/i.test(whyTextA),'3-step Why structure shown');
  for(const input of focusAlert.why.inputs)assert(whyTextA.includes(input.label),'Why input shown: '+input.label);
  assert(whyTextA.includes(focusAlert.why.inputs[0].source),'Input source path shown');

  const whyRecBtn=page.locator(`#tw-ct [data-disp-rec="${attr(realA.recommendations[0].id)}"] .tw-ct-why-btn`);
  await whyRecBtn.focus();
  await page.keyboard.press('Enter');
  await frames();
  assert.equal(await whyRecBtn.getAttribute('aria-expanded'),'true');

  await whyBtnA.scrollIntoViewIfNeeded();
  await frames();
  await page.screenshot({path:path.join(shotsDir,'stage3-dispatcher-why-open.png')});

  await page.evaluate(()=>{const a=window.__QOIMA_TWIN_V3__;a.seek(321);a.seek(322);a.setPlaying(true);});
  await page.waitForTimeout(350);
  await page.evaluate(()=>window.__QOIMA_TWIN_V3__.setPlaying(false));
  await frames();
  assert.equal(await whyBtnA.getAttribute('aria-expanded'),'true','Alert Why? must stay open after refresh/playback');
  assert.equal(await whyBodyA.isVisible(),true,'Alert Why? body must stay visible after refresh/playback');
  assert.equal(await whyRecBtn.getAttribute('aria-expanded'),'true','Rec Why? must stay open after refresh/playback');

  // Copy C: automatic mode, applied system reactions, real robot assignments with candidates
  await page.evaluate(()=>window.__QOIMA_TWIN_V3__.seek(320));
  await btnB.click();
  await frames();
  assert.equal(await btnB.innerText(),'C','Second copy toggle shows C');
  const realC=(await snap()).dispatcher.second;
  assert(realC&&realC.assignments.length>0&&realC.recommendations.length>0,'Real dispatcher C has assignments and reactions at 05:20');
  const dispTextC=await dispSec.innerText();
  assert(dispTextC.includes('Автоматически'),'Automatic mode badge in C');
  for(const r of realC.recommendations){assert(dispTextC.includes(r.text),'Applied reaction shown: '+r.text);if(r.outcome)assert(dispTextC.includes(r.outcome),'Outcome shown: '+r.outcome);}
  assert(/назначения роботов/i.test(dispTextC),'Robot assignments section in C');
  const asg=realC.assignments[0];
  assert(dispTextC.includes(asg.robot_id)&&dispTextC.includes('Выбран'),'Assignment with chosen candidate shown in C');
  assert.equal(await page.locator(`#tw-ct [data-disp-asgn="${attr(asg.task_id)}"] .tw-ct-dcand[data-chosen="true"]`).count(),1,'Chosen candidate highlighted');
  assert.equal(await page.locator('#tw-ct [data-disp-sub="evaluation"]').count(),0,'Evaluation table not shown in C');

  const whyAsgnBtn=page.locator(`#tw-ct [data-disp-asgn="${attr(asg.task_id)}"] .tw-ct-why-btn`);
  await whyAsgnBtn.click();
  await frames();
  assert.equal(await whyAsgnBtn.getAttribute('aria-expanded'),'true');
  assert((await page.locator('#'+await whyAsgnBtn.getAttribute('aria-controls')).innerText()).includes(asg.why.result),'Assignment Why? shows the decision result');
  await page.evaluate(()=>window.__QOIMA_TWIN_V3__.seek(321));
  await frames();
  assert.equal(await whyAsgnBtn.getAttribute('aria-expanded'),'true','Assignment Why? stays open after refresh');
  await whyAsgnBtn.click();
  await frames();

  if(await page.locator('#tw-home').isVisible()){await page.locator('#tw-home').click();await frames();}
  await page.evaluate(()=>{const panel=document.getElementById('tw-ct'),sec=panel?.querySelector('[data-ct-section="dispatcher"]');if(panel&&sec)panel.scrollTop=Math.max(0,sec.offsetTop-8);});
  await frames();
  await page.screenshot({path:path.join(shotsDir,'stage3-dispatcher-copy-c.png')});

  await btnA.click();
  await frames();
  browserResults.push({case:'dispatcher-real-A-C-why-camera-and-refresh',passed:true,movedDist:Math.round(dispMovedDist*10)/10,alertsA:realA.alerts.length,assignmentsC:realC.assignments.length});

  // 5. Non-overlap across 3 desktop viewports x 4 view modes
  const layoutMatrix=[];
  for(const vp of [
   {width:1920,height:1080},
   {width:1536,height:864},
   {width:1366,height:768},
  ]){
   await page.setViewportSize(vp);
   await frames();
   // Return to overview first
   await page.evaluate(()=>window.__QOIMA_TWIN_V3__.setMode('side'));
   await frames();
   if(await page.locator('#tw-home').isVisible()){
    await page.locator('#tw-home').click();
    await frames();
   }

   for(const viewMode of ['side','swipe','top','home']){
    if(viewMode==='side'){
     await page.locator('.tw-modeseg [data-mode="side"]').click();
    }else if(viewMode==='swipe'){
     await page.locator('.tw-modeseg [data-mode="swipe"]').click();
    }else if(viewMode==='top'){
     await page.locator('.tw-modeseg [data-mode="side"]').click();
     await frames();
     await page.locator('#tw-plan').click();
    }else if(viewMode==='home'){
     await page.locator('#tw-home').click();
    }
    await frames();

    const panelBox=await page.locator('#tw-ct').boundingBox();
    const dockBox=await page.locator('.tw-dock').boundingBox();
    const brandBox=await page.locator('#tw-menu-btn').boundingBox();
    const sceneReg=await region();
    const scrollW=await page.evaluate(()=>document.documentElement.scrollWidth);
    const panelOverflow=await page.evaluate(()=>{const el=document.getElementById('tw-ct');return el?el.scrollWidth-el.clientWidth:0;});

    assert(panelBox&&dockBox&&brandBox&&sceneReg,`Boxes missing at ${vp.width}x${vp.height} ${viewMode}`);
    const panelRight=panelBox.x+panelBox.width;
    const panelBottom=panelBox.y+panelBox.height;
    const gapToScene=sceneReg.x-panelRight;

    assert(gapToScene>=11.5,`Panel-to-scene gap must be >= 12px at ${vp.width}x${vp.height} (${viewMode}): gap=${gapToScene}, panelRight=${panelRight}, sceneX=${sceneReg.x}`);
    assert(panelBottom<=dockBox.y+0.5,`Panel overlaps dock at ${vp.width}x${vp.height} (${viewMode}): panelBottom=${panelBottom}, dockY=${dockBox.y}`);
    assert(panelBox.y>=brandBox.y+brandBox.height-0.5,`Panel overlaps brand button at ${vp.width}x${vp.height} (${viewMode})`);
    assert(scrollW<=vp.width+1,`Horizontal overflow at ${vp.width}x${vp.height} (${viewMode}): scrollWidth=${scrollW}`);
    assert(panelOverflow<=1,`Panel horizontal overflow at ${vp.width}x${vp.height} (${viewMode}): overflow=${panelOverflow}`);

    layoutMatrix.push({
     viewport:`${vp.width}x${vp.height}`,
     mode:viewMode,
     panel:{x:Math.round(panelBox.x),y:Math.round(panelBox.y),w:Math.round(panelBox.width),h:Math.round(panelBox.height),right:Math.round(panelRight)},
     scene:{x:Math.round(sceneReg.x),y:Math.round(sceneReg.y),w:Math.round(sceneReg.w),h:Math.round(sceneReg.h)},
     gap_to_scene_px:Math.round(gapToScene),
    });
   }

   if(vp.width===1366){
    await page.locator('#tw-ct [data-ct-section="dispatcher"]').scrollIntoViewIfNeeded();
    await frames();
    await page.screenshot({path:path.join(shotsDir,'stage3-dispatcher-1366x768.png')});
   }
  }
  browserResults.push({case:'non-overlap-3-viewports-4-modes',passed:true,matrix_checks:layoutMatrix.length,layoutMatrix});

  // Close panel via button
  await ctBtn.click();
  await frames();
  assert.equal(await ctBtn.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#tw-ct').getAttribute('data-open'),'false');
  browserResults.push({case:'close-panel',passed:true});
 }finally{
  await browser.close();
 }

 assert.deepEqual(pageErrors,[],`Page errors: ${JSON.stringify(pageErrors)}`);
 assert.deepEqual(consoleErrors,[],`Console errors: ${JSON.stringify(consoleErrors)}`);
 return {browserResults,pageErrors,consoleErrors};
}

const unitResults=runUnitChecks();
if(unitOnly){
 console.log(JSON.stringify({passed:true,unit_only:true,unit_cases:unitResults.length,unitResults},null,2));
 process.exit(0);
}

const browserReport=await runBrowserChecks();
console.log(JSON.stringify({
 passed:true,
 origin,
 unit_cases:unitResults.length,
 browser_cases:browserReport.browserResults.length,
 page_errors:browserReport.pageErrors.length,
 console_errors:browserReport.consoleErrors.length,
 shots_dir:path.relative(root,shotsDir).replaceAll('\\','/'),
 unitResults,
 browserResults:browserReport.browserResults.map(r=>r.layoutMatrix?{case:r.case,passed:r.passed,matrix_checks:r.matrix_checks,sample:r.layoutMatrix.filter(m=>m.mode==='side'||m.mode==='top')}:r),
},null,2));
