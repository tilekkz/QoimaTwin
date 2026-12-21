import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {adaptWarehouseV3,WAREHOUSE_BASE_FILES,type WarehouseTexts} from '../src/adaptive-v3/warehouseAdapter';
import {validateRoutePolicy} from '../src/adaptive-v3/warehouseRouting';
import {createTwinShiftGenerator} from '../src/adaptive-v3/twin/twinShift';
import {easeTrip} from '../src/adaptive-v3/twin/twinShiftRoutes';
const baseURL = (process.env.QOIMA_TEST_BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');

test('a trip starts and stops gradually and still arrives on time',()=>{
 expect(easeTrip(0,10,1.4)).toBe(0);expect(easeTrip(1,10,1.4)).toBe(1);
 expect(easeTrip(.5,10,1.4)).toBeCloseTo(.5,9);
 let last=0;for(let i=1;i<=200;i++){const x=easeTrip(i/200,10,1.4);expect(x).toBeGreaterThan(last);last=x;}
 expect(easeTrip(.01,10,1.4)).toBeLessThan(.002);
 expect(easeTrip(.5,1,5)).toBeCloseTo(.5,9);
});

test('people and forklifts never jump, spin on the spot or teleport between tasks',async()=>{
 test.setTimeout(60_000);
 const text=(p:string)=>readFileSync(new URL('../public'+p,import.meta.url),'utf8');
 const bundle=await adaptWarehouseV3(Object.fromEntries(Object.entries(WAREHOUSE_BASE_FILES).map(([k,p])=>[k,text(p)])) as WarehouseTexts);
 const shift=createTwinShiftGenerator(bundle,await validateRoutePolicy(text('/data/v3/route-policy-v3.json'),bundle),null,null),dt=.1;
 for(const v of ['A','B'] as const){
  const worst={vehicle:{move:0,turn:0},worker:{move:0,turn:0}};let travelled=0;
  const read=(t:number)=>{const f=shift.sample(v,t);return {vehicle:f.vehicles.map(p=>[p.x,p.z,p.yaw]),worker:f.workers.map(p=>[p.x,p.z,p.yaw])};};
  let before=read(0);
  for(let i=1;i<=6000;i++){const now=read(i*dt);
   for(const k of ['vehicle','worker'] as const)now[k].forEach((p,j)=>{const b=before[k][j],d=Math.hypot(p[0]-b[0],p[1]-b[1]);worst[k].move=Math.max(worst[k].move,d);worst[k].turn=Math.max(worst[k].turn,Math.abs(Math.atan2(Math.sin(p[2]-b[2]),Math.cos(p[2]-b[2]))));if(k==='vehicle')travelled+=d;});
   before=now;}
  expect(travelled).toBeGreaterThan(100);
  console.log(v,JSON.stringify(worst));
  expect(worst.vehicle.move).toBeLessThan(.5);expect(worst.worker.move).toBeLessThan(.5);
  expect(worst.vehicle.turn).toBeLessThan(.3);expect(worst.worker.turn).toBeLessThan(.6);
 }
});

test('a selected forklift opens a live card and can be followed',async({page})=>{
 test.setTimeout(90_000);
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.setViewportSize({width:1600,height:900});
 await page.goto(`${baseURL}/twin-v3.html`);
 await expect(page.locator('#twin')).toHaveAttribute('data-phase','ready',{timeout:60_000});
 await page.waitForFunction(()=>!!(window as any).__QOIMA_TWIN_V3__?.snapshot().warehouse_motion,null,{timeout:30_000});
 await page.evaluate(()=>(window as any).__QOIMA_TWIN_V3__.setPlaying(false));
 await page.evaluate(()=>{const a=(window as any).__QOIMA_TWIN_V3__;a.seek(100);a.select('F02','actor','B');});
 const card=page.locator('#tw-selection');
 await expect(card.locator('h3')).toHaveText('FL02');
 await expect(card.locator('.tw-veh-table tbody tr')).toHaveCount(4);
 await expect(card).toContainText('не результат расчётного движка');
 await expect(page.locator('.tw-layer[data-variant="B"] .tw-ring')).toHaveAttribute('data-tag',/^FL02 · /);
 await expect(card.locator('.tw-veh-fleet button')).toHaveCount(6);
 await expect(page.locator('.tw-layer[data-variant="B"] .tw-ring')).toBeVisible({timeout:20_000});
 // Following keeps the machine near the middle of the view while the shift runs on.
 const offCentre=()=>page.evaluate(()=>{const e=document.querySelector<HTMLElement>('.tw-layer[data-variant="B"] .tw-ring')!,r=(window as any).__QOIMA_TWIN_V3__.region(),b=e.getBoundingClientRect(),h=document.getElementById('twin')!.getBoundingClientRect();return e.hidden?Infinity:Math.hypot(b.x+b.width/2-h.x-r.x-r.w/2,b.y+b.height/2-h.y-r.y-r.h/2);});
 const at=()=>page.evaluate(()=>(window as any).__QOIMA_TWIN_V3__.snapshot().warehouse_motion.B.vehicles[1].position as number[]);
 const from=await at();
 await card.locator('.tw-veh-follow').click();
 await expect.poll(async()=>{const p=await at();return Math.hypot(p[0]-from[0],p[2]-from[2]);},{timeout:30_000}).toBeGreaterThan(3);
 await expect.poll(offCentre,{timeout:10_000}).toBeLessThan(120);
 await card.locator('.tw-veh-fleet button').nth(3).click();
 await expect(card.locator('h3')).toHaveText('DEMO-FL4');
 await expect(card.locator('.tw-veh-follow')).toHaveAttribute('aria-pressed','false');
 expect(errors).toEqual([]);
});
