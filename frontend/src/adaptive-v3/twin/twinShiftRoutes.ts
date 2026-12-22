import type {WarehouseBundle,XYZ,V3Bounds} from '../warehouseTypes';
import type {WarehouseLayoutPlan} from '../warehouseLayoutPlan';
import type {WarehouseLayoutAccessResult} from '../warehouseLayoutAccess';
import {createWarehouseRouter,type RoutePolicy} from '../warehouseRouting';

export type ShiftPath={points:XYZ[];cumulative:Float64Array;length:number;basis:string};
export function shiftPath(points:XYZ[],basis:string):ShiftPath{
 if(!Array.isArray(points)||!points.length||points.some(p=>!Array.isArray(p)||p.length!==3||!p.every(Number.isFinite)))throw new RangeError('SHIFT_INVALID_PATH');
 points=points.map(p=>[...p] as XYZ);if(points.length===1)points.push([...points[0]]);
 const cumulative=new Float64Array(points.length);for(let i=1;i<points.length;i++)cumulative[i]=cumulative[i-1]+Math.hypot(points[i][0]-points[i-1][0],points[i][2]-points[i-1][2]);
 return {points,cumulative,length:cumulative.at(-1)??0,basis};
}
export type ShiftPose={x:number;y:number;z:number;yaw:number;moving:boolean;working:boolean;waiting:boolean;loaded:boolean;phase:string;step:number;
 /** Vehicles only: metres rolled, rear-wheel angle, body pitch, fork height above travel height, load on forks. */
 roll?:number;steer?:number;pitch?:number;lift?:number;carry?:boolean;
 /** Vehicles only, from the demo timetable: speed m/s, share of the current trip, trips done and released but not started. */
 speed?:number;progress?:number;done?:number;queued?:number;
 /** People only: share of the load in hand or on the cart, and the cart left standing while its picker works at the rack. */
 fill?:number;parked?:{x:number;z:number;yaw:number}};
/** Metres covered by one full two-step walk cycle of the demo gait: drives p.step, so feet do not slide. */
export const WALK_LEG_M=.455,WALK_SWING_RAD=.55,WALK_CYCLE_M=4*WALK_LEG_M*Math.sin(WALK_SWING_RAD);
/** Trapezoid speed profile over a unit trip: same start and end times, no instant starts or stops. */
export function easeTrip(u:number,duration:number,ramp:number){
 const a=Math.min(.5,ramp/Math.max(duration,1e-6)),v=1/(1-a);u=Math.max(0,Math.min(1,u));
 return u<a?v*u*u/(2*a):u>1-a?1-v*(1-u)*(1-u)/(2*a):v*(u-a/2);
}
export function sampleShiftPath(path:ShiftPath,distance:number,out:ShiftPose,smooth:boolean,cornerRadius=.6){
 if(typeof distance!=='number'||!Number.isFinite(distance))throw new RangeError('SHIFT_INVALID_DISTANCE');
 const d=Math.max(0,Math.min(path.length,distance));let i=1;while(i<path.points.length-1&&(path.cumulative[i]<d||path.cumulative[i]===path.cumulative[i-1]))i++;
 while(i>1&&path.cumulative[i]===path.cumulative[i-1])i--;
 const a=path.points[Math.max(0,i-1)],b=path.points[Math.min(i,path.points.length-1)],span=path.cumulative[i]-path.cumulative[i-1],u=span>0?(d-path.cumulative[i-1])/span:0;
 out.x=a[0]+(b[0]-a[0])*u;out.y=0;out.z=a[2]+(b[2]-a[2])*u;out.yaw=Math.atan2(b[0]-a[0],b[2]-a[2]);
 // Match the same half-angle on both sides of a vertex; position stays on its graph edges.
 if(smooth&&span>0){
  const heading=(j:number)=>Math.atan2(path.points[j][0]-path.points[j-1][0],path.points[j][2]-path.points[j-1][2]),delta=(a:number,b:number)=>Math.atan2(Math.sin(b-a),Math.cos(b-a)),current=out.yaw;
  let previous=i-1,next=i+1;while(previous>0&&path.cumulative[previous]===path.cumulative[previous-1])previous--;while(next<path.points.length&&path.cumulative[next]===path.cumulative[next-1])next++;
  if(previous>0){const r=Math.min(cornerRadius,span/2,(path.cumulative[previous]-path.cumulative[previous-1])/2),from=d-path.cumulative[i-1];if(r>0&&from<r){const before=heading(previous);out.yaw=before+delta(before,current)*(.5+.5*from/r);}}
  if(next<path.points.length){const r=Math.min(cornerRadius,span/2,(path.cumulative[next]-path.cumulative[next-1])/2),remaining=path.cumulative[i]-d;if(r>0&&remaining<r)out.yaw=current+delta(current,heading(next))*.5*(1-remaining/r);}
 }
}

type Rect={min:[number,number];max:[number,number]};
/** Conservative, metre-grid computed aisles, used only by the labelled demo fleet
 * and gate crew. Every edge is checked against the actual A/B equipment envelopes.
 * This is geometry for visual motion, never physical handling admission. */
export function createShiftAisles(bundle:WarehouseBundle,plan:WarehouseLayoutPlan|null,radius:number,blocked:readonly Rect[]=[]){
 const floor=plan?.floor_bounds??(bundle.layout.data.envelope as {bounds:V3Bounds}).bounds;
 const conveyor=bundle.layout.data.conveyor as {physical_modules:{floor_bounds_xz:Rect}[];packing_stations:{table_origin:XYZ;table_dimensions_m:XYZ}[]};
 const rects:Rect[]=(plan?.modules??bundle.layout.modules).map(m=>({min:[m.outer_bounds_world.min[0],m.outer_bounds_world.min[2]],max:[m.outer_bounds_world.max[0],m.outer_bounds_world.max[2]]}));
 for(const c of conveyor.physical_modules)rects.push(c.floor_bounds_xz);
 for(const p of conveyor.packing_stations)rects.push({min:[p.table_origin[0]-p.table_dimensions_m[0]/2,p.table_origin[2]-p.table_dimensions_m[2]/2],max:[p.table_origin[0]+p.table_dimensions_m[0]/2,p.table_origin[2]+p.table_dimensions_m[2]/2]});
 rects.push(...blocked);
 const minX=floor.min[0]+radius+.02,minZ=floor.min[2]+radius+.02,maxX=floor.max[0]-radius-.02,maxZ=floor.max[2]-radius-.02;
 const nx=Math.floor(maxX-minX)+1,nz=Math.floor(maxZ-minZ)+1,size=nx*nz,free=new Uint8Array(size),previous=new Int32Array(size),queue=new Int32Array(size);
 // Rects bucketed by 1 m grid step: the robot schedule asks millions of times, and only a few rects are near any point.
 const near:Rect[][]=Array.from({length:size},()=>[]),column=(x:number)=>Math.max(0,Math.min(nx-1,Math.floor(x-minX))),row=(z:number)=>Math.max(0,Math.min(nz-1,Math.floor(z-minZ)));
 for(const b of rects)for(let z=row(b.min[1]-radius-.02);z<=row(b.max[1]+radius+.02);z++)for(let x=column(b.min[0]-radius-.02);x<=column(b.max[0]+radius+.02);x++)near[z*nx+x].push(b);
 const clear=(x:number,z:number)=>x>=minX&&x<=maxX&&z>=minZ&&z<=maxZ&&near[row(z)*nx+column(x)].every(b=>x<b.min[0]-radius-.02||x>b.max[0]+radius+.02||z<b.min[1]-radius-.02||z>b.max[1]+radius+.02);
 for(let z=0;z<nz;z++)for(let x=0;x<nx;x++)free[z*nx+x]=+clear(minX+x,minZ+z);
 function nearest(p:XYZ){
  // The grid point next to p is the answer when it is free; an exact half-way tie falls through to the full scan.
  const gx=Math.max(0,Math.min(nx-1,p[0]-minX)),gz=Math.max(0,Math.min(nz-1,p[2]-minZ)),at=Math.round(gz)*nx+Math.round(gx);
  if(free[at]&&Math.abs(gx%1-.5)>1e-6&&Math.abs(gz%1-.5)>1e-6)return at;
  let best=-1,dist=Infinity;for(let i=0;i<size;i++)if(free[i]){const d=(minX+i%nx-p[0])**2+(minZ+Math.floor(i/nx)-p[2])**2;if(d<dist){dist=d;best=i;}}if(best<0)throw Error('SHIFT_AISLES_EMPTY');return best;}
 function route(a:XYZ,b:XYZ):ShiftPath{
  const from=nearest(a),to=nearest(b);previous.fill(-1);let head=0,tail=1;queue[0]=from;previous[from]=from;
  while(head<tail&&previous[to]===-1){const i=queue[head++],x=i%nx,z=Math.floor(i/nx);for(const n of [x?i-1:-1,x+1<nx?i+1:-1,z?i-nx:-1,z+1<nz?i+nx:-1])if(n>=0&&free[n]&&previous[n]===-1){previous[n]=i;queue[tail++]=n;}}
  if(previous[to]===-1)throw Error('SHIFT_AISLE_ROUTE_DISCONNECTED');
  const ids=[to];while(ids.at(-1)!==from)ids.push(previous[ids.at(-1)!]);ids.reverse();const points:XYZ[]=[];
  for(const i of ids){const p:XYZ=[minX+i%nx,0,minZ+Math.floor(i/nx)];if(points.length>1){const v=points[points.length-2],w=points.at(-1)!;if(v[0]===w[0]&&w[0]===p[0]||v[2]===w[2]&&w[2]===p[2]){points[points.length-1]=p;continue;}}points.push(p);}
  if(points.length===1)points.push([...points[0]]);return shiftPath(points,plan?'computed_B_clear_aisles':'computed_A_clear_aisles');
 }
 return {route,clear,radius};
}

export function createShiftPickRoutes(bundle:WarehouseBundle,policy:RoutePolicy,plan:WarehouseLayoutPlan|null,access:WarehouseLayoutAccessResult|null){
 const router=createWarehouseRouter(bundle,policy),arcs=new Map(bundle.layout.walk.arcs.map(a=>[a.arc_id,a]));
 const cache=new Map<string,ShiftPath>();
 function route(module_id:string,pack_id:string,variant:'A'|'B'){
  const key=variant+module_id+pack_id,existing=cache.get(key);if(existing)return existing;
  const mi=bundle.layout.modules.findIndex(m=>m.module_id===module_id),slot=bundle.layout.slots.find(s=>s.module_index===mi&&!s.reserve_only&&!s.retrieval_blocked)!;
  if(!slot)throw Error('SHIFT_PICK_SLOT_MISSING');
  const target=bundle.layout.walk.nodes[slot.cart_stop_node_index].node_id,from='v3:cart-stop:'+pack_id;let path:ShiftPath;
  if(variant==='B'&&plan&&access){
   const endpoints=access.manual.manual_cart.endpoints,a=endpoints.find(e=>e.source_node_id===from),b=endpoints.find(e=>e.module_id===module_id&&e.source_node_id===target)??endpoints.find(e=>e.module_id===module_id);
   if(!a||!b)throw Error('SHIFT_B_ENDPOINT_MISSING');const result=access.route({mode:'manual_cart',from_node_id:a.node_id,to_node_id:b.node_id,layout_version:plan.layout_version,plan_sha256:plan.plan_sha256});
   if(!result.ok)throw Error('SHIFT_B_PICK_ROUTE_REFUSED');path=shiftPath(result.points_world,'validated_B_manual_cart_geometry');
  }else{
   const result=router.route({source_kind:'visual_fixture',engine_operation:false,mode:'manual_cart',actor_id:'P01',vehicle_id:null,cargo_archetype_id:null,from_node_id:from,to_node_id:target,service_port_id:null,closed_arc_ids:[]});
   if(!result.ok)throw Error('SHIFT_A_PICK_ROUTE_REFUSED:'+result.reason);const points:XYZ[]=[bundle.layout.walk.nodes.find(n=>n.node_id===from)!.world_pos];
   for(const id of result.arc_ids)points.push(bundle.layout.walk.nodes[arcs.get(id)!.to_node_index].world_pos);path=shiftPath(points,'canonical_A_manual_cart_graph');
  }
  cache.set(key,path);return path;
 }
 return {route};
}
