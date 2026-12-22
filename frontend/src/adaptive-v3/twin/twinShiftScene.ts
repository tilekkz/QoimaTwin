import * as THREE from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {WORKER_ROLE_DEFINITIONS} from '../workerRoles';
import type {WarehouseBundle,XYZ} from '../warehouseTypes';
import type {WarehouseLayoutPlan} from '../warehouseLayoutPlan';
import type {WarehouseLayoutAccessResult} from '../warehouseLayoutAccess';
import type {RoutePolicy} from '../warehouseRouting';
import type {Effects,Variant} from './twinScenario';
import type {FilmContactEntry} from './twinFilmLook';
import {createTwinShiftGenerator} from './twinShift';
import type {CoordinatorTimeline} from './coordinatorRun';
import {WALK_LEG_M,WALK_SWING_RAD,type ShiftPose} from './twinShiftRoutes';
import {box,createForkliftGeometry,FORKLIFT,merge} from './twinForklift';
import {createTruckGeometry,createTwinYard,gateFrame,truckPose as yardTruckPose,TRUCK_WHEELS,TRUCK_WHEEL_R,type YardPort} from './twinYard';
import {createTwinDecor} from './twinDecor';
import {createTwinStorage} from './twinStorage';
import {shiftProblemActive} from './twinShiftProblems';
import {createTwinRobotsAsync,runInIdle,type TwinRobots} from './twinRobots';
import {openForecasts} from './twinForecast';
import {buildDispatcherTimeline,dispatcherBlockA,dispatcherBlockC,evaluateForecasts,type DispatchEvaluation,type DispatcherTimeline} from './twinDispatcher';
import {findRobotMoments,type RobotMoments} from './twinRobotMoments';
import {createTwinRobotsScene} from './twinRobotsScene';

type YardTruck={x:number;y:number;z:number;yaw:number;visible:boolean;moving:boolean;roll?:number;progress?:number};
/** Trucks drawn waiting at a closed gate. */
const QUEUE_MAX=14;
/** Red and white barrier across a gate opening, with cones and a warning light. World coordinates. */
function createClosureGeometry(p:YardPort){
 const [nx,,nz]=p.outward_normal,side=Math.abs(nx)>0,w=p.clear_width_m+.6,parts:THREE.BufferGeometry[]=[];
 const at=(al:number,y:number,off:number):[number,number,number]=>side?[p.world_pos[0]+nx*off,y,p.world_pos[2]+al]:[p.world_pos[0]+al,y,p.world_pos[2]+nz*off],size=(al:number,y:number,off:number):[number,number,number]=>side?[off,y,al]:[al,y,off];
 parts.push(box('#B9322A',at(0,2.1,.3),size(w,4.2,.16)));for(const y of [.9,2.1,3.3])parts.push(box('#F7F4EF',at(0,y,.42),size(w,.46,.1)));
 for(const y of [.55,1.05])for(let k=0;k<8;k++)parts.push(box(k%2?'#F7F4EF':'#D8412F',at(-3.15+k*.9,y,3),size(.9,.24,.1)));
 for(const k of [-3.2,3.2])parts.push(box('#2C3B42',at(k,.6,3),size(.12,1.2,.5)),box('#F2B72E',at(k,1.34,3),size(.3,.26,.3)));
 return merge(parts);
}
type Part={mesh:THREE.InstancedMesh;tint:boolean;poses:THREE.Matrix4[];carry:THREE.Matrix4[];work:THREE.Matrix4[];idle:THREE.Matrix4[];seat:THREE.Matrix4};
type Batch={mesh:THREE.InstancedMesh;count:number;native:boolean};
const ONE=new THREE.Vector3(1,1,1),GAIT_FRAMES=24,LOOP_FRAMES=16;
const CART_SIDES=[-.28,.28],CART_AXLES=[0,.66];
/** Instanced native people, shared low-poly equipment and no extra lights/shadows.
 * All dynamic buffers live on layer 1, outside the warehouse's static depth cache. */
export function createTwinShiftScene(scene:THREE.Scene,bundle:WarehouseBundle,policy:RoutePolicy,plan:WarehouseLayoutPlan|null,access:WarehouseLayoutAccessResult|null,options?:{runMode?:boolean}){
 let generator=createTwinShiftGenerator(bundle,policy,plan,access),at=0,variant:Variant='A',disposed=false,effects:Effects='full',detail=true,viewReady=false,clipPadX=0,clipPadY=0;
 let automation=false,robots:TwinRobots|undefined,robotScene:ReturnType<typeof createTwinRobotsScene>|undefined,robotsBuild:AbortController|undefined;
 const robotsReady=new Set<()=>void>();
 let dispatch:{A:DispatcherTimeline;B:DispatcherTimeline;evaluation:DispatchEvaluation}|undefined,dispatchBuild:AbortController|undefined;
 let currentPlan=plan,viewCamera:THREE.Camera|undefined,viewIsPerspective=false;
 let filmShadows=false,filmContacts=false;
 const contactEntries:FilmContactEntry[]=[];
 // «Расчёт»: stored coordinator runs on A and/or B replace the demo shift. In runMode any
 // side without a loaded timeline stays empty so demo workers never flash under a run badge.
 let runMode=!!options?.runMode;
 const runs:Partial<Record<Variant,CoordinatorTimeline>>={},emptyFrame={at:0,workers:[],vehicles:[],belt:[],carts:[],staging:[],trucks:[],activeProblems:[]};
 const inRunMode=()=>runMode||!!runs.A||!!runs.B;
 const root=new THREE.Group();root.name='twin_seeded_demo_shift';root.userData.demoShift=true;
 const owned:(THREE.BufferGeometry|THREE.Material)[]=[],batches:Batch[]=[],parts:Part[]=[],saved:{node:THREE.Object3D;visible:boolean}[]=[];
 const own=<T extends THREE.BufferGeometry|THREE.Material>(r:T)=>{owned.push(r);return r;};
 const temp=new THREE.Object3D(),matrix=new THREE.Matrix4(),partMatrix=new THREE.Matrix4(),color=new THREE.Color(),workerMatrices=generator.actors.map(()=>new THREE.Matrix4());
 const viewMatrix=new THREE.Matrix4(),viewPoint=new THREE.Vector3(),nativeVisibleIds:string[]=[],farVisibleIds:string[]=[];
 // The zone a dispatcher warning is about breathes amber until the warning is settled.
 const glowMat=new THREE.MeshBasicMaterial({color:'#F0A020',transparent:true,opacity:.3,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-400}),glowGeo=new THREE.PlaneGeometry(1,1).rotateX(-Math.PI/2);
 const glows=[0,1].map(()=>{const m=new THREE.Mesh(glowGeo,glowMat);m.layers.set(1);m.visible=false;m.renderOrder=3;m.name='forecast_glow';scene.add(m);return m;});
 const zoneBounds=new Map((bundle.layout.data.zones as unknown as Parameters<typeof createTwinDecor>[0]).map(z=>[z.zone_id,z]));
 function glowZone(v:Variant,time:number){
  const block=dispatch&&!inRunMode()&&effects!=='off'?(v==='A'?dispatcherBlockA(dispatch.A,dispatch.evaluation,time):automation&&robots?dispatcherBlockC(dispatch.B,robots.decisions,time):null):null;
  const open=block?openForecasts(block.alerts):[];glowMat.opacity=.36+.16*Math.sin(time*2.4);
  glows.forEach((glow,i)=>{const id=open[i]?.zone_id,moved=v==='B'?currentPlan?.zones.find(z=>z.zone_id===id)?.floor_bounds_xz_m:undefined,b=moved??zoneBounds.get(id??'')?.floor_bounds_xz_m;
  glow.visible=!!b;if(!b)return;
  glow.position.set((b.min[0]+b.max[0])/2,.09,(b.min[1]+b.max[1])/2);glow.scale.set(b.max[0]-b.min[0],1,b.max[1]-b.min[1]);glow.updateMatrixWorld();});
 }
 function setView(camera:THREE.Camera){
  viewMatrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
  if(camera instanceof THREE.OrthographicCamera){clipPadX=6*camera.zoom/(camera.right-camera.left);clipPadY=6*camera.zoom/(camera.top-camera.bottom);viewIsPerspective=false;robotScene?.setView(camera);}
  else{clipPadX=.5;clipPadY=.5;viewIsPerspective=true;}
  viewReady=true;viewCamera=camera;
 }
 function inView(p:ShiftPose){if(!viewReady||viewIsPerspective)return true;viewPoint.set(p.x,p.y+1,p.z).applyMatrix4(viewMatrix);return Math.abs(viewPoint.x)<=1+clipPadX&&Math.abs(viewPoint.y)<=1+clipPadY;}
 function batch(geometry:THREE.BufferGeometry,material:THREE.Material,capacity:number){
  const mesh=new THREE.InstancedMesh(geometry,material,capacity);mesh.name='demo_shift_batch';mesh.frustumCulled=false;mesh.layers.set(1);mesh.userData.demoShift=true;mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);root.add(mesh);const b={mesh,count:0,native:false};batches.push(b);return b;
 }
 const material=(c:string)=>own(new THREE.MeshStandardMaterial({color:c,roughness:.8,metalness:.04}));
 const cube=own(new THREE.BoxGeometry(1,1,1)),dark=material('#263D46'),rubber=material('#263131'),yellow=material('#E5AE32'),wood=material('#B17C46'),carton=material('#BE956A'),teal=material('#207B84');
 const peopleCount=generator.actors.length,vehicleCount=generator.fleet.length;
 const cubeBatches={dark:batch(cube,dark,1000),yellow:batch(cube,yellow,400),wood:batch(cube,wood,1000),carton:batch(cube,carton,1000),teal:batch(cube,teal,500),rubber:batch(cube,rubber,500)};
 const wheelGeometry=own(new THREE.CylinderGeometry(1,1,1,10).rotateZ(Math.PI/2)),wheels=batch(wheelGeometry,rubber,vehicleCount*4+peopleCount*4+36);
 const forkliftGeometry=createForkliftGeometry(),forkliftPaint=own(new THREE.MeshStandardMaterial({vertexColors:true,roughness:.48,metalness:.12}));
 const forklifts={body:batch(own(forkliftGeometry.body),forkliftPaint,vehicleCount),carriage:batch(own(forkliftGeometry.carriage),forkliftPaint,vehicleCount),front:batch(own(forkliftGeometry.front),forkliftPaint,vehicleCount*2),rear:batch(own(forkliftGeometry.rear),forkliftPaint,vehicleCount*2)};
 // A click on the machine selects its driver: one card describes both.
 const forkliftDrivers=generator.fleet.map((_,i)=>generator.actors.find(a=>a.vehicle===i)!.id),visibleForklifts:string[]=[];
 for(const b of [forklifts.body,forklifts.carriage]){b.mesh.userData.semanticKind='actor';b.mesh.userData.semanticIds=visibleForklifts;}
 const haloGeometry=own(new THREE.RingGeometry(.45,.64,16).rotateX(-Math.PI/2)),haloMat=own(new THREE.MeshBasicMaterial({color:'#ECAA38',transparent:true,opacity:.85,depthWrite:false})),halos=batch(haloGeometry,haloMat,peopleCount+vehicleCount);
 const extraMat=own(new THREE.MeshBasicMaterial({color:'#0B877D',transparent:true,opacity:.7,depthWrite:false})),extraRings=batch(own(new THREE.RingGeometry(.36,.41,12).rotateX(-Math.PI/2)),extraMat,peopleCount);
 const stopRings=batch(own(new THREE.RingGeometry(.93,1,40).rotateX(-Math.PI/2)),own(new THREE.MeshBasicMaterial({color:'#E5352B',transparent:true,opacity:.6,depthWrite:false})),vehicleCount);let stop=0;
 const pulseGeo=own(new THREE.OctahedronGeometry(.2,0)),alerts=batch(pulseGeo,own(new THREE.MeshBasicMaterial({color:'#D64242'})),peopleCount);
 const truckGeometry=createTruckGeometry(),truckBody=batch(own(truckGeometry.body),forkliftPaint,portsCount(bundle)+QUEUE_MAX),truckWheels=batch(own(truckGeometry.wheel),forkliftPaint,(portsCount(bundle)+QUEUE_MAX)*6);
 // Film only: one truck follows the script instead of the shift's «late truck» problem.
 let moments:{source:TwinRobots;found:Promise<RobotMoments>}|null=null;
 let closure:{port:number;queue:number}|null=null,closureMesh:THREE.Mesh|null=null;
 let filmTruck:[string,number]|null=null;const yardPorts=bundle.layout.data.ports as unknown as YardPort[];
 const yard=createTwinYard(yardPorts);root.add(yard.root);
 const decor=createTwinDecor(bundle.layout.data.zones as unknown as Parameters<typeof createTwinDecor>[0],bundle.layout.data.ports as unknown as YardPort[]);root.add(decor.root);
 // The stepped stencil lettering of the static model gives way to the readable signs above.
 // Hidden through the material: switching A and B sets the meshes' own visibility.
 const lettering=new Set<THREE.Material>();scene.traverse(n=>{if(n instanceof THREE.Mesh&&!Array.isArray(n.material)&&n.material.name==='V3_PAINT_lettering')lettering.add(n.material);});
 const setLettering=(on:boolean)=>{for(const m of lettering)m.visible=on;};setLettering(false);
 const movedZones=(next:WarehouseLayoutPlan|null)=>{const src=new Map((bundle.layout.data.zones as {zone_id:string;floor_bounds_xz_m:unknown}[]).map(z=>[z.zone_id,JSON.stringify(z.floor_bounds_xz_m)]));return (next?.zones??[]).filter(z=>src.has(z.zone_id)&&JSON.stringify(z.floor_bounds_xz_m)!==src.get(z.zone_id)).map(z=>z.zone_id);};
 decor.setMoved(movedZones(plan));
 const spare=(s:{reserve_only:boolean;retrieval_blocked:boolean},family:string)=>family==='STANDARD'&&(s.reserve_only||s.retrieval_blocked);
 const planSpare=(next:WarehouseLayoutPlan|null)=>next?.slots.filter(s=>spare(s,s.family))??[];
 const storage=createTwinStorage(bundle.layout.modules,bundle.layout.slots.filter(s=>spare(s,bundle.layout.modules[s.module_index].family)));storage.setPlan(plan?.modules??null,planSpare(plan));root.add(storage.root);
 function portsCount(b:WarehouseBundle){return(b.layout.data.ports as unknown[]).length;}
 function put(b:Batch,base:THREE.Matrix4,x:number,y:number,z:number,sx:number,sy:number,sz:number){
  temp.position.set(x,y,z);temp.rotation.set(0,0,0);temp.scale.set(sx,sy,sz);temp.updateMatrix();matrix.multiplyMatrices(base,temp.matrix);b.mesh.setMatrixAt(b.count++,matrix);
 }
 const chassis=new THREE.Matrix4();
 function spin(b:Batch,base:THREE.Matrix4,x:number,y:number,z:number,roll:number,steer:number){
  temp.position.set(x,y,z);temp.rotation.set(roll,steer,0,'YXZ');temp.scale.copy(ONE);temp.updateMatrix();matrix.multiplyMatrices(base,temp.matrix);b.mesh.setMatrixAt(b.count++,matrix);temp.rotation.set(0,0,0,'XYZ');
 }
 function pose(p:ShiftPose,out:THREE.Matrix4,x=0,y=0,z=0){temp.position.set(p.x+x,p.y+y,p.z+z);temp.rotation.set(0,p.yaw,0);temp.scale.copy(ONE);temp.updateMatrix();out.copy(temp.matrix);}
 function cargo(base:THREE.Matrix4,pallet:boolean,large=false){
  if(pallet){put(cubeBatches.wood,base,0,.1,0,1.12,.2,.92);put(cubeBatches.carton,base,0,.66,0,large?1.7:.94,.92,.78);put(cubeBatches.wood,base,0,1.13,0,large?1.7:.94,.035,.04);}
  else{put(cubeBatches.teal,base,0,.07,0,.56,.14,.4);put(cubeBatches.carton,base,0,.26,0,.44,.3,.32);}
 }
 function cart(base:THREE.Matrix4,loaded:boolean,fill=loaded?1:0){
  put(cubeBatches.dark,base,0,.28,.33,.62,.08,.74);for(const x of CART_SIDES){put(cubeBatches.teal,base,x,.67,.33,.035,.8,.72);for(const z of CART_AXLES)put(wheels,base,x,.12,z,.075,.12,.12);}
  put(cubeBatches.teal,base,0,.85,-.02,.6,.04,.04);put(cubeBatches.teal,base,0,.65,.68,.6,.04,.04);
  put(cubeBatches.teal,base,0,.48,.33,.58,.035,.7);if(fill>0)put(cubeBatches.carton,base,-.13,.62,.2,.24,.26,.3);if(fill>.3)put(cubeBatches.carton,base,.14,.64,.24,.26,.3,.34);if(fill>.55)put(cubeBatches.carton,base,-.02,.62,.54,.46,.25,.26);if(fill>.8)put(cubeBatches.carton,base,.06,.89,.3,.32,.2,.36);
 }
 function forklift(base:THREE.Matrix4,p:ShiftPose){
  const lift=FORKLIFT.travelLift+(p.lift??0)*1.15,roll=p.roll??0;
  chassis.multiplyMatrices(base,matrix.makeRotationX(p.pitch??0));
  put(forklifts.body,chassis,0,0,0,1,1,1);put(forklifts.carriage,chassis,0,lift,0,1,1,1);
  for(const side of [-1,1]){spin(forklifts.front,base,side*FORKLIFT.front.x,FORKLIFT.front.r,FORKLIFT.front.z,roll/FORKLIFT.front.r,0);spin(forklifts.rear,base,side*FORKLIFT.rear.x,FORKLIFT.rear.r,FORKLIFT.rear.z,roll/FORKLIFT.rear.r,-(p.steer??0));}
  if(p.carry??p.loaded){const y=lift+FORKLIFT.bladeTop,z=FORKLIFT.cargoZ;put(cubeBatches.wood,chassis,0,y+.07,z,1.03,.14,.84);put(cubeBatches.carton,chassis,0,y+.55,z,.94,.82,.76);put(cubeBatches.teal,chassis,0,y+.965,z,.95,.015,.06);}
 }
 // Native body geometry and the walk/work/idle cycles are sampled once. Runtime blends neighbouring frames.
 const original:THREE.Object3D[]=[];scene.traverse(n=>{if(n.userData.semanticKind==='actor')original.push(n);});
 const prototype=original.find(n=>n.userData.semanticId==='P01');if(!prototype)throw Error('SHIFT_NATIVE_WORKER_MISSING');
 const clone=prototype.clone(true);clone.position.set(0,0,0);clone.quaternion.identity();clone.scale.set(1,1,1);clone.updateMatrixWorld(true);
 const meshes:THREE.Mesh[]=[];clone.traverse(n=>{if(n instanceof THREE.Mesh&&!n.userData.roleBadge)meshes.push(n);});
 const restJoints=new Map<string,THREE.Quaternion>();clone.traverse(n=>{if(n.name.startsWith('joint__'))restJoints.set(n.name,n.quaternion.clone());});
 const reset=()=>{for(const[name,q]of restJoints)clone.getObjectByName(name)!.quaternion.copy(q);};
 const sampleParts=(out:THREE.Matrix4[])=>{clone.updateMatrixWorld(true);for(let i=0;i<meshes.length;i++)out[i]=meshes[i].matrixWorld.clone();};
 const walks:THREE.Matrix4[][]=[],carries:THREE.Matrix4[][]=[],works:THREE.Matrix4[][]=[],idles:THREE.Matrix4[][]=[],rest:THREE.Matrix4[]=[],seat:THREE.Matrix4[]=[];
 sampleParts(rest);
 const joint=(name:string)=>{const n=clone.getObjectByName('joint__'+name);if(!n)throw Error('SHIFT_WORKER_JOINT_MISSING:'+name);return n;};
 const frameOf=(rows:THREE.Matrix4[][],drop=0)=>{const row:THREE.Matrix4[]=[];sampleParts(row);if(drop)for(const m of row)m.premultiply(partMatrix.makeTranslation(0,-drop,0));rows.push(row);};
 const arms=(upper:(side:number)=>number,fore:(side:number)=>number)=>{for(const [i,side] of ['L','R'].entries()){const a=joint('upper_arm_'+side),f=joint('forearm_'+side);a.quaternion.copy(restJoints.get(a.name)!);f.quaternion.copy(restJoints.get(f.name)!);a.rotateX(-upper(i));f.rotateX(-fore(i));}};
 for(let k=0;k<GAIT_FRAMES;k++){
  // Stance foot travels back at constant speed and stays flat (no sliding); the other leg swings with a bent knee.
  reset();const swing=[0,0];let drop=0;
  for(const [i,side] of ['L','R'].entries()){
   const phase=(k/GAIT_FRAMES+i*.5)%1,s=(phase-.5)*2,stance=phase<.5,angle=stance?WALK_SWING_RAD*(1-4*phase):WALK_SWING_RAD*(2*s*s*(3-2*s)-1),knee=stance?0:.95*Math.sin(Math.PI*s),thigh=angle+knee*.45;
   joint('thigh_'+side).rotateX(-thigh);joint('shin_'+side).rotateX(knee);joint('foot_'+side).rotateX(thigh-knee);swing[i]=angle;if(stance)drop=WALK_LEG_M*(1-Math.cos(angle));
  }
  joint('torso').rotateX(.05);arms(i=>-.75*swing[i],i=>.3+.25*Math.max(0,-swing[i]));frameOf(walks,drop);
  arms(()=>.85,()=>.45);frameOf(carries,drop);
 }
 for(let k=0;k<LOOP_FRAMES;k++){
  const w=Math.sin(k/LOOP_FRAMES*Math.PI*2),c=Math.cos(k/LOOP_FRAMES*Math.PI*2);
  reset();joint('torso').rotateX(.1+.03*w);joint('torso').rotateY(.08*c);joint('head').rotateX(.12);arms(i=>.8+.24*(i?-w:w),i=>.65+.2*(i?-c:c));frameOf(works);
  reset();joint('torso').rotateX(.012*w);joint('head').rotateY(.32*c);joint('head').rotateX(.05*w);arms(i=>.03*(i?w:-w),()=>.08);frameOf(idles);
 }
 reset();for(const side of['L','R']){joint('thigh_'+side).rotateX(-Math.PI/2);joint('shin_'+side).rotateX(Math.PI/2);}arms(()=>.88,()=>.36);sampleParts(seat);
 const blended=new THREE.Matrix4();
 /** Smooth sample of a looped cycle: neighbouring frames are close, so blending matrices is enough. */
 function blend(rows:readonly THREE.Matrix4[],cycle:number){
  const n=rows.length,x=(cycle-Math.floor(cycle))*n,i=Math.floor(x)%n,u=x-Math.floor(x),a=rows[i].elements,b=rows[(i+1)%n].elements,o=blended.elements;
  for(let k=0;k<16;k++)o[k]=a[k]+(b[k]-a[k])*u;return blended;
 }
 /** Emergency stop: the current pose eases into standing still. */
 const settled=new THREE.Matrix4();
 function settle(from:THREE.Matrix4,target:THREE.Matrix4,k:number){const a=from.elements,b=target.elements,o=settled.elements;for(let i=0;i<16;i++)o[i]=a[i]+(b[i]-a[i])*k;return settled;}
 // Group rest mesh components by source material; instancing retains original geometry.
 for(let i=0;i<meshes.length;i++){
  const source=meshes[i],sourceMat=Array.isArray(source.material)?source.material[0]:source.material;
  const tint=/RoleVest|RoleHeadwear/.test(sourceMat.name),mat=own(sourceMat.clone());if(tint&&(mat instanceof THREE.MeshStandardMaterial))mat.color.set('#ffffff');
  const nativeBatch=batch(source.geometry,mat,peopleCount);nativeBatch.native=true;const inst=nativeBatch.mesh;inst.userData.semanticKind='actor';inst.userData.semanticIds=generator.actors.map(a=>a.id);inst.userData.demoShift=true;
  for(let k=0;k<peopleCount;k++)inst.setColorAt(k,color.set(tint?WORKER_ROLE_DEFINITIONS[generator.actors[k].role].color:'#ffffff'));if(inst.instanceColor)inst.instanceColor.needsUpdate=true;
  parts.push({mesh:inst,tint,poses:walks.map(row=>row[i]),carry:carries.map(row=>row[i]),work:works.map(row=>row[i]),idle:idles.map(row=>row[i]),seat:seat[i]});
 }
 // A 132-triangle silhouette at overview scale; the original native rig is used
 // close up. Height comes from the native rest bounds, never a world/B coordinate.
 const nativeBounds=new THREE.Box3();for(let i=0;i<meshes.length;i++){const g=meshes[i].geometry;if(!g.boundingBox)g.computeBoundingBox();nativeBounds.union(g.boundingBox!.clone().applyMatrix4(rest[i]));}
 const height=(nativeBounds.max.y-nativeBounds.min.y)/1.7;
 const silhouettes=[
  [0,1.11,0,.42,.52,.25],[0,.78,0,.34,.18,.26],[-.11,.42,0,.13,.56,.15],[.11,.42,0,.13,.56,.15],
  [-.11,.07,.04,.16,.14,.26],[.11,.07,.04,.16,.14,.26],[-.28,1.04,0,.11,.51,.14],[.28,1.04,0,.11,.51,.14],
  [0,1.5,0,.24,.24,.24],[0,1.66,0,.29,.07,.28],[0,1.625,.12,.29,.035,.1],
 ];
 const farParts=silhouettes.map(([x,y,z,w,h,d])=>new THREE.BoxGeometry(w*height,h*height,d*height).translate(x*height,y*height,z*height));
 const merged=mergeGeometries(farParts);
 for(const g of farParts)g.dispose();const far=merged?batch(own(merged),material('#FFFFFF'),peopleCount):null;
 if(far){const standing=generator.actors.filter(a=>a.vehicle===null);far.mesh.userData.semanticKind='actor';far.mesh.userData.semanticIds=standing.map(a=>a.id);for(let i=0;i<standing.length;i++)far.mesh.setColorAt(i,color.set(WORKER_ROLE_DEFINITIONS[standing[i].role].color));}
 // Originals remain intact for inspection/restoration, hidden only while this demo layer is mounted.
 for(const n of original){saved.push({node:n,visible:n.visible});n.visible=false;}
 for(const id of['FL01','FL02']){const n=scene.getObjectByName('vehicle__'+id);if(n){saved.push({node:n,visible:n.visible});n.visible=false;}}
 function vehiclePose(v:Variant,time:number,id:string){
  const isRun=inRunMode(),tl=runs[v];
  const f=isRun?(tl?tl.sample(Math.min(time,tl.horizon_s)):emptyFrame):generator.sample(v,time);
  const veh=f.vehicles.find(x=>x.id===id);
  return veh?{x:veh.x,y:veh.y,z:veh.z,yaw:veh.yaw,moving:veh.moving,loaded:veh.loaded,waiting:veh.waiting,phase:veh.phase}:null;
 }
 /** Live state of the fleet in one copy; empty where robots or a computed run replace the demo forklifts. */
 function fleet(v:Variant,time:number){
  if(inRunMode()||automation&&v==='B')return [];
  return generator.sample(v,time).vehicles.map((p,i)=>({id:p.id,driver:forkliftDrivers[i],x:p.x,z:p.z,yaw:p.yaw,phase:p.phase,moving:p.moving,waiting:p.waiting,carry:!!(p.carry??p.loaded),speed:p.speed??0,progress:p.progress??0,done:p.done??0,queued:p.queued??0}));
 }
 function actorPose(v:Variant,time:number,id:string){
  const isRun=inRunMode(),tl=runs[v];
  const f=isRun?(tl?tl.sample(Math.min(time,tl.horizon_s)):emptyFrame):generator.sample(v,time);
  const w=f.workers.find(x=>x.id===id);
  if(!w)return null;
  const active=!isRun&&automation&&v==='B'?robots:undefined;
  const p=active?.workerAt(w,time)??w;
  return {x:p.x,y:p.y,z:p.z,yaw:p.yaw,moving:p.moving,loaded:p.loaded,waiting:p.waiting,phase:p.phase,cart:p.cart};
 }
 scene.add(root);root.updateWorldMatrix(true,true);
 const base=new THREE.Matrix4();
 function setFilmShadows(on:boolean){
  filmShadows=on;
  for(const b of [cubeBatches.dark,cubeBatches.yellow,cubeBatches.wood,cubeBatches.carton,cubeBatches.teal,cubeBatches.rubber,wheels,truckBody,truckWheels,...Object.values(forklifts)]){
   b.mesh.castShadow=on;
  }
  for(const part of parts)part.mesh.castShadow=on;yard.setShadows(on);decor.setShadows(on);storage.setShadows(on);
 }
 function setFilmContacts(on:boolean){filmContacts=on;if(!on)contactEntries.length=0;}
 function pushContact(x:number,z:number,sx:number,sz:number,yaw:number){contactEntries.push({x,z,sx,sz,yaw});}
 function apply(v:Variant,t:number){
  if(disposed)return;
  const isRun=inRunMode(),tl=runs[v];
  const f=isRun?(tl?tl.sample(Math.min(t,tl.horizon_s)):{...emptyFrame,at:t}):{...generator.sample(v,t),carts:[] as ShiftPose[]};
  variant=v;at=isRun?t:f.at;const frameT=f.at;for(const b of batches)b.count=0;if(filmContacts)contactEntries.length=0;let nativeIndex=0;nativeVisibleIds.length=0;farVisibleIds.length=0;visibleForklifts.length=0;
  const automated=automation&&v==='B'&&!isRun?robots:undefined,robotFrame=automated?.at(frameT);
  if(automated&&robotFrame)robotScene?.apply(robotFrame.robots,automated.docks,stop);else robotScene?.hide();
  while(workerMatrices.length<f.workers.length)workerMatrices.push(new THREE.Matrix4());
  for(let i=0;i<f.workers.length;i++){
   const source=f.workers[i];if(automated&&source.vehicle!==null)continue;
   const p=automated?.workerAt(source,frameT)??source;if(!inView(p))continue;const driver=p.vehicle!==null,m=workerMatrices[i],shift=p.cart?-.48:0;
   pose(p,m,Math.sin(p.yaw)*shift,0,Math.cos(p.yaw)*shift);
   if(driver){const veh=f.vehicles[p.vehicle!];pose(veh,m,0,.46,0);m.multiply(matrix.makeRotationX(veh.pitch??0));}
   else if(filmContacts){pushContact(p.x+Math.sin(p.yaw)*shift,p.z+Math.cos(p.yaw)*shift,0.78,0.78,p.yaw);}
   if(far&&!detail&&!driver){far.mesh.setMatrixAt(far.count,m);far.mesh.setColorAt(far.count++,color.set(WORKER_ROLE_DEFINITIONS[p.role].color));farVisibleIds.push(p.id);}
   const loop=frameT*.45+i*.37;
   if(detail||!far||driver){const holds=(p.cart||p.loaded)&&!p.parked;for(const part of parts){const now=driver?part.seat:p.moving?blend(holds?part.carry:part.poses,p.step):p.working?blend(part.work,loop):p.cart?part.carry[0]:blend(part.idle,loop*.4);partMatrix.multiplyMatrices(m,stop>0&&!driver?settle(now,holds?part.carry[0]:part.idle[0],stop):now);part.mesh.setMatrixAt(nativeIndex,partMatrix);if(part.tint)part.mesh.setColorAt(nativeIndex,color.set(WORKER_ROLE_DEFINITIONS[p.role].color));}nativeVisibleIds.push(p.id);nativeIndex++;}
   if(p.cart){const c=p.parked?{...p,...p.parked}:p;pose(c,base);cart(base,p.loaded,p.fill);if(filmContacts)pushContact(c.x+Math.sin(c.yaw)*0.33,c.z+Math.cos(c.yaw)*0.33,0.92,1.08,c.yaw);}
   else if(p.loaded&&!driver&&p.role!=='packer'){put(cubeBatches.carton,m,0,1.03,.4,.42,.34,.34);}
   if(p.extra){pose(p,base);put(extraRings,base,0,.025,0,1,1,1);}
   if(p.waiting&&effects!=='off'){pose(p,base);put(halos,base,0,.035,0,1,1,1);if(effects==='full'&&!viewIsPerspective)put(alerts,base,0,2.2,0,1,1,1);}
  }
  for(const part of parts){part.mesh.count=nativeIndex;part.mesh.userData.semanticIds=nativeVisibleIds;part.mesh.instanceMatrix.needsUpdate=true;if(part.tint&&part.mesh.instanceColor)part.mesh.instanceColor.needsUpdate=true;}
  if(far){far.mesh.userData.semanticIds=farVisibleIds;if(far.mesh.instanceColor)far.mesh.instanceColor.needsUpdate=true;}
  if(!automated)for(let vi=0;vi<f.vehicles.length;vi++){
   const p=f.vehicles[vi];if(!inView(p))continue;
   if(filmContacts)pushContact(p.x-Math.sin(p.yaw)*0.1,p.z-Math.cos(p.yaw)*0.1,1.65,2.45,p.yaw);
   pose(p,base);forklift(base,p);if(stop>0)put(stopRings,base,0,.04,0,2.1*(.4+.6*stop),1,2.1*(.4+.6*stop));visibleForklifts.push(forkliftDrivers[vi]);
  }
  if(robotFrame){for(const p of robotFrame.belt){pose(p,base);cargo(base,false);}}
  else for(const p of f.belt)if(p.visible){pose(p,base);cargo(base,false);}
  for(const p of f.staging)if(p.visible){pose(p,base);cargo(base,true,p.kind==='oversize');if(filmContacts)pushContact(p.x,p.z,p.kind==='oversize'?2.0:1.4,1.2,p.yaw);}
  for(const c of f.carts)if((c as {visible?:boolean}).visible!==false){pose(c,base);cart(base,false);if(filmContacts)pushContact(c.x+Math.sin(c.yaw)*0.33,c.z+Math.cos(c.yaw)*0.33,0.92,1.08,c.yaw);}
  // The rejected oversize pallet is beside LONG, placed from the plan-derived fleet path.
  if(!isRun&&shiftProblemActive('slot-fit',v,frameT)){pose(generator.rejectedPallet,base);cargo(base,true,true);if(effects!=='off'&&!viewIsPerspective)put(alerts,base,0,1.7,0,2,2,2);}
  if(filmTruck&&v==='A'&&!inRunMode()){const i=yardPorts.findIndex(p=>p.port_id===filmTruck![0]),q=yardTruckPose(yardPorts[i],'A',filmTruck[1]+frameT);if(f.trucks[i])Object.assign(f.trucks[i],{x:q.x,z:q.z,yaw:q.yaw,roll:q.roll,progress:q.shown,visible:q.visible,moving:q.moving});}
  // «Что если»: the second copy shows the closed gate and the trucks waiting for it.
  let yardTrucks:readonly YardTruck[]=f.trucks as unknown as YardTruck[];const closed=!!closure&&v==='B'&&!isRun;if(closureMesh)closureMesh.visible=closed;
  if(closed){
   const port=yardPorts[closure!.port],g=gateFrame(port,'B'),room=Math.min(QUEUE_MAX,closure!.queue,Math.max(1,Math.floor((g.run-4)/9.4)));
   yardTrucks=[...yardTrucks.map((q,i)=>{const n=yardPorts[i].outward_normal,wall=n[0]===port.outward_normal[0]&&n[2]===port.outward_normal[2];return i===closure!.port||wall&&q.moving?{...q,visible:false}:q;}),
    ...Array.from({length:room},(_,i)=>{const q=g.at(4+i*9.4,g.inLane);return {x:q[0],y:0,z:q[1],yaw:Math.atan2(-g.e[0],-g.e[1]),visible:true,moving:false,roll:0,progress:1};})];
  }
  glowZone(v,frameT);
  decor.apply(v);storage.apply(v,inRunMode());yard.apply(v,frameT,yardTrucks);
  for(const p of yardTrucks)if(p.visible){
   pose(p as unknown as ShiftPose,base);const k=p.progress??1;if(k<1)base.multiply(matrix.makeScale(k,k,k));
   put(truckBody,base,0,0,0,1,1,1);for(const x of [-.98,.98])for(const z of TRUCK_WHEELS)spin(truckWheels,base,x,TRUCK_WHEEL_R,z,(p.roll??0)/TRUCK_WHEEL_R,0);
   if(filmContacts)pushContact(p.x,p.z,3.2,8.4,p.yaw);
  }
  for(const b of batches){if(b.native)continue;b.mesh.count=b.count;b.mesh.instanceMatrix.needsUpdate=true;}
  root.updateWorldMatrix(true,false);
  void filmShadows;
 }
 function actorPosition(v:Variant,t:number,id:string):XYZ|undefined{
  const isRun=inRunMode(),tl=runs[v];
  const source=(isRun?(tl?tl.sample(Math.min(t,tl.horizon_s)):emptyFrame):generator.sample(v,t)).workers.find(w=>w.id===id);
  if(!source)return undefined;const active=!isRun&&automation&&v==='B'?robots:undefined;if(active&&source.vehicle!==null)return undefined;
  const p=active?.workerAt(source,t)??source,offset=p.cart?-.48:0;return[p.x+Math.sin(p.yaw)*offset,p.vehicle!==null?2.6:2.1,p.z+Math.cos(p.yaw)*offset];
 }
 function workers(v:Variant,t:number){return generator.workers(v,t);}
 function mountRobots(){if(!robots||robotScene)return;robotScene=createTwinRobotsScene(scene,robots.at(at).robots,robots.docks.length);if(viewCamera instanceof THREE.OrthographicCamera)robotScene.setView(viewCamera);}
 // The C schedule takes several seconds of CPU. Build it in idle slices as soon as
 // the B plan is known, so switching to C is instant and never freezes a frame.
 function buildRobots(){
  robotsBuild?.abort();const control=new AbortController(),source=generator;robotsBuild=control;
  createTwinRobotsAsync(bundle,currentPlan,source,control.signal,()=>automation).then(next=>{
   if(disposed||control.signal.aborted||source!==generator)return;robotsBuild=undefined;robots=next;
   if(automation){mountRobots();apply(variant,at);}for(const f of robotsReady)f();
  },error=>{if(!control.signal.aborted)console.error('C schedule failed',error);});
 }
 // Dispatcher rules replay the measured shift second by second (~0.4 s per copy): idle slices too.
 function buildDispatcher(){
  dispatchBuild?.abort();const control=new AbortController(),source=generator;dispatchBuild=control;
  runInIdle((function*(){const A=yield* buildDispatcherTimeline(bundle,source,'A'),B=yield* buildDispatcherTimeline(bundle,source,'B');return {A,B,evaluation:evaluateForecasts(A.alerts)};})(),control.signal).then(next=>{
   if(disposed||control.signal.aborted||source!==generator)return;dispatchBuild=undefined;dispatch=next;for(const f of robotsReady)f();
  },error=>{if(!control.signal.aborted)console.error('Dispatcher failed',error);});
 }
 function setPlan(next:WarehouseLayoutPlan|null,nextAccess:WarehouseLayoutAccessResult|null){if(disposed)return;generator=createTwinShiftGenerator(bundle,policy,next,nextAccess);currentPlan=next;decor.setMoved(movedZones(next));storage.setPlan(next?.modules??null,planSpare(next));robots=undefined;robotScene?.dispose();robotScene=undefined;dispatch=undefined;if(!runMode){buildRobots();buildDispatcher();}apply(variant,at);}
 function setAutomation(next:boolean){
  if(inRunMode())next=false;
  automation=next;
  if(next)mountRobots();else {robotScene?.dispose();robotScene=undefined;}
 }
 function snapshot(){return generator.snapshot(at);}
 function setRunMode(next:boolean){if(disposed)return;runMode=next;if(next){robotsBuild?.abort();dispatchBuild?.abort();automation=false;robotScene?.dispose();robotScene=undefined;}apply(variant,at);}
 function setRun(next:CoordinatorTimeline|undefined,v:Variant='A'){if(disposed)return;if(next)runs[v]=next;else delete runs[v];apply(variant,at);}
 function dispose(){if(disposed)return;disposed=true;for(const g of glows)g.removeFromParent();glowGeo.dispose();glowMat.dispose();robotsBuild?.abort();dispatchBuild?.abort();robotsReady.clear();robotScene?.dispose();yard.dispose();decor.dispose();storage.dispose();setLettering(true);root.removeFromParent();for(const s of saved)s.node.visible=s.visible;for(const b of batches)b.mesh.dispose();for(const o of owned)o.dispose();}
 if(!runMode){buildRobots();buildDispatcher();}
 return {apply,actorPosition,actorPose,workers,setPlan,snapshot,setView,setAutomation,setRun,setRunMode,hasRun:inRunMode,runTimeline:(v:Variant='A')=>runs[v]??null,vehiclePose,fleet,setFilmShadows,setFilmContacts,filmContacts:()=>contactEntries as readonly FilmContactEntry[],
  runSummary:(t:number,v:Variant='A')=>{const tl=runs[v];if(!tl)return null;return {run_id:tl.run_id,horizon_s:tl.horizon_s,beyond_horizon:t>tl.horizon_s,...tl.sample(Math.min(t,tl.horizon_s)).summary};},
  runFrame:(t:number,v:Variant='A')=>{const tl=runs[v];return tl?tl.sample(Math.min(t,tl.horizon_s)):null;},
  setClosure(next:{port:number;queue:number}|null){
   if(closure?.port!==next?.port||!next){closureMesh?.removeFromParent();closureMesh?.geometry.dispose();closureMesh=null;}
   closure=next;
   if(next&&!closureMesh){closureMesh=new THREE.Mesh(createClosureGeometry(yardPorts[next.port]),forkliftPaint);closureMesh.name='what_if_closure';closureMesh.layers.set(1);root.add(closureMesh);closureMesh.updateMatrixWorld();}
   apply(variant,at);
  },
  /** Emergency stop, 0 (running) to 1 (everything stands). The page freezes the clock; here only the look changes. */
  setStop(next:number){if(next===stop)return;stop=next;apply(variant,at);},
  robotDecision:(taskId:string)=>automation?robots?.decisions.find(d=>d.task_id===taskId)??null:null,
  async robotMoments():Promise<RobotMoments|null>{
   const source=robots;if(!source)return null;
   if(moments?.source!==source){const gen=generator;moments={source,found:runInIdle(findRobotMoments({at:t=>source.at(t).robots,decisions:source.decisions,
    people:t=>gen.sample('B',t).workers.filter(w=>w.vehicle===null).map(w=>source.workerAt(w,t)??w)}),undefined,()=>true)};}
   return moments.found;
  },
  setFilmTruck:(next:[string,number]|null)=>{filmTruck=next;},truckPose:(portId:string,time:number)=>{const p=yardPorts.find(q=>q.port_id===portId);return !p||!filmTruck||filmTruck[0]!==portId?null:yardTruckPose(p,'A',filmTruck[1]+time);},setStorageShown:(on:boolean)=>{storage.setShown(on);apply(variant,at);},robotsReady:()=>!!robots,onRobotsReady:(f:()=>void)=>{robotsReady.add(f);return ()=>robotsReady.delete(f);},
  robotSnapshot:(t:number)=>automation?robots?.snapshot(t)??null:null,
  /** A: advisory rules over copy A. second: only for C, where the same rules run on the B layout and robots act. */
  dispatcherSnapshot:(t:number)=>dispatch?{A:dispatcherBlockA(dispatch.A,dispatch.evaluation,t),second:automation&&robots?dispatcherBlockC(dispatch.B,robots.decisions,t):null}:null,
  robot:(id:string,t:number)=>automation?robots?.at(t).robots.find(r=>r.id===id):undefined,
  routeSummary:()=>{let A_m=0,B_m=0,count=0;for(const a of generator.actors)if(a.cart||a.vehicle!==null){A_m+=a.paths.A.length*2;B_m+=a.paths.B.length*2;count++;}return {count,A_m,B_m};},actorInfo:(id:string)=>{const a=generator.actors.find(a=>a.id===id);return a?{id:a.id,role:a.role,extra:a.extra,zone:a.zone,A_m:a.paths.A.length*2,B_m:a.paths.B.length*2,vehicle:a.vehicle===null?null:generator.fleet[a.vehicle].id}:null;},summary:(v:Variant,t:number)=>generator.sample(v,t).summary,carrierFrames:()=>[],dynamicObjects:()=>[root],setEffects:(v:Effects)=>{effects=v;},setDetail:(v:boolean)=>{detail=v;},dispose};
}
export type TwinShiftScene=ReturnType<typeof createTwinShiftScene>;
