import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import ts from 'typescript';

registerHooks({resolve(specifier,context,next){
  if(specifier.startsWith('.')&&context.parentURL){
    const url=new URL(specifier+'.ts',context.parentURL);
    if(url.protocol==='file:'&&existsSync(url))return {url:url.href,shortCircuit:true};
  }
  return next(specifier,context);
},load(url,context,next){
  if(url.startsWith('file:')&&url.endsWith('.ts')){
    const source=readFileSync(new URL(url),'utf8');
    const {outputText}=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}});
    return {format:'module',source:outputText,shortCircuit:true};
  }
  if(url.startsWith('file:')&&url.endsWith('.json')&&url.includes('/src/')){
    const result=next(url,{...context,importAttributes:{type:'json'}});
    return {format:'module',source:'export default '+String(result.source),shortCircuit:true};
  }
  return next(url,context);
}});

const front=fileURLToPath(new URL('..',import.meta.url));
const data=async file=>readFile(path.join(front,'public/data',file),'utf8');
const {adaptWarehouseV3}=await import('../src/adaptive-v3/warehouseAdapter.ts');
const {validateRoutePolicy}=await import('../src/adaptive-v3/warehouseRouting.ts');
const {createBlockRebuildWarehouseLayoutPlan}=await import('../src/adaptive-v3/warehouseLayoutPlan.ts');
const {validateWarehouseLayoutPlanAccess}=await import('../src/adaptive-v3/warehouseLayoutAccess.ts');
const {createTwinShiftGenerator}=await import('../src/adaptive-v3/twin/twinShift.ts');
const {createTwinRobots,ROBOT_ASSUMPTIONS}=await import('../src/adaptive-v3/twin/twinRobots.ts');
const texts={fixture:await data('v3/warehouse-fixture-v3.json'),layout:await data('adaptive-v3/layout-manifest.json'),
  registry:await data('v3/worker-registry-v3.json'),profiles:await data('v3/worker-profiles-v3.json')};
const sha=s=>createHash('sha256').update(s).digest('hex');
const bundle=await adaptWarehouseV3(texts);
texts.policy=await data('v3/route-policy-v3.json');
const policy=await validateRoutePolicy(texts.policy,bundle);
const layout=await createBlockRebuildWarehouseLayoutPlan(bundle,texts);
const access=await validateWarehouseLayoutPlanAccess(bundle,layout);
assert(access.ok,access.reasons.join(','));
const shift=createTwinShiftGenerator(bundle,policy,layout,access);
console.time('robot-schedule');
const generator=createTwinRobots(bundle,layout,shift);
console.timeEnd('robot-schedule');
// ---- Dispatcher (M3) checks: pure, no browser ----
const D=await import('../src/adaptive-v3/twin/twinDispatcher.ts');
const {SHIFT_PROBLEMS}=await import('../src/adaptive-v3/twin/twinShiftProblems.ts');
const json=v=>JSON.stringify(v);

// 1. Robot schedule is unchanged by the decision log (hash of every pose every 3 s, recorded at 368c52c).
{const h=createHash('sha256');for(let t=0;t<=1800;t+=3)h.update(json(generator.at(t).robots.map(r=>[r.id,r.position,r.phase,r.battery,r.task?.id])));
 assert.equal(h.digest('hex').slice(0,16),'b1b1524b8502d1bc','robot schedule changed');}

// 2. Determinism: the same input gives the same decisions.
const A=D.createDispatcherTimeline(bundle,shift,'A'),B=D.createDispatcherTimeline(bundle,shift,'B');
assert.equal(sha(json(A)),sha(json(D.createDispatcherTimeline(bundle,shift,'A'))),'A timeline not deterministic');
assert.equal(sha(json(B)),sha(json(D.createDispatcherTimeline(bundle,shift,'B'))),'B timeline not deterministic');

// 3. Causality: freeze the model after T; every warning issued up to T must be identical.
const issued=a=>json({id:a.id,rule:a.rule_id,zone:a.zone_id,zones:a.zone_ids,at:a.at_s,predicted:a.predicted_at_s,title:a.title,text:a.text,why:a.why});
const issuedRec=r=>json(r);
for(const T of [25,45,100,320,600,1000]){
 const frozen={...shift,sample:(v,t)=>shift.sample(v,Math.min(t,T))};
 for(const [v,full] of [['A',A],['B',B]]){
  const cut=D.createDispatcherTimeline(bundle,frozen,v);
  assert.deepEqual(cut.alerts.filter(a=>a.at_s<=T).map(issued),full.alerts.filter(a=>a.at_s<=T).map(issued),`alert at ≤${T}s depends on the future (${v})`);
  assert.deepEqual(cut.recommendations.filter(r=>r.at_s<=T).map(issuedRec),full.recommendations.filter(r=>r.at_s<=T).map(issuedRec),`recommendation at ≤${T}s depends on the future (${v})`);
 }
}
// The authored incident list is read only by the scoring function.
{const src=readFileSync(path.join(front,'src/adaptive-v3/twin/twinDispatcher.ts'),'utf8'),body=src.slice(src.indexOf('export function* buildDispatcherTimeline'),src.indexOf('export function evaluateForecasts'));
 assert(!body.includes('SHIFT_PROBLEMS')&&!body.includes('sampleAtmosphere'),'forecast pass reads authored incidents');}

// 4. Every decision explains itself; every number is finite.
const whyOk=(w,where)=>{assert(w&&w.inputs.length>0&&w.rule.length>10&&w.result.length>3,'missing Почему? at '+where);
 for(const i of w.inputs){assert(i.label&&i.source,'input without label/source at '+where);if(typeof i.value==='number')assert(Number.isFinite(i.value),'non-finite input at '+where);}};
for(const tl of [A,B]){for(const a of tl.alerts){whyOk(a.why,a.id);assert(['confirmed','expired'].includes(a.status)||a.rule_id==='late-orders-growth','unsettled event alert '+a.id);}
 for(const r of tl.recommendations)whyOk(r.why,r.id);}

// 5. Acceptance: warning before the red zone wherever the model has a measurable precursor.
const ev=D.evaluateForecasts(A.alerts),byId=Object.fromEntries(ev.problems.map(p=>[p.problem_id,p]));
assert.equal(ev.problems.length,SHIFT_PROBLEMS.length);
for(const p of ev.problems){assert((p.lead_s===null)===(p.reason!==null),'each problem is either warned or explained: '+p.problem_id);if(p.lead_s!==null)assert(p.lead_s>0&&p.warned_at_s<p.red_at_s);}
assert.equal(byId['forklift-block'].lead_s,130);assert.equal(byId['late-orders'].lead_s,840);assert.equal(byId['second-wave'].lead_s,1140);
const warned=ev.problems.filter(p=>p.lead_s!==null).length;

// 6. Snapshot blocks at time t show only what was decided by t; C assignments come from the real log.
for(const t of [0,30,61,175,200,900,1800]){
 const a=D.dispatcherBlockA(A,ev,t);assert(a.alerts.every(x=>x.at_s<=t)&&a.recommendations.every(x=>x.at_s<=t));
 for(const x of a.alerts)if(x.settled_s===null||x.settled_s>t)assert.equal(x.status,'active','status leaks the future at '+t);
 const c=D.dispatcherBlockC(B,generator.decisions,t);assert(c.assignments.length<=8);
 for(const s of c.assignments){whyOk(s.why,s.task_id);assert(s.at_s<=t);assert.equal(s.candidates.filter(k=>k.outcome==='chosen').length,1);assert.equal(s.candidates.find(k=>k.outcome==='chosen').robot_id,s.robot_id);}
 for(const r of c.recommendations){whyOk(r.why,r.id);assert(r.applied);}
}
assert(generator.decisions.length>300,'decision log present');

console.log(JSON.stringify({passed:true,alerts:{A:A.alerts.length,B:B.alerts.length},recommendations:{A:A.recommendations.length},decisions:generator.decisions.length,
 warned_before_red:`${warned}/${ev.problems.length}`,leads:Object.fromEntries(ev.problems.filter(p=>p.lead_s!==null).map(p=>[p.problem_id,p.lead_s])),
 causality_cuts:[25,45,100,320,600,1000]}));
