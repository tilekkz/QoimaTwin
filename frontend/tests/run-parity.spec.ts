import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';

// P1-6: the KPIs on the twin screen in «Расчёт» mode equal the backend's settled state at the
// same tick, across seeks 10→80→20→80, playback at 1× and 60×, every backend change point and
// the A/B mode switch. The page reads a stored V3 run through its normal /api requests, served
// here from fixtures/coordinator-run/api. The expected values in backend-kpis.json come from the
// backend reducer (tools/export-run-parity-v3.py), not from the frontend timeline.
const baseURL=(process.env.QOIMA_TEST_BASE_URL||'http://127.0.0.1:4173').replace(/\/$/,'');
const dir=new URL('./fixtures/coordinator-run/',import.meta.url);
const read=(p:string)=>readFileSync(new URL(p,dir),'utf8');
type Kpis={orders_arrived:number;picked:number;packed:number;on_belt:number;shipped:number;workers_busy:number};
const backend=JSON.parse(read('backend-kpis.json')) as {run_id:string;observation_end_tick:number;change_points:[number,Kpis][]};
const RUN=backend.run_id,END_S=backend.observation_end_tick/1e6,S=1_000_000;

/** Backend state after all events with tick ≤ T (the /replay boundary). */
function expected(tick:number):Kpis{
 let k=backend.change_points[0][1];
 for(const [at,v] of backend.change_points){if(at>tick)break;k=v;}
 return k;
}
async function serveRun(page:Page){
 await page.route(`**/api/v3/coordinator-runs/${RUN}**`,route=>{
  const rest=new URL(route.request().url()).pathname.split(RUN)[1];
  const file=rest===''?'status.json':rest==='/manifest'?'manifest.json':rest==='/checkpoint'?'checkpoint.json':rest.startsWith('/files/')?`files/${rest.slice(7)}.json`:null;
  return file?route.fulfill({contentType:'application/json',body:read('api/'+file)}):route.fulfill({status:404,body:'{}'});
 });
}
/** Reads the KPIs from the screen text, not from the timeline object. */
const SCREEN=()=>{
 const a=document.querySelector('#tw-shift-A')!.textContent!,s=document.querySelector('#tw-shift-status')!.textContent!;
 const m=a.match(/заказов (\d+) · отобрано (\d+) · упаковано (\d+) · на ленте (\d+) · отгружено (\d+)/),w=s.match(/В работе (\d+) из/);
 const t=(window as any).__QOIMA_TWIN_V3__.snapshot().t as number;
 return {t,text:a,kpis:m&&w?{orders_arrived:+m[1],picked:+m[2],packed:+m[3],on_belt:+m[4],shipped:+m[5],workers_busy:+w[1]}:null};
};
type Row={label:string;t:number;screen:Kpis|null;backend:Kpis};
function check(rows:Row[],label:string,shot:{t:number;kpis:Kpis|null}){
 rows.push({label,t:shot.t,screen:shot.kpis,backend:expected(Math.round(shot.t*S))});
}
const mismatches=(rows:Row[])=>rows.filter(r=>JSON.stringify(r.screen)!==JSON.stringify(r.backend));

test('twin «Расчёт» screen KPIs equal the backend snapshot: seek, speeds, A/B',async({page})=>{
 test.setTimeout(180_000);
 const errors:string[]=[];page.on('pageerror',e=>errors.push(String(e)));
 await serveRun(page);
 await page.goto(`${baseURL}/twin-v3.html?run=${RUN}&mode=side&t=0`);
 await expect(page.locator('#tw-shift')).toHaveAttribute('data-state','ready',{timeout:120_000});
 await expect(page.locator('#tw-shift-title')).toContainText('Расчёт');
 await page.waitForFunction(()=>(window as any).__QOIMA_TWIN_V3__?.snapshot().phase==='ready',null,{timeout:120_000});
 const api=(fn:string,...args:unknown[])=>page.evaluate(([fn,args])=>(window as any).__QOIMA_TWIN_V3__[fn as string](...(args as unknown[])),[fn,args] as const);
 const rows:Row[]=[];
 await api('setPlaying',false);

 // Seek sequence from the TZ, in seconds of the run.
 for(const at of [10,80,20,80]){await api('seek',at);check(rows,`seek ${at}`,await page.evaluate(SCREEN));}

 // Every moment the backend state changes, and one tick before it.
 const cps=backend.change_points.map(([tick])=>tick).filter(tick=>tick>0&&tick<=backend.observation_end_tick);
 const swept=await page.evaluate(([ticks,screen])=>{
  const api=(window as any).__QOIMA_TWIN_V3__,read=new Function('return ('+screen+')()') as ()=>{t:number;kpis:unknown};
  return ticks.flatMap(tick=>[tick-1,tick].map(k=>{api.seek(k/1e6);return read();}));
 },[cps,SCREEN.toString()] as const);
 for(const shot of swept)check(rows,'change point',shot as {t:number;kpis:Kpis|null});

 // Playback: pause wherever the clock lands and compare at that exact tick.
 for(const [speed,from,ms] of [[1,80,2500],[60,20,4000],[60,500,3000]] as const){
  await api('seek',from);await api('setSpeed',speed);await api('setPlaying',true);
  // Each frame advances the clock by at most 0.1 s × speed; software WebGL on CI can go seconds without a
  // frame, so wait for the clock to move rather than for wall time alone.
  await page.waitForTimeout(ms);
  await page.waitForFunction(f=>(window as any).__QOIMA_TWIN_V3__.snapshot().t>f,from,{timeout:60_000});
  await api('setPlaying',false);
  const shot=await page.evaluate(SCREEN);
  expect(shot.t,`${speed}× playback advanced`).toBeGreaterThan(from);
  expect(shot.t,`${speed}× playback stayed inside the observed run`).toBeLessThanOrEqual(END_S);
  check(rows,`${speed}× from ${from}`,shot);
 }

 // A/B switch: the mode changes the view, never the run's counters.
 await api('seek',400);
 for(const mode of ['A','B','side']){await api('setMode',mode);await page.waitForTimeout(300);check(rows,`mode ${mode}`,await page.evaluate(SCREEN));}

 expect(rows.length).toBeGreaterThan(10);
 expect(rows.filter(r=>!r.screen),'KPI text readable on screen').toEqual([]);
 expect(mismatches(rows)).toEqual([]);
 expect(errors).toEqual([]);
});
