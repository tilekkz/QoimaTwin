import type {WarehouseLayout,XYZ} from '../warehouseTypes';
import type {WorkerRole} from '../workerRoles';
import {shiftPath,sampleShiftPath,WALK_CYCLE_M,type ShiftPath,type ShiftPose} from './twinShiftRoutes';
import type {ShiftCargoFrame,ShiftWorkerFrame} from './twinShift';
import type {CoordinatorManifest,CoordinatorStatus} from '../kpi/runKpis';
import {apiFetch} from '../auth/session';

/** «Расчёт» mode: replays a stored backend V3 coordinator run. Every position and
 * counter comes from the run's own event journal (operation start/end ticks, route
 * node ids, belt poses). Nothing here invents pace, waits or deadlines. */
export const TICKS_PER_S=1_000_000;
type Rational={numerator:number;denominator:number};
type Operation={kind:string;start_tick:number;planned_end_tick:number;source_node:string;target_node:string;cart_id:string|null;carrying_id:string|null;route:{node_ids:string[]}|null};
type BeltPose={edge_id:string;progress:Rational};
export type RoleView={intent_id:string;actor_id:string;departed_tick:number|null;activated_tick:number|null;return_started_tick:number|null;restored_tick:number|null};
export type CoordinatorEvent={seq:number;tick:number;kind:string;actor_id:string|null;order_id:string|null;operation:Operation|null;role_view?:RoleView|null;belt_event:{job_id:string;kind:string;pose:BeltPose|null;planned_end_tick:number|null}|null};
export type CoordinatorCheckpoint={tick:number;workers:{actor_id:string;node:string}[];carts:{cart_id:string;node:string}[]};
/** horizon_tick: the run's observation_end_tick; playback stops there even if an operation plans past it. */
export type CoordinatorRunData={run_id:string;horizon_tick:number|null;events:CoordinatorEvent[];checkpoint:CoordinatorCheckpoint};
type Edge={edge_id:string;from_node_id:string;to_node_id:string;path_kind:string;centre?:XYZ;radius_m?:number;theta_start_rad?:number;theta_end_rad?:number};
export type CoordinatorGeometry={nodes:Map<string,XYZ>;conveyorNodes:Map<string,XYZ>;edges:Map<string,Edge>;roles:Map<string,WorkerRole>};

/** Node and belt geometry of the same V3 layout the coordinator ran on. */
export function coordinatorGeometry(layout:WarehouseLayout,workers:readonly {actor_id:string;baseline_role:WorkerRole}[]):CoordinatorGeometry{
 const conveyor=layout.data.conveyor as {nodes:{node_id:string;world_pos:XYZ}[];edges:Edge[]};
 return {nodes:new Map(layout.walk.nodes.map(n=>[n.node_id,n.world_pos])),conveyorNodes:new Map(conveyor.nodes.map(n=>[n.node_id,n.world_pos])),edges:new Map(conveyor.edges.map(e=>[e.edge_id,e])),roles:new Map(workers.map(w=>[w.actor_id,w.baseline_role]))};
}

type Fetcher=(url:string)=>Promise<Response>;
async function json(f:Fetcher,url:string){const r=await f(url);if(!r.ok)throw Error(`RUN_HTTP_${r.status}:${url}`);return r.json();}
/** Manifest, every 60 s event chunk (raw verified files) and the first checkpoint. */
export async function loadCoordinatorRun(runId:string,f:Fetcher=apiFetch,base='/api/v3/coordinator-runs'):Promise<CoordinatorRunData>{
 if(!/^[A-Za-z0-9_-]{1,128}$/.test(runId))throw RangeError('RUN_ID_INVALID');
 const root=`${base}/${runId}`,manifest=await json(f,root+'/manifest'),transport=manifest.transport as {event_chunks:{sha256:string}[];snapshot_chunks:{tick:number}[]};
 const status=await json(f,root).catch(()=>null),first=transport.snapshot_chunks[0];if(!first)throw Error('RUN_NO_CHECKPOINT');
 // ponytail: one request per chunk; fine for 15–60 chunks, batch endpoint if runs grow.
 const [chunks,checkpoint]=await Promise.all([Promise.all(transport.event_chunks.map(c=>json(f,`${root}/files/${c.sha256}`) as Promise<CoordinatorEvent[]>)),json(f,`${root}/checkpoint?tick=${first.tick}`)]);
 const horizon=status?.observation_end_tick??null;
 return {run_id:runId,horizon_tick:typeof horizon==='number'?horizon:null,events:chunks.flat().sort((a,b)=>a.seq-b.seq),checkpoint:checkpoint.checkpoint};
}
export type LoadedCoordinatorRun={run:CoordinatorRunData;status:CoordinatorStatus|null;manifest:CoordinatorManifest|null};
/** Loads a run plus its status and manifest with zero extra HTTP requests. */
export async function loadCoordinatorRunWithMeta(runId:string,f:Fetcher=apiFetch,base='/api/v3/coordinator-runs'):Promise<LoadedCoordinatorRun>{
 const root=`${base}/${runId}`,manifestUrl=`${root}/manifest`;
 let status:CoordinatorStatus|null=null,manifest:CoordinatorManifest|null=null;
 const run=await loadCoordinatorRun(runId,async url=>{
  const res=await f(url);
  if(res.ok&&(url===root||url===manifestUrl)){
   try{const body=await res.clone().json();if(url===root)status=body as CoordinatorStatus;else manifest=body as CoordinatorManifest;}
   catch{if(url===root)status=null;else manifest=null;}
  }
  return res;
 },base);
 return {run,status,manifest};
}

const ratio=(r:Rational)=>r.denominator?r.numerator/r.denominator:0;
export const ROLE_BY_PREFIX:Record<string,WorkerRole>={P:'picker',K:'packer',R:'receiver',S:'shipper',F:'forklift_driver'};
type Op={kind:string;start:number;end:number;source:string;target:string;cart:string|null;carrying:string|null;path:ShiftPath|null};
type Key={tick:number;edge:string;u:number;moving:number|null;parcel:boolean};
const upper=(xs:number[],t:number)=>{let lo=0,hi=xs.length;while(lo<hi){const m=(lo+hi)>>1;if(xs[m]<=t)lo=m+1;else hi=m;}return lo;};

export function createCoordinatorTimeline(run:CoordinatorRunData,geo:CoordinatorGeometry){
 const at=(id:string)=>{const p=geo.nodes.get(id);if(!p)throw Error('RUN_NODE_UNKNOWN:'+id);return p;};
 const ops=new Map<string,Op[]>(),cartMoves=new Map<string,{tick:number;node:string}[]>(),belt=new Map<string,Key[]>(),beltEnd=new Map<string,number>();
 const counters:Record<'orders_arrived'|'orders_admitted'|'picked'|'packed'|'belt_admitted'|'belt_completed'|'shipped',number[]>={orders_arrived:[],orders_admitted:[],picked:[],packed:[],belt_admitted:[],belt_completed:[],shipped:[]};
 const COUNTED:Record<string,keyof typeof counters>={order_arrived:'orders_arrived',order_admitted:'orders_admitted',picked:'picked',packed:'packed','belt:admitted':'belt_admitted','belt:completed':'belt_completed',shipped:'shipped'};
 let last=0;
 for(const e of run.events){
  last=Math.max(last,e.tick);const c=COUNTED[e.kind];if(c)counters[c].push(e.tick);
  if(e.kind==='operation_started'&&e.actor_id&&e.operation){
   const o=e.operation,path=o.route&&o.route.node_ids.length>1?shiftPath(o.route.node_ids.map(at),'coordinator_route_nodes'):null;
   const list=ops.get(e.actor_id)??[];list.push({kind:o.kind,start:o.start_tick,end:o.planned_end_tick,source:o.source_node,target:o.target_node,cart:o.cart_id,carrying:o.carrying_id,path});ops.set(e.actor_id,list);
   last=Math.max(last,o.planned_end_tick);
   if(o.cart_id){const m=cartMoves.get(o.cart_id)??[];m.push({tick:o.start_tick,node:path?'':o.source_node},{tick:o.planned_end_tick,node:o.target_node});cartMoves.set(o.cart_id,m);}
  }
  const b=e.belt_event;if(b){
   if(b.kind==='completed'){beltEnd.set(b.job_id,e.tick);continue;}
   if(!b.pose)continue;const keys=belt.get(b.job_id)??[],prev=keys.at(-1);
   keys.push({tick:e.tick,edge:b.pose.edge_id,u:ratio(b.pose.progress),moving:b.kind==='motion_started'?b.planned_end_tick:null,parcel:!!prev?.parcel||b.kind==='container_replaced'});belt.set(b.job_id,keys);
  }
 }
 // Actors the run never gives work to keep their checkpoint node, which the engine
 // reports as a shared default. Showing them stacked there would be misleading.
 const actors=run.checkpoint.workers.filter(w=>ops.has(w.actor_id));
 const idleHidden=run.checkpoint.workers.length-actors.length;
 for(const list of ops.values())list.sort((a,b)=>a.start-b.start);
 for(const m of cartMoves.values())m.sort((a,b)=>a.tick-b.tick);
 const beltJobs=[...belt.keys()],beltTicks=new Map(beltJobs.map(id=>[id,belt.get(id)!.map(k=>k.tick)]));
 function edgePoint(edgeId:string,u:number,out:ShiftPose){
  const e=geo.edges.get(edgeId);if(!e)throw Error('RUN_EDGE_UNKNOWN:'+edgeId);
  const a=geo.conveyorNodes.get(e.from_node_id)!,b=geo.conveyorNodes.get(e.to_node_id)!;
  if(e.path_kind==='arc'){const th=e.theta_start_rad!+(e.theta_end_rad!-e.theta_start_rad!)*u;out.x=e.centre![0]+e.radius_m!*Math.cos(th);out.z=e.centre![2]+e.radius_m!*Math.sin(th);out.yaw=th+(e.theta_end_rad!>e.theta_start_rad!?0:Math.PI);}
  else{out.x=a[0]+(b[0]-a[0])*u;out.z=a[2]+(b[2]-a[2])*u;out.yaw=Math.atan2(b[0]-a[0],b[2]-a[2]);}
  out.y=a[1];
 }
 const pose=():ShiftPose=>({x:0,y:0,z:0,yaw:0,moving:false,working:false,waiting:false,loaded:false,phase:'idle',step:0});
 let cached=-1;
 const frame={at:0,
  workers:actors.map(w=>({...pose(),id:w.actor_id,role:geo.roles.get(w.actor_id)??ROLE_BY_PREFIX[w.actor_id[0]]??'picker',extra:false,cart:false,vehicle:null,zone:''}) as ShiftWorkerFrame),
  vehicles:[] as (ShiftPose&{id:string;extra:boolean})[],
  belt:beltJobs.map(id=>({...pose(),visible:false,kind:'tote',id}) as ShiftCargoFrame),
  carts:run.checkpoint.carts.map(c=>({...pose(),id:c.cart_id,visible:true})),
  staging:[] as ShiftCargoFrame[],trucks:[] as (ShiftPose&{id:string;visible:boolean})[],activeProblems:[] as string[],
  summary:{orders_arrived:0,orders_admitted:0,picked:0,packed:0,on_belt:0,shipped:0,workers_busy:0,workers_shown:actors.length,workers_not_used:idleHidden}};
 const placeAt=(p:ShiftPose,node:string)=>{const q=at(node);p.x=q[0];p.y=0;p.z=q[2];};
 function sample(seconds:number){
  if(typeof seconds!=='number'||!Number.isFinite(seconds))throw RangeError('RUN_INVALID_TIME');
  const tick=Math.max(0,Math.round(seconds*TICKS_PER_S));if(cached===tick)return frame;cached=tick;frame.at=tick/TICKS_PER_S;let busy=0;
  for(let i=0;i<actors.length;i++){
   const p=frame.workers[i],list=ops.get(actors[i].actor_id)!;let op:Op|null=null,prev:Op|null=null;
   for(const o of list){if(o.start<=tick)prev=o;else break;}
   if(prev&&tick<prev.end)op=prev;
   p.moving=p.working=p.waiting=p.loaded=p.cart=false;p.step=seconds*1.1+i*.79;
   if(op){
    busy++;p.phase=op.kind;p.loaded=!!op.carrying;p.cart=!!op.cart&&!!op.path;
    if(op.path){const d=op.path.length*(tick-op.start)/Math.max(1,op.end-op.start);sampleShiftPath(op.path,d,p,true);p.step=d/WALK_CYCLE_M+i*.79;p.moving=true;}
    else{placeAt(p,op.source);p.working=true;}
   }else{placeAt(p,prev?prev.target:actors[i].node);p.phase=prev?'free':'not-started';}
  }
  run.checkpoint.carts.forEach((c,i)=>{
   const p=frame.carts[i],moves=cartMoves.get(c.cart_id)??[];let node=c.node;
   for(const m of moves){if(m.tick>tick)break;node=m.node;}
   p.visible=node!=='';if(p.visible)placeAt(p,node);
  });
  let onBelt=0;
  beltJobs.forEach((id,i)=>{
   const keys=belt.get(id)!,p=frame.belt[i],end=beltEnd.get(id)??Infinity,k=upper(beltTicks.get(id)!,tick)-1;
   p.visible=k>=0&&tick<end;if(!p.visible)return;onBelt++;
   const a=keys[k],b=keys[k+1];let u=a.u;
   if(a.moving!==null&&b&&b.edge===a.edge&&b.tick>a.tick)u=a.u+(b.u-a.u)*Math.min(1,(tick-a.tick)/(b.tick-a.tick));
   edgePoint(a.edge,u,p);p.kind=a.parcel?'parcel':'tote';p.moving=a.moving!==null;p.loaded=true;p.phase=p.moving?'belt-travel':'belt-hold';
  });
  const s=frame.summary,n=(k:keyof typeof counters)=>upper(counters[k],tick);
  s.orders_arrived=n('orders_arrived');s.orders_admitted=n('orders_admitted');s.picked=n('picked');s.packed=n('packed');s.shipped=n('shipped');s.on_belt=onBelt;s.workers_busy=busy;
  return frame;
 }
 const lastS=Math.ceil(last/TICKS_PER_S),horizonS=run.horizon_tick?Math.ceil(run.horizon_tick/TICKS_PER_S):lastS;
 const moving_segments=actors.flatMap(w=>{
  const role=geo.roles.get(w.actor_id)??ROLE_BY_PREFIX[w.actor_id[0]]??'picker';
  return (ops.get(w.actor_id)??[]).filter(o=>o.path!==null&&o.end>o.start).map(o=>({
   actor_id:w.actor_id,role,start_s:o.start/TICKS_PER_S,end_s:o.end/TICKS_PER_S,hasCart:!!o.cart,loaded:!!o.carrying,kind:o.kind,
  }));
 });
 return {run_id:run.run_id,horizon_s:horizonS,last_event_s:lastS,actors:actors.map(w=>({actor_id:w.actor_id,start_node:w.node})),moving_segments,sample,source_kind:'coordinator_run' as const};
}
export type CoordinatorTimeline=ReturnType<typeof createCoordinatorTimeline>;
