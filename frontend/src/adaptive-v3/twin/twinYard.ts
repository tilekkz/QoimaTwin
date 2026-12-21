import * as THREE from 'three';
import type {XYZ} from '../warehouseTypes';
import type {Variant} from './twinScenario';
import {box,merge,painted,rod} from './twinForklift';
import {easeTrip} from './twinShiftRoutes';

/** The yard outside the walls: where trucks enter, turn, back into a gate and leave.
 * It is scenery of the demo shift. Nothing here feeds routes, KPI or the computed runs. */
export type YardPort={port_id:string;world_pos:XYZ;outward_normal:XYZ;clear_width_m:number};
export type TruckPose={x:number;z:number;yaw:number;visible:boolean;moving:boolean;roll:number;shown:number};
export const TRUCK_CYCLE_S=240,TRUCK_ARRIVE_S=42,TRUCK_LEAVE_AT_S=205;
const DRIVE_S=27,PAUSE_S=1.5,EDGE_X=22,OUTER_Z=16,SEAM_Z=6,W=144,D=72,DOCKED=4.35,PAST=8.5;

/** In «Рядом» B stands 84 m north of A, so each copy keeps half of the 12 m between them and
 * its traffic uses the free end: A from the south, B from the north. */
const extent=(v:Variant)=>v==='A'?{z0:-OUTER_Z,z1:D+SEAM_Z}:{z0:-SEAM_Z,z1:D+OUTER_Z};
/** Gate frame: n points out of the wall, e runs along it towards the yard entrance. */
export function gateFrame(p:YardPort,v:Variant){
 const [nx,,nz]=p.outward_normal,side=Math.abs(nx)>0,{z0,z1}=extent(v);
 const e:[number,number]=side?[0,v==='A'?-1:1]:[nz>0?1:-1,0];
 const run=side?(v==='A'?p.world_pos[2]-z0:z1-p.world_pos[2]):(nz>0?W+EDGE_X-p.world_pos[0]:p.world_pos[0]+EDGE_X);
 return {side,n:[nx,nz] as [number,number],e,run,inLane:side?15.5:6.5,outLane:side?11:6.5,at:(along:number,off:number):[number,number]=>[p.world_pos[0]+nx*off+e[0]*along,p.world_pos[2]+nz*off+e[1]*along]};
}
type P=[number,number];
const bezier=(a:P,c:P,b:P,u:number):{p:P;d:P}=>{const w=1-u;return {p:[w*w*a[0]+2*w*u*c[0]+u*u*b[0],w*w*a[1]+2*w*u*c[1]+u*u*b[1]],d:[2*w*(c[0]-a[0])+2*u*(b[0]-c[0]),2*w*(c[1]-a[1])+2*u*(b[1]-c[1])]};};
/** Truck pose at a moment of its 240 s cycle: in along the lane, past the gate, back into it, stay, out. */
export function truckPose(p:YardPort,v:Variant,cycle:number):TruckPose{
 const f=gateFrame(p,v),start=f.at(f.run,f.inLane),stop=f.at(-PAST,f.inLane),dock=f.at(0,DOCKED),arc=PAST+f.inLane-DOCKED;
 const pose=(q:P,dx:number,dz:number,moving:boolean,roll:number,edge:number):TruckPose=>({x:q[0],z:q[1],yaw:Math.atan2(dx,dz),visible:edge>.02,moving,roll,shown:Math.min(1,edge/5)});
 const lane=f.run+PAST;
 if(cycle<DRIVE_S){const d=easeTrip(cycle/DRIVE_S,DRIVE_S,5)*lane,u=d/lane;return pose([start[0]+(stop[0]-start[0])*u,start[1]+(stop[1]-start[1])*u],-f.e[0],-f.e[1],true,d,d);}
 if(cycle<TRUCK_ARRIVE_S){const T=TRUCK_ARRIVE_S-DRIVE_S-PAUSE_S,u=easeTrip(Math.max(0,cycle-DRIVE_S-PAUSE_S)/T,T,3),q=bezier(stop,f.at(0,f.inLane),dock,u);return pose(q.p,-q.d[0],-q.d[1],u>0&&u<1,lane-u*arc,9);}
 if(cycle<TRUCK_LEAVE_AT_S)return pose(dock,f.n[0],f.n[1],false,0,9);
 const T=TRUCK_CYCLE_S-TRUCK_LEAVE_AT_S,out=PAST+f.outLane-DOCKED,total=out+f.run-PAST,d=easeTrip((cycle-TRUCK_LEAVE_AT_S)/T,T,6)*total;
 if(d<out){const q=bezier(dock,f.at(0,f.outLane),f.at(PAST,f.outLane),d/out);return pose(q.p,q.d[0],q.d[1],true,d,9);}
 return pose(f.at(PAST+d-out,f.outLane),f.e[0],f.e[1],true,d,total-d);
}

const PAVING='#A9B5B1',LANE='#8C9A96',LINE='#F4F7F4',INK='#2C3B42',TEAL='#12897D',AMBER='#E39A1C',YELLOW='#F2B72E',WHITE='#EEF3F1',GLASS='#22343D',TYRE='#1D2326',RED='#D8412F',LEAF='#6FA287',LEAF_DARK='#55896F';
/** Rigid 8 m truck, forward +Z, rear bumper at -4, ground 0. */
export const TRUCK_WHEELS=[-2.75,-1.6,2.55] as const,TRUCK_WHEEL_R=.5;
export function createTruckGeometry(){
 const p:THREE.BufferGeometry[]=[];
 p.push(box(INK,[0,.78,-.35],[.95,.26,7.1],.04),box(INK,[0,.5,-3.85],[2.3,.16,.12],.03),box(INK,[0,.62,3.7],[2.36,.42,.3],.08));
 // Cargo box with ribs, a colour band and a framed rear door.
 p.push(box(WHITE,[0,2.35,-1.05],[2.5,2.75,5.75],.05),box(TEAL,[0,1.3,-1.05],[2.53,.34,5.77],.02));
 for(let z=-3.6;z<1.7;z+=.66)for(const x of [-1.262,1.262])p.push(box('#DCE5E2',[x,2.55,z],[.03,2.05,.07]));
 p.push(box('#C9D4D1',[0,2.4,-3.945],[2.3,2.4,.04]),box(INK,[0,2.4,-3.97],[.05,2.4,.03]));
 for(const x of [-.5,.5])p.push(rod('#8E9AA0',[x,1.3,-3.99],[x,3.5,-3.99],.025));
 for(const x of [-1.05,1.05])p.push(box(RED,[x,.8,-3.95],[.28,.16,.06]),box(YELLOW,[x*.72,.8,-3.95],[.14,.16,.06]));
 // Cab: lower hull, glass, roof fairing, grille, lights, mirrors, steps.
 p.push(box(TEAL,[0,1.5,2.85],[2.4,1.35,1.75],.12),box(GLASS,[0,2.42,2.88],[2.28,.82,1.62],.1),box(TEAL,[0,2.92,2.78],[2.34,.26,1.6],.1),box(TEAL,[0,3.2,2.3],[2.2,.5,.75],.14));
 for(const x of [-1.1,1.1])p.push(box(TEAL,[x,2.42,2.88],[.12,.86,.12]),rod(INK,[x,2.7,3.65],[x*1.28,2.7,3.75],.025),box(INK,[x*1.28,2.42,3.75],[.1,.56,.2],.03),box('#FFF6DC',[x*.8,1.02,3.74],[.38,.2,.06],.02),box(INK,[x*1.06,.78,2],[.3,.3,.5],.03));
 p.push(box(INK,[0,1.35,3.73],[1.35,.5,.05]));for(let i=0;i<3;i++)p.push(box('#8E9AA0',[0,1.2+i*.15,3.765],[1.25,.035,.03]));
 for(const x of [-.95,.95])for(const z of [-2.18,2.55])p.push(box(INK,[x,1.03,z],[.42,.07,z<0?2.35:1.15],.03));
 const w:THREE.BufferGeometry[]=[painted(new THREE.CylinderGeometry(TRUCK_WHEEL_R,TRUCK_WHEEL_R,.34,20).rotateZ(Math.PI/2),TYRE)];
 for(const x of [-.18,.18]){w.push(painted(new THREE.CylinderGeometry(.29,.29,.03,16).rotateZ(Math.PI/2).translate(x,0,0),'#D8DEDF'));for(let i=0;i<6;i++)w.push(box(INK,[x*1.08,Math.sin(i*Math.PI/3)*.18,Math.cos(i*Math.PI/3)*.18],[.02,.06,.06]));}
 return {body:merge(p),wheel:merge(w)};
}

/** Ground sign: big gate number and what the gate does. */
function signTexture(rows:{n:number;inbound:boolean}[]){
 const c=document.createElement('canvas');c.width=512;c.height=256*rows.length;const g=c.getContext('2d')!;g.textBaseline='middle';
 rows.forEach((r,i)=>{const y=i*256;g.fillStyle=r.inbound?TEAL:AMBER;g.beginPath();g.roundRect(14,y+34,168,188,34);g.fill();
  g.fillStyle='#fff';g.textAlign='center';g.font='700 150px "Segoe UI",Arial,sans-serif';g.fillText(String(r.n),98,y+134);
  g.fillStyle=INK;g.textAlign='left';g.font='650 58px "Segoe UI",Arial,sans-serif';g.fillText(r.inbound?'Приёмка':'Отгрузка',204,y+104,296);g.font='500 38px "Segoe UI",Arial,sans-serif';g.fillStyle='#5C6C70';g.fillText(`Ворота ${r.n}`,206,y+166);});
 const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;t.anisotropy=8;return t;
}
const flat=(c:string,x:number,z:number,w:number,d:number,y:number,yaw=0)=>painted(new THREE.PlaneGeometry(w,d).rotateX(-Math.PI/2).rotateY(yaw).translate(x,y,z),c);

/** Static yard of both copies plus the small moving parts: flowing arrows, dock lights and barriers. */
export function createTwinYard(ports:readonly YardPort[]){
 const root=new THREE.Group();root.name='twin_yard';
 const owned:{dispose():void}[]=[],own=<T extends {dispose():void}>(x:T)=>{owned.push(x);return x;};
 const paint=own(new THREE.MeshStandardMaterial({vertexColors:true,roughness:.82,metalness:0})),glow=own(new THREE.MeshBasicMaterial({color:'#fff'}));
 const inbound=(p:YardPort)=>p.port_id.startsWith('IN');
 const signs=own(signTexture(ports.map((p,i)=>({n:i+1,inbound:inbound(p)})))),signMat=own(new THREE.MeshBasicMaterial({map:signs,transparent:true,depthWrite:false}));
 // Arrow: a chevron lying on the ground, pointing to +Z.
 const s=new THREE.Shape();s.moveTo(-.95,-.5);s.lineTo(0,.45);s.lineTo(.95,-.5);s.lineTo(.95,.05);s.lineTo(0,1);s.lineTo(-.95,.05);s.closePath();
 const chevron=own(new THREE.ShapeGeometry(s).rotateX(Math.PI/2).scale(1,1,1));
 {const i=chevron.index!;for(let k=0;k<i.count;k+=3){const a=i.getX(k);i.setX(k,i.getX(k+2));i.setX(k+2,a);}}
 const lampGeo=own(new THREE.SphereGeometry(.17,10,8)),armGeo=own(box(WHITE,[2.1,0,0],[4.2,.12,.1]));
 const temp=new THREE.Object3D(),color=new THREE.Color(),lo={in:new THREE.Color('#B9D6CF'),out:new THREE.Color('#E6D3A6')},hi={in:new THREE.Color('#00E0C0'),out:new THREE.Color('#FFA51F')};
 type Arrow={x:number;z:number;yaw:number;s:number;in:boolean};
 const copies={} as Record<Variant,{group:THREE.Group;arrows:Arrow[];flow:THREE.InstancedMesh;lights:THREE.InstancedMesh;arms:THREE.InstancedMesh;barriers:{x:number;z:number;yaw:number;in:boolean;side:number}[]}>;
 for(const v of ['A','B'] as Variant[]){
  const group=new THREE.Group();group.name='twin_yard_'+v;root.add(group);const {z0,z1}=extent(v),parts:THREE.BufferGeometry[]=[],arrows:Arrow[]=[],barriers:{x:number;z:number;yaw:number;in:boolean;side:number}[]=[];
  // One slab around the building; only the free corners are rounded, so two copies meet without a gap.
  const x0=-EDGE_X,x1=W+EDGE_X,r=7,south=v==='A',o=new THREE.Shape(),cy0=-z1,cy1=-z0;
  const rn=south?0:r,rs=south?r:0;
  o.moveTo(x0+rn,cy0);o.lineTo(x1-rn,cy0);if(rn)o.absarc(x1-rn,cy0+rn,rn,-Math.PI/2,0,false);o.lineTo(x1,cy1-rs);if(rs)o.absarc(x1-rs,cy1-rs,rs,0,Math.PI/2,false);o.lineTo(x0+rs,cy1);if(rs)o.absarc(x0+rs,cy1-rs,rs,Math.PI/2,Math.PI,false);o.lineTo(x0,cy0+rn);if(rn)o.absarc(x0+rn,cy0+rn,rn,Math.PI,Math.PI*1.5,false);
  const h=new THREE.Path();h.moveTo(-.55,.55);h.lineTo(-.55,-D-.55);h.lineTo(W+.55,-D-.55);h.lineTo(W+.55,.55);h.closePath();o.holes.push(h);
  parts.push(painted(new THREE.ExtrudeGeometry(o,{depth:.7,bevelEnabled:false,curveSegments:10}).rotateX(-Math.PI/2).translate(0,-.72,0),PAVING));
  const e=south?-1:1,zEnd=south?z0:z1;
  // Two lanes on the west and east sides, one along the north and south walls.
  for(const [wall,dir] of [[0,-1],[W,1]] as const){
   const cx=wall+dir*13.25,len=z1-z0;parts.push(flat(LANE,cx,(z0+z1)/2,9.6,len,.012));
   for(const off of [8.45,18.05])parts.push(flat(LINE,wall+dir*off,(z0+z1)/2,.14,len,.03));
   for(let z=z0+2;z<z1-1;z+=4)parts.push(flat(LINE,cx,z,.14,2,.03));
   const far=Math.max(...ports.filter(p=>p.outward_normal[0]===dir).map(p=>gateFrame(p,v).run));
   for(let d=5;d<far+4;d+=5){const z=zEnd-e*d;arrows.push({x:wall+dir*15.5,z,yaw:e>0?Math.PI:0,s:-d,in:true});if(d<far-6)arrows.push({x:wall+dir*11,z,yaw:e>0?0:Math.PI,s:d,in:false});}
   // Entrance: booth between the kerb and the lanes, a barrier over each lane.
   const bz=zEnd-e*3;parts.push(box(WHITE,[wall+dir*19.8,1.25,bz],[1.9,2.5,2.4],.06),box(GLASS,[wall+dir*19.8,1.6,bz],[1.94,.85,2.1]),box(TEAL,[wall+dir*19.8,2.6,bz],[2.3,.18,2.8],.05));
   for(const [off,inn] of [[17.9,true],[8.6,false]] as const){parts.push(box(YELLOW,[wall+dir*off,.55,bz],[.34,1.1,.34],.04));barriers.push({x:wall+dir*off,z:bz,yaw:(off>13?dir:-dir)>0?Math.PI:0,in:inn,side:dir});}
   // Parked trailers between the two gates of this wall.
   for(let i=0;i<4;i++){const z=30+i*4,x=wall+dir*4.6;for(const k of [-1.75,1.75])parts.push(flat(LINE,x,z+k*1.14,7.4,.1,.03));if(i!==(dir>0?1:2)){parts.push(box(i%2?WHITE:'#DDE7E3',[x,2.25,z],[6.9,2.6,2.45],.05),box(i%2?AMBER:TEAL,[x,1.2,z],[6.92,.26,2.48],.02),box(INK,[x,.8,z],[6.6,.2,1]));for(const k of [-1.05,1.05]){for(const w of [1.9,2.9])parts.push(painted(new THREE.CylinderGeometry(.47,.47,.3,14).rotateX(Math.PI/2).translate(x-dir*w,.47,z+k),TYRE));parts.push(rod('#8E9AA0',[x+dir*2.4,0,z+k*.7],[x+dir*2.4,.75,z+k*.7],.07));}}}
   for(let z=z0+12;z<z1-4;z+=18){const x=wall+dir*20.3;parts.push(rod(INK,[x,0,z],[x,6.2,z],.08),rod(INK,[x,6.2,z],[x-dir*2.2,6.4,z],.05),box('#FFF6DC',[x-dir*2.2,6.34,z],[.9,.1,.34],.03));
    const tz=z+9;if(tz<z1-3)parts.push(rod('#7B6650',[x,0,tz],[x,1.4,tz],.13),painted(new THREE.IcosahedronGeometry(1.35,1).translate(x,2.6,tz),LEAF),painted(new THREE.IcosahedronGeometry(.95,1).translate(x+.5*dir,3.7,tz+.3),LEAF_DARK));}
  }
  for(const nz of [-1,1]){const p=ports.find(q=>q.outward_normal[2]===nz);if(!p)continue;const f=gateFrame(p,v),a=f.at(f.run,6),b=f.at(-14,6),wide=(nz<0)===south;
   parts.push(flat(LANE,(a[0]+b[0])/2,a[1]-nz*1.2,Math.abs(a[0]-b[0]),9.4,.012));
   if(wide)parts.push(flat(LINE,(a[0]+b[0])/2,f.at(0,9.6)[1],Math.abs(a[0]-b[0]),.14,.03));
   for(let d=5;d<f.run+4;d+=5){const q=f.at(f.run-d,6.5);arrows.push({x:q[0],z:q[1],yaw:Math.atan2(-f.e[0],-f.e[1]),s:-d,in:inbound(p)});}
   // The free long side gets a planted strip.
   if(wide)for(let x=6;x<W;x+=11){const z=nz<0?-13:D+13;parts.push(rod('#7B6650',[x,0,z],[x,1.3,z],.13),painted(new THREE.IcosahedronGeometry(1.3,1).translate(x,2.5,z),x%2?LEAF:LEAF_DARK),painted(new THREE.IcosahedronGeometry(.8,1).translate(x+1.7,.55,z+.4),LEAF_DARK));}
  }
  const boards:THREE.BufferGeometry[]=[],lights:P[]=[];
  ports.forEach((p,i)=>{const f=gateFrame(p,v),half=p.clear_width_m/2,yaw=Math.atan2(f.n[0],f.n[1]);
   const put=(c:string,al:number,off:number,w:number,d:number,y:number)=>{const q=f.at(al,off);parts.push(flat(c,q[0],q[1],w,d,y,yaw));};
   // Bay: two yellow guides, a stop line, buffers and bollards by the opening.
   put(LANE,0,4.4,4.6,7.6,.018);for(const k of [-1,1]){put(YELLOW,k*1.75,4.6,.16,7.8,.045);const b=f.at(k*(half+.55),.95);parts.push(rod(YELLOW,[b[0],0,b[1]],[b[0],1.05,b[1]],.13,12),rod(INK,[b[0],.55,b[1]],[b[0],.75,b[1]],.137,12));const r=f.at(k*1,.42);parts.push(box(INK,[r[0],.85,r[1]],f.side?[.24,.55,.34]:[.34,.55,.24],.04));}
   for(let k=0;k<5;k++){const al=-1.3+k*.65;put(YELLOW,al,1,.3,.7,.045);}
   const post=f.at(half+1.5,.55);parts.push(rod(INK,[post[0],0,post[1]],[post[0],2.9,post[1]],.06),box(INK,[post[0],3.05,post[1]],[.42,.95,.42],.05));lights.push([post[0]+f.n[0]*.2,post[1]+f.n[1]*.2]);
   // Number on the ground beside the bay, always readable from the south-facing default view.
   const q=f.side?f.at(-e*5.2*e,4.6):f.at(-6.6,3.1),g=new THREE.PlaneGeometry(5.6,2.8).rotateX(-Math.PI/2).translate(q[0],.05,q[1]),uv=g.attributes.uv;for(let k=0;k<uv.count;k++)uv.setY(k,1-(i+1-uv.getY(k))/ports.length);boards.push(g);
  });
  const add=<T extends THREE.Mesh>(m:T)=>{m.layers.set(1);m.frustumCulled=false;group.add(m);return m;};
  const base=add(new THREE.Mesh(own(merge(parts)),paint));base.receiveShadow=true;
  add(new THREE.Mesh(own(merge(boards)),signMat)).renderOrder=2;
  const inst=(g:THREE.BufferGeometry,m:THREE.Material,n:number)=>{const x=add(new THREE.InstancedMesh(g,m,n));owned.push(x);return x;};
  const flow=inst(chevron,glow,arrows.length),lamps=inst(lampGeo,glow,ports.length*2),arms=inst(armGeo,paint,barriers.length);
  arrows.forEach((a,i)=>{temp.position.set(a.x,.06,a.z);temp.rotation.set(0,a.yaw,0);temp.scale.setScalar(1);temp.updateMatrix();flow.setMatrixAt(i,temp.matrix);flow.setColorAt(i,color);});
  lights.forEach((q,i)=>{for(const k of [0,1]){temp.position.set(q[0],3.27-k*.44,q[1]);temp.rotation.set(0,0,0);temp.updateMatrix();lamps.setMatrixAt(i*2+k,temp.matrix);lamps.setColorAt(i*2+k,color);}});
  copies[v]={group,arrows,flow,lights:lamps,arms,barriers};
 }
 // Only a truck in the barrier's own lane opens it.
 const near=(b:{x:number;z:number},trucks:readonly {x:number;z:number;visible:boolean}[])=>{let d=Infinity;for(const t of trucks)if(t.visible)if(Math.abs(t.x-b.x)<5)d=Math.min(d,Math.hypot(t.x-b.x,t.z-b.z));return d;};
 function apply(v:Variant,t:number,trucks:readonly {x:number;z:number;visible:boolean;moving:boolean}[]){
  for(const k of ['A','B'] as Variant[])copies[k].group.visible=k===v;const c=copies[v];
  // A wave of light runs in the travel direction, 9 m/s with 30 m between crests.
  c.arrows.forEach((a,i)=>{const w=((a.in?a.s+t*9:-a.s+t*9)%30+30)%30/30,k=Math.pow(Math.max(0,1-Math.abs(w-.5)*3.2),1.5),key=a.in?'in':'out';c.flow.setColorAt(i,color.copy(lo[key]).lerp(hi[key],k));});c.flow.instanceColor!.needsUpdate=true;
  ports.forEach((_,i)=>{const busy=!!trucks[i]?.visible;c.lights.setColorAt(i*2,color.set(busy?'#F0443A':'#5B2A28'));c.lights.setColorAt(i*2+1,color.set(busy?'#1F4A38':'#35D07F'));});c.lights.instanceColor!.needsUpdate=true;
  c.barriers.forEach((b,i)=>{const open=THREE.MathUtils.smoothstep(13-near(b,trucks),0,6);temp.position.set(b.x,1.02,b.z);temp.rotation.set(0,b.yaw,open*1.35,'YXZ');temp.scale.setScalar(1);temp.updateMatrix();c.arms.setMatrixAt(i,temp.matrix);});c.arms.instanceMatrix.needsUpdate=true;
 }
 return {root,apply,setShadows(on:boolean){for(const c of Object.values(copies))c.group.children[0].castShadow=on;},dispose(){root.removeFromParent();for(const x of owned)x.dispose();}};
}
