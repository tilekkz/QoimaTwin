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
 extractControlAlerts,
 extractControlFleet,
 extractControlKpis,
 FLEET_EMPTY_HINT,
 formatShiftClock,
}=await import('../src/adaptive-v3/twin/twinControlKpi.ts');
const {sampleAtmosphere}=await import('../src/adaptive-v3/twin/twinScenario.ts');
const {SHIFT_PROBLEMS}=await import('../src/adaptive-v3/twin/twinShiftProblems.ts');

const frontend=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=path.dirname(frontend);
const shotsDir=path.join(root,'work/ai-stage0/stage2-shots');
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

function makeSyntheticShiftSnapshot(t,{robots=null}={}){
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
  source_kind:'visual_fixture',
  engine_operation:false,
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

  // Screenshot 1: 1920x1080 panel open in Copy A
  await page.screenshot({path:path.join(shotsDir,'ct-1920x1080.png')});

  // Expand KPI formula & source detail
  const waitTile=page.locator('#tw-ct .tw-ct-kpi[data-kpi-id="workers_waiting_pct"]');
  await waitTile.click();
  await frames();
  assert.equal(await waitTile.getAttribute('aria-expanded'),'true');
  const detailText=await page.locator('#tw-ct-kpi-detail').innerText();
  assert(detailText.includes('warehouse_motion.A.summary.workers_waiting'),'Source field path shown');
  assert(detailText.includes('workers_waiting / people'),'Formula shown');
  await page.screenshot({path:path.join(shotsDir,'ct-kpi-formula.png')});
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
  await page.screenshot({path:path.join(shotsDir,'ct-alerts-copy-a.png')});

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

    assert(panelBox&&dockBox&&brandBox&&sceneReg,`Boxes missing at ${vp.width}x${vp.height} ${viewMode}`);
    const panelRight=panelBox.x+panelBox.width;
    const panelBottom=panelBox.y+panelBox.height;
    const gapToScene=sceneReg.x-panelRight;

    assert(panelRight<=sceneReg.x+0.5,`Panel overlaps warehouse scene at ${vp.width}x${vp.height} (${viewMode}): panelRight=${panelRight}, sceneX=${sceneReg.x}`);
    assert(panelBottom<=dockBox.y+0.5,`Panel overlaps dock at ${vp.width}x${vp.height} (${viewMode}): panelBottom=${panelBottom}, dockY=${dockBox.y}`);
    assert(panelBox.y>=brandBox.y+brandBox.height-0.5,`Panel overlaps brand button at ${vp.width}x${vp.height} (${viewMode})`);
    assert(scrollW<=vp.width+1,`Horizontal overflow at ${vp.width}x${vp.height} (${viewMode}): scrollWidth=${scrollW}`);

    layoutMatrix.push({
     viewport:`${vp.width}x${vp.height}`,
     mode:viewMode,
     panel:{x:Math.round(panelBox.x),y:Math.round(panelBox.y),w:Math.round(panelBox.width),h:Math.round(panelBox.height),right:Math.round(panelRight)},
     scene:{x:Math.round(sceneReg.x),y:Math.round(sceneReg.y),w:Math.round(sceneReg.w),h:Math.round(sceneReg.h)},
     gap_to_scene_px:Math.round(gapToScene),
    });
   }

   if(vp.width===1366){
    await page.screenshot({path:path.join(shotsDir,'ct-1366x768.png')});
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
