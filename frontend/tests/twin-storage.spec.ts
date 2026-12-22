import {expect,test} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {adaptWarehouseV3,WAREHOUSE_BASE_FILES,type WarehouseTexts} from '../src/adaptive-v3/warehouseAdapter';
import {validateRoutePolicy} from '../src/adaptive-v3/warehouseRouting';
import {createTwinShiftGenerator} from '../src/adaptive-v3/twin/twinShift';
import {BAY_M,FLOOR_PITCH_M,FLOOR_ROWS,STORAGE_ROWS} from '../src/adaptive-v3/twin/twinStorage';

test('high-bay rows of A stay clear of everyone during the whole shift',async()=>{
 test.setTimeout(60_000);
 const text=(p:string)=>readFileSync(new URL('../public'+p,import.meta.url),'utf8');
 const bundle=await adaptWarehouseV3(Object.fromEntries(Object.entries(WAREHOUSE_BASE_FILES).map(([k,p])=>[k,text(p)])) as WarehouseTexts);
 const shift=createTwinShiftGenerator(bundle,await validateRoutePolicy(text('/data/v3/route-policy-v3.json'),bundle),null,null);
 const boxes=[...STORAGE_ROWS.A.map(([x,z,n,,deep])=>({x0:x,x1:x+n*BAY_M,z0:z-(deep===2?1.2:.6),z1:z+(deep===2?1.2:.6)})),...FLOOR_ROWS.A.map(([x,z,n])=>({x0:x-.6,x1:x+(n-1)*FLOOR_PITCH_M+.6,z0:z-.5,z1:z+.5}))];
 const gap=(x:number,z:number)=>Math.min(...boxes.map(b=>Math.hypot(Math.max(b.x0-x,0,x-b.x1),Math.max(b.z0-z,0,z-b.z1))));
 let worker=Infinity,vehicle=Infinity;
 for(let t=0;t<1800;t+=.5){const f=shift.sample('A',t);for(const w of f.workers)worker=Math.min(worker,gap(w.x,w.z));for(const q of f.vehicles)vehicle=Math.min(vehicle,gap(q.x,q.z));}
 console.log('clearance',worker,vehicle);
 expect(worker).toBeGreaterThan(.45);expect(vehicle).toBeGreaterThan(1.4);
 for(const b of boxes)for(const m of bundle.layout.modules){const {min,max}=m.outer_bounds_world;
  expect(b.x1<min[0]||b.x0>max[0]||b.z1<min[2]||b.z0>max[2],`${m.module_id} overlaps a row`).toBe(true);}
});
