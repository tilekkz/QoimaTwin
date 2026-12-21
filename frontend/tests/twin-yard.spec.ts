import {expect,test} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {truckPose,TRUCK_ARRIVE_S,TRUCK_CYCLE_S,TRUCK_LEAVE_AT_S,type YardPort} from '../src/adaptive-v3/twin/twinYard';

function findPorts(o:unknown):YardPort[]|undefined{
 if(!o||typeof o!=='object')return;
 const r=o as Record<string,unknown>;if(Array.isArray(r.ports))return r.ports as YardPort[];
 for(const v of Object.values(r)){const p=findPorts(v);if(p)return p;}
}
const ports=findPorts(JSON.parse(readFileSync('public/data/adaptive-v3/layout-manifest.json','utf-8')))!;

test('trucks drive through the yard without jumps and stay outside the walls',()=>{
 expect(ports).toHaveLength(6);
 for(const v of ['A','B'] as const)for(const p of ports){
  let last=truckPose(p,v,0),step=0,turn=0,outside=Infinity;
  for(let i=1;i<TRUCK_CYCLE_S*10;i++){
   const q=truckPose(p,v,i/10);
   step=Math.max(step,Math.hypot(q.x-last.x,q.z-last.z));
   turn=Math.max(turn,Math.abs(Math.atan2(Math.sin(q.yaw-last.yaw),Math.cos(q.yaw-last.yaw))));
   outside=Math.min(outside,Math.max(-q.x,q.x-144,-q.z,q.z-72));
   last=q;
  }
  const label=`${v} ${p.port_id}`;
  expect(step,label+' metres per 0.1 s').toBeLessThan(1.2);
  expect(turn,label+' radians per 0.1 s').toBeLessThan(.12);
  expect(outside,label+' distance from the wall').toBeGreaterThan(4);
  const a=truckPose(p,v,TRUCK_ARRIVE_S),b=truckPose(p,v,TRUCK_LEAVE_AT_S-.1);
  expect([a.x,a.z],p.port_id+' stays docked').toEqual([b.x,b.z]);
 }
});
