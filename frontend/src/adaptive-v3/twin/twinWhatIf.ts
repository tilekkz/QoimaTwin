import {TRUCK_CYCLE_S,TRUCK_LEAVE_AT_S} from './twinYard';

/** «Что если закроются ворота»: replays the demo truck timetable with one gate closed.
 *  Every figure is computed from that timetable and the assumptions below; it is not an engine run. */
export type WhatIfPort={port_id:string;direction:string};
export type WhatIfOption='wait'|'reroute'|'crew';
export type WhatIfResult={option:WhatIfOption|'open';arrived:number;served:number;mean_wait_s:number;max_queue:number;queueAt(s:number):number};
export const WHATIF={horizon_s:1800,port_phase_s:37,gate_at_s:27,manoeuvre_s:15,crew_unload_factor:.75} as const;
const UNLOAD_S=TRUCK_LEAVE_AT_S-WHATIF.gate_at_s-WHATIF.manoeuvre_s;

/** First come, first served; a truck takes the open gate that frees up first. */
export function simulateGateClosure(ports:readonly WhatIfPort[],closed:number,from:number,option:WhatIfOption|'open'):WhatIfResult{
 const same=ports.map((p,i)=>({p,i})).filter(x=>x.p.direction===ports[closed].direction).map(x=>x.i),hold=WHATIF.manoeuvre_s+UNLOAD_S*(option==='crew'?WHATIF.crew_unload_factor:1);
 const jobs:{gate:number;at:number;start:number}[]=[],free=new Map<number,number>();
 for(const i of same){
  const cycle=(from+i*WHATIF.port_phase_s)%TRUCK_CYCLE_S;
  free.set(i,cycle>=WHATIF.gate_at_s&&cycle<TRUCK_LEAVE_AT_S?TRUCK_LEAVE_AT_S-cycle:0);
  for(let at=(WHATIF.gate_at_s-cycle+TRUCK_CYCLE_S)%TRUCK_CYCLE_S;at<WHATIF.horizon_s;at+=TRUCK_CYCLE_S)jobs.push({gate:i,at,start:Infinity});
 }
 jobs.sort((a,b)=>a.at-b.at||a.gate-b.gate);
 const pooled=option==='reroute'||option==='crew';
 for(const j of jobs){
  if(option==='wait'&&j.gate===closed)continue;
  const gate=pooled?same.filter(i=>i!==closed).sort((a,b)=>free.get(a)!-free.get(b)!||a-b)[0]:j.gate;if(gate===undefined)continue;
  j.start=Math.max(j.at,free.get(gate)!);free.set(gate,j.start+hold);
 }
 const H=WHATIF.horizon_s,queueAt=(s:number)=>jobs.filter(j=>j.at<=s&&j.start>s).length;
 return {option,arrived:jobs.length,served:jobs.filter(j=>j.start<H).length,mean_wait_s:jobs.length?jobs.reduce((n,j)=>n+Math.min(j.start,H)-j.at,0)/jobs.length:0,max_queue:Math.max(0,...jobs.map(j=>queueAt(j.at))),queueAt};
}
/** Most trucks served, then the shortest wait. */
export const bestOption=(rows:readonly WhatIfResult[])=>[...rows].sort((a,b)=>b.served-a.served||a.mean_wait_s-b.mean_wait_s)[0];
