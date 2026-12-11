/**
 * 3D view of one compiled WarehouseSpec (qoima.warehouse-compiled.v1 from /api/v3/warehouses/{id}/compiled).
 * Geometry comes only from the compiled record: module footprints, slot usable boxes, station footprints and ports.
 * Staff and equipment have no coordinates in the spec (only a home zone), so they are drawn as markers laid out on a
 * fixed grid inside that zone; the panel labels those positions as illustrative.
 */
import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {GLB,fetchVerifiedGlb} from '../twin/twinRobotsScene';
import bindings from '../warehouseAssetBindings.json';

type XZ=[number,number];
type Box={min:[number,number,number];max:[number,number,number]};
export type CompiledSlot={slot_id:string;module_id:string;zone_id:string;rack_type:string;level:number;bay:number;usable_dimensions_xyz_m:[number,number,number];usable_bounds:Box;usable_volume_m3:number;cell_payload_kg:number;reserve:boolean;access:'walk'|'forklift';reachable?:boolean;distance_to_port_m?:number|null;stock?:{sku_id:string;handling_units:number}[];stock_mass_kg?:number;stock_volume_m3?:number};
export type CompiledModule={module_id:string;rack_type:string;zone_id:string;source:string;pos_xz:XZ;yaw_rad:number;footprint_xz:XZ[];outer_bounds:Box;footprint_m2:number;module_payload_kg:number};
export type CompiledStation={station_id:string;kind:string;zone_id:string|null;footprint_xz:XZ[];height_m:number};
export type Issue={code:string;severity:'error'|'warning';entity:string;message:string;[k:string]:unknown};
export type Summary={slots:number;slots_with_stock:number;usable_volume_m3:number;stock_volume_m3:number;fill_ratio:number|null};
export type Compiled={spec_sha256:string;modules:CompiledModule[];slots:CompiledSlot[];stations:CompiledStation[];ports:{port_id:string;kind:string;vehicle:boolean;pos_xz:XZ;open_to:string[]}[];
 volume:{floor_area_m2:number;gross_volume_m3:number;rack_footprint_m2:number;modules:number;all:Summary;active:Summary;reserve:Summary;by_zone:Record<string,Summary>;stock_mass_kg:number};issues:Issue[];valid:boolean;
 traffic:Record<string,{reachable_cells:number;free_cells:number}>};
export type Spec={spec_id:string;name:string;building:{width_x_m:number;length_z_m:number;clear_height_m:number};rack_types:Record<string,unknown>;
 zones:{zone_id:string;kind:string;label?:string;rect:{min:XZ;max:XZ}}[];ports:{port_id:string;kind:string;pos_xz:XZ;width_m:number;vehicle:boolean}[];
 staff:{actor_id:string;role:string;home_zone:string}[];equipment:{equipment_id:string;kind:string;home_zone:string}[];[k:string]:unknown};
export type PickKind='slot'|'module'|'station'|'port'|'zone'|'staff'|'equipment';

const ZONE_COLOR:Record<string,string>={storage:'#7FA79C',reserve:'#C9A55C',inbound:'#5C8FD1',outbound:'#0E8076',packing:'#9A7FC9',buffer:'#A6B3AE',charging:'#E5A00D',office:'#8A9692',aisle:'#D5DEDA',other:'#B8C2BE'};
export const ROLE_COLOR:Record<string,string>={picker:'#0E8076',packer:'#9A7FC9',receiver:'#2F7FD1',shipper:'#E07A3F',driver:'#C9A55C',supervisor:'#1C2A28',other:'#63726E'};
const SLOT={empty:new THREE.Color('#CBD5D1'),reserve:new THREE.Color('#DCCFAE'),stock:new THREE.Color('#0E8076'),light:new THREE.Color('#8FD6CA'),blocked:new THREE.Color('#E5484D'),selected:new THREE.Color('#F2B705')};
export const MARKER_PITCH_M=1.2;
/** Accepted, hash-pinned models for staff and equipment kinds; other kinds keep a plain box. */
const MODELS:Record<string,{id:string;sha256:string}>={staff:{id:'worker-base',sha256:bindings['worker-base'].sha256},forklift:{id:'forklift',sha256:bindings.forklift.sha256},
 amr:GLB.amr,agv:GLB.agv,arm:GLB.arm,drone:GLB.drone,charger:GLB.dock};

/** Deterministic marker spots inside a zone rectangle: row-major grid from the zone's min corner, MARKER_PITCH_M apart. */
export function markerSpots(rect:{min:XZ;max:XZ},n:number):XZ[]{
 const cols=Math.max(1,Math.floor((rect.max[0]-rect.min[0])/MARKER_PITCH_M)),out:XZ[]=[];
 for(let i=0;i<n;i++)out.push([rect.min[0]+MARKER_PITCH_M*(.5+i%cols),rect.min[1]+MARKER_PITCH_M*(.5+Math.floor(i/cols))]);
 return out;
}

export function createBuilderScene(host:HTMLElement,onPick:(kind:PickKind,id:string)=>void){
 const renderer=new THREE.WebGLRenderer({antialias:true});renderer.setPixelRatio(Math.min(devicePixelRatio,2));host.append(renderer.domElement);
 const scene=new THREE.Scene();scene.background=new THREE.Color('#E9EFEC');
 const camera=new THREE.PerspectiveCamera(40,1,.1,4000),controls=new OrbitControls(camera,renderer.domElement);controls.enableDamping=true;controls.zoomToCursor=true;controls.maxPolarAngle=Math.PI*.49;
 scene.add(new THREE.HemisphereLight('#ffffff','#9fb0aa',2.2));const sun=new THREE.DirectionalLight('#ffffff',1.6);sun.position.set(.4,1,.25);scene.add(sun);
 let group=new THREE.Group(),slotMesh:THREE.InstancedMesh|null=null,slots:CompiledSlot[]=[],flagged=new Set<string>(),selectedSlot:string|null=null,fitted='';
 const pickables:THREE.Object3D[]=[];scene.add(group);
 const loader=new GLTFLoader(),models=new Map<string,THREE.Object3D|'loading'|'failed'>(),shared=new Set<unknown>();let last:[Spec,Compiled]|null=null;
 /** Clone of a loaded model standing on the floor and centred on its own footprint; null until it has loaded (or if it failed). */
 function model(key:string){
  const m=models.get(key);if(m instanceof THREE.Object3D)return m.clone();
  if(!m&&MODELS[key]){models.set(key,'loading');fetchVerifiedGlb(MODELS[key].id,MODELS[key].sha256,loader).then(asset=>{
   const b=new THREE.Box3().setFromObject(asset),c=b.getCenter(new THREE.Vector3());asset.position.set(-c.x,-b.min.y,-c.z);const g=new THREE.Group();g.add(asset);
   g.traverse(o=>{const mesh=o as THREE.Mesh;if(mesh.isMesh){shared.add(mesh.geometry);[mesh.material].flat().forEach(x=>shared.add(x));}});
   models.set(key,g);if(last)show(...last);
  }).catch(e=>{models.set(key,'failed');console.warn('builder model',key,e);});}
  return null;
 }
 let frame=0;const draw=()=>{frame=0;if(controls.update())request();renderer.render(scene,camera);};
 function request(){if(!frame)frame=requestAnimationFrame(draw);}
 controls.addEventListener('change',request);
 const resize=()=>{const w=host.clientWidth||1,h=host.clientHeight||1;renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();request();};
 const ro=new ResizeObserver(resize);ro.observe(host);

 function release(g:THREE.Object3D){g.traverse(o=>{const m=o as THREE.Mesh;if(m.geometry&&!shared.has(m.geometry))m.geometry.dispose();const mat=m.material;(Array.isArray(mat)?mat:mat?[mat]:[]).forEach(x=>{if(!shared.has(x))x.dispose();});});}
 function slotColor(s:CompiledSlot){
  if(s.slot_id===selectedSlot)return SLOT.selected;
  if(s.reachable===false||flagged.has(s.slot_id))return SLOT.blocked;
  if(s.stock?.length)return SLOT.light.clone().lerp(SLOT.stock,Math.min(1,(s.stock_volume_m3??0)/s.usable_volume_m3));
  return s.reserve?SLOT.reserve:SLOT.empty;
 }
 function paintSlots(){if(!slotMesh)return;slots.forEach((s,i)=>slotMesh!.setColorAt(i,slotColor(s)));if(slotMesh.instanceColor)slotMesh.instanceColor.needsUpdate=true;request();}
 function tag(o:THREE.Object3D,kind:PickKind,id:string){o.userData={kind,id};pickables.push(o);return o;}
 function boxAt(c:XZ,y0:number,size:[number,number,number],yaw:number,color:string,opacity=1){
  const m=new THREE.Mesh(new THREE.BoxGeometry(...size),new THREE.MeshStandardMaterial({color,roughness:.8,transparent:opacity<1,opacity}));
  m.position.set(c[0],y0+size[1]/2,c[1]);m.rotation.y=-yaw;return m;
 }
 /** Rectangle footprint (4 corners in order) → centre, edge lengths and the angle of the first edge. */
 function rect(p:XZ[]){return{c:[p.reduce((s,v)=>s+v[0],0)/p.length,p.reduce((s,v)=>s+v[1],0)/p.length] as XZ,w:Math.hypot(p[1][0]-p[0][0],p[1][1]-p[0][1]),d:Math.hypot(p[3][0]-p[0][0],p[3][1]-p[0][1]),a:Math.atan2(p[1][1]-p[0][1],p[1][0]-p[0][0])};}
 /** Extruded outline: bottom loop, top loop and verticals of each footprint polygon, as one draw call. */
 function frameLines(polys:{poly:XZ[];top:number}[],color:string){
  const p:number[]=[];
  for(const {poly,top} of polys)poly.forEach((a,i)=>{const b=poly[(i+1)%poly.length];p.push(a[0],0,a[1],b[0],0,b[1],a[0],top,a[1],b[0],top,b[1],a[0],0,a[1],a[0],top,a[1]);});
  const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(p,3));
  return new THREE.LineSegments(g,new THREE.LineBasicMaterial({color}));
 }
 function addSlots(c:Compiled){
  const yaw=new Map(c.modules.map(m=>[m.module_id,m.yaw_rad])),mat=new THREE.Matrix4(),q=new THREE.Quaternion(),up=new THREE.Vector3(0,1,0);
  slotMesh=new THREE.InstancedMesh(new THREE.BoxGeometry(1,1,1),new THREE.MeshStandardMaterial({roughness:.7}),Math.max(1,slots.length));slotMesh.count=slots.length;
  slots.forEach((s,i)=>{const b=s.usable_bounds,[ux,uy,uz]=s.usable_dimensions_xyz_m;q.setFromAxisAngle(up,-(yaw.get(s.module_id)??0));
   mat.compose(new THREE.Vector3((b.min[0]+b.max[0])/2,(b.min[1]+b.max[1])/2,(b.min[2]+b.max[2])/2),q,new THREE.Vector3(ux*.94,uy*.9,uz*.94));slotMesh!.setMatrixAt(i,mat);slotMesh!.setColorAt(i,slotColor(s));});
  slotMesh.userData={kind:'slot'};pickables.push(slotMesh);group.add(slotMesh);
 }
 function addPeople(spec:Spec){
  type Marker={kind:'staff'|'equipment';key:string;id:string;color:string;size:[number,number,number]};
  const zones=new Map(spec.zones.map(z=>[z.zone_id,z])),byZone=new Map<string,Marker[]>();
  const put=(zid:string,v:Marker)=>{const l=byZone.get(zid)??[];l.push(v);byZone.set(zid,l);};
  for(const s of spec.staff)put(s.home_zone,{kind:'staff',key:'staff',id:s.actor_id,color:ROLE_COLOR[s.role]??ROLE_COLOR.other,size:[.45,1.7,.45]});
  for(const e of spec.equipment)put(e.home_zone,{kind:'equipment',key:e.kind,id:e.equipment_id,color:'#4A5754',size:[.9,1.1,.9]});
  for(const [zid,list] of byZone){
   const z=zones.get(zid);if(!z)continue;
   // Equipment is larger than people: give it a wider pitch so models do not overlap.
   const pitch=list.some(m=>m.kind==='equipment')?2.6:1;
   markerSpots({min:z.rect.min,max:[z.rect.min[0]+(z.rect.max[0]-z.rect.min[0])/pitch,z.rect.max[1]]},list.length).forEach((p,i)=>{
    const m=list[i],at:XZ=[z.rect.min[0]+(p[0]-z.rect.min[0])*pitch,z.rect.min[1]+(p[1]-z.rect.min[1])*pitch],obj=model(m.key);
    if(!obj){group.add(tag(boxAt(at,0,m.size,0,m.color),m.kind,m.id));return;}
    obj.position.set(at[0],0,at[1]);group.add(tag(obj,m.kind,m.id));
    if(m.kind==='staff'){const disc=new THREE.Mesh(new THREE.CircleGeometry(.36,24),new THREE.MeshBasicMaterial({color:m.color}));disc.rotation.x=-Math.PI/2;disc.position.set(at[0],.006,at[1]);group.add(tag(disc,m.kind,m.id));}
   });
  }
 }

 function show(spec:Spec,c:Compiled){
  last=[spec,c];scene.remove(group);release(group);group=new THREE.Group();scene.add(group);pickables.length=0;
  const {width_x_m:W,length_z_m:L,clear_height_m:H}=spec.building;
  const floor=new THREE.Mesh(new THREE.PlaneGeometry(W,L),new THREE.MeshStandardMaterial({color:'#F5F8F6',roughness:1}));floor.rotation.x=-Math.PI/2;floor.position.set(W/2,0,L/2);group.add(floor);
  group.add(frameLines([{poly:[[0,0],[W,0],[W,L],[0,L]],top:H}],'#9AAAA5'));
  for(const z of spec.zones){
   const w=z.rect.max[0]-z.rect.min[0],d=z.rect.max[1]-z.rect.min[1];
   const m=new THREE.Mesh(new THREE.PlaneGeometry(w,d),new THREE.MeshBasicMaterial({color:ZONE_COLOR[z.kind]??ZONE_COLOR.other,transparent:true,opacity:.22,depthWrite:false}));
   m.rotation.x=-Math.PI/2;m.position.set(z.rect.min[0]+w/2,.004,z.rect.min[1]+d/2);group.add(tag(m,'zone',z.zone_id));
  }
  group.add(frameLines(c.modules.map(m=>({poly:m.footprint_xz,top:m.outer_bounds.max[1]})),'#5E6E6A'));
  for(const m of c.modules){const r=rect(m.footprint_xz),hit=boxAt(r.c,0,[r.w,m.outer_bounds.max[1],r.d],r.a,'#000');hit.visible=false;group.add(tag(hit,'module',m.module_id));}
  slots=c.slots;flagged=new Set(c.issues.flatMap(i=>i.entity.split('|')));addSlots(c);
  for(const st of c.stations){const r=rect(st.footprint_xz);group.add(tag(boxAt(r.c,0,[r.w,st.height_m,r.d],r.a,flagged.has(st.station_id)?'#E5484D':'#B9C6C1'),'station',st.station_id));}
  for(const p of spec.ports){
   const onX=Math.min(p.pos_xz[1],L-p.pos_xz[1])<Math.min(p.pos_xz[0],W-p.pos_xz[0]),h=p.vehicle?3.2:2.2;
   group.add(tag(boxAt(p.pos_xz,0,onX?[p.width_m,h,.25]:[.25,h,p.width_m],0,flagged.has(p.port_id)?'#E5484D':p.kind==='inbound'?'#2F7FD1':'#0E8076',.85),'port',p.port_id));
  }
  addPeople(spec);
  if(fitted!==spec.spec_id){fitted=spec.spec_id;const r=Math.max(W,L);controls.target.set(W/2,0,L/2);camera.position.set(W/2-r*.35,r*.75,L/2+r*.9);camera.far=r*20;camera.updateProjectionMatrix();}
  resize();
 }

 // Raycasting also hits invisible module boxes (Raycaster ignores `visible`), so a click on a rack picks the cell if one is hit,
 // else the module; zone floors are picked only when nothing else is under the cursor.
 const ray=new THREE.Raycaster(),ndc=new THREE.Vector2();let down:[number,number]|null=null;
 renderer.domElement.addEventListener('pointerdown',e=>{down=[e.clientX,e.clientY];});
 renderer.domElement.addEventListener('pointerup',e=>{
  if(!down||Math.hypot(e.clientX-down[0],e.clientY-down[1])>4)return;const r=renderer.domElement.getBoundingClientRect();
  ndc.set((e.clientX-r.left)/r.width*2-1,-(e.clientY-r.top)/r.height*2+1);ray.setFromCamera(ndc,camera);
  const owner=(o:THREE.Object3D)=>{for(let p:THREE.Object3D|null=o;p;p=p.parent)if(p.userData.kind)return p;return o;};
  const hits=ray.intersectObjects(pickables,true).map(h=>({h,o:owner(h.object)})),rank=(k:string)=>k==='zone'?2:k==='module'?1:0;
  const best=hits.sort((a,b)=>rank(a.o.userData.kind)-rank(b.o.userData.kind)||a.h.distance-b.h.distance)[0];if(!best)return;
  const hit=best.h,{kind,id}=best.o.userData as {kind:PickKind;id?:string};
  onPick(kind,kind==='slot'?slots[hit.instanceId!].slot_id:id!);
 });
 return{
  show,
  selectSlot(id:string|null){selectedSlot=id;paintSlots();},
  dispose(){cancelAnimationFrame(frame);ro.disconnect();controls.dispose();release(group);renderer.dispose();renderer.domElement.remove();},
 };
}
