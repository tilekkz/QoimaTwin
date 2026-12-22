import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {XYZ} from '../warehouseTypes';
import {ROBOT_ASSUMPTIONS, type RobotKind, type RobotPose} from './twinRobots';

const ink=0x142539, shell=0xe6f0ff, blue=0x3168ff, trim=0x89adff, cargo=0xd5a16e;
const status={working:0x3b8eff,'with-picker':0x3b8eff,yield:0xffba48,charging:0x83f3d1,'to-charge':0x83f3d1,waiting:0x768eab};
const STOP_RED=0xe5352b;
const TRACKED_KINDS=['amr','agv','arm','drone'] as const;
type Kind=RobotKind|'dock';

// Accepted Blender assets (tools/blender/v3/build_robot_*.py, checked by check_robot_asset.py).
// The hash pins the exact accepted file; offset moves the asset origin onto the runtime pose.
// Anchor numbers below are copied from each asset's stats.json.
export const GLB:Record<Kind,{id:string;sha256:string;offset:XYZ}>={
  amr:{id:'robot-amr',sha256:'7553bf868b365bae7646fdae7947f9c7bbb701e142b9b32c8a3a6391ac9a095d',offset:[0,0,0]},
  agv:{id:'robot-forklift',sha256:'e7d88a7e818560add7149421a024862534c29269ecdbc9713c01e2640a468b42',offset:[0,0,0]},
  // base_mount sits at z=-0.57925 in the asset; the runtime arm pose is its base.
  arm:{id:'robot-arm',sha256:'8f81e936fdf3a61b72e000c485ab7ab959f812e320088be4fc81dd816c1d6d1b',offset:[0,0,.57925]},
  drone:{id:'robot-drone',sha256:'90b37d493e273293f1cf1605a75c803552320001007491cfca744bda29483cf6',offset:[0,0,0]},
  dock:{id:'robot-charger',sha256:'4c43a31bfff53d1331429d8a07b8d846ad731447685be2f896300c7b90c052e7',offset:[0,0,0]},
};
const BEACON:Record<RobotKind,XYZ>={amr:[0,1.412,-.224],agv:[0,2.218,-.074],arm:[0,.63,-.17],drone:[0,.265,-.081]};
const AMR_TOTE_Y=.7435, PALLET_SEAT:XYZ=[0,.112,.707], CARRY_LIFT_M=.12, PROP_RAD_S=40;
const ARM_TOOL_Z=.78975; // tool_tcp anchor z in the arm asset frame
// A docked robot stands on the dock point facing +Z (yaw 0). The charger stands beside it,
// towards the nearer side wall, contact facing the robot: widest docked robot (forklift)
// half width 0.50 + charger half depth 0.31 + 0.04 gap.
const CHARGER_SIDE_M=.85, HALL_MID_X=72;

type Piece={geometry:THREE.BufferGeometry;color:number};
const box=(w:number,h:number,d:number,x:number,y:number,z:number,color:number):Piece=>
  ({geometry:new THREE.BoxGeometry(w,h,d).translate(x,y,z),color});
const cylinder=(r:number,h:number,x:number,y:number,z:number,color:number):Piece=>
  ({geometry:new THREE.CylinderGeometry(r,r,h,8).translate(x,y,z),color});

function painted(pieces:Piece[]) {
  const geometries=pieces.map(({geometry,color})=>{
    const p=new THREE.Color(color), rgb=new Float32Array(geometry.getAttribute('position').count*3);
    for(let i=0;i<rgb.length;i+=3)p.toArray(rgb,i);
    geometry.setAttribute('color',new THREE.BufferAttribute(rgb,3));
    return geometry;
  });
  const model=mergeGeometries(geometries);
  for(const geometry of geometries)geometry.dispose();
  return model;
}

/** A movable node of an asset: rest pose relative to its parent joint, motion axis in its own frame. */
type Joint={name:string;parent:number;rest:THREE.Matrix4;axis:THREE.Vector3;slide:boolean;height:number;position:THREE.Vector3};
type Part={mesh:THREE.InstancedMesh;joint:number};
type Rig={parts:Part[];joints:Joint[];world:THREE.Matrix4[];offset:THREE.Matrix4};
const AXES={X:new THREE.Vector3(1,0,0),Y:new THREE.Vector3(0,1,0),Z:new THREE.Vector3(0,0,1)};

/** Splits an asset into one merged, vertex-coloured geometry per joint (plus the fixed body). */
function articulate(scene:THREE.Object3D) {
  scene.updateMatrixWorld(true);
  const nodes:THREE.Object3D[]=[];
  scene.traverse(n=>{if(n.userData.rotation_axis_runtime||n.userData.translation_axis_runtime)nodes.push(n);});
  const owner=(n:THREE.Object3D|null)=>{for(let p=n;p;p=p.parent){const i=nodes.indexOf(p);if(i>=0)return i;}return -1;};
  const frameOf=(j:number)=>j<0?scene.matrixWorld:nodes[j].matrixWorld;
  const inverse=new THREE.Matrix4(), q=new THREE.Quaternion();
  const joints:Joint[]=nodes.map(n=>{
    const parent=owner(n.parent), slide=Boolean(n.userData.translation_axis_runtime);
    const letter=String(n.userData.translation_axis_runtime??n.userData.rotation_axis_runtime) as keyof typeof AXES;
    const axis=AXES[letter].clone().applyQuaternion(n.getWorldQuaternion(q).invert());
    const position=new THREE.Vector3().setFromMatrixPosition(n.matrixWorld);
    return {name:n.name,parent,slide,axis,position,height:position.y,
      rest:inverse.copy(frameOf(parent)).invert().multiply(n.matrixWorld).clone()};
  });
  const pieces=new Map<number,Piece[]>();
  scene.traverse(n=>{
    if(!(n instanceof THREE.Mesh))return;
    const j=owner(n), source=n.geometry as THREE.BufferGeometry;
    const geometry=source.index?source.toNonIndexed():source.clone();
    for(const name of Object.keys(geometry.attributes))if(name!=='position'&&name!=='normal')geometry.deleteAttribute(name);
    geometry.applyMatrix4(inverse.copy(frameOf(j)).invert().multiply(n.matrixWorld));
    const material=(Array.isArray(n.material)?n.material[0]:n.material) as THREE.MeshStandardMaterial;
    pieces.set(j,[...pieces.get(j)??[],{geometry,color:material.color?.getHex()??0xffffff}]);
  });
  return {joints,pieces:[...pieces].map(([joint,list])=>({joint,geometry:painted(list)}))};
}

/** Loads models/v3/<id>.glb only if its bytes hash to the accepted sha256. */
export async function fetchVerifiedGlb(id:string,sha256:string,loader:GLTFLoader,signal?:AbortSignal) {
  const base=import.meta.env.BASE_URL+'models/v3/';
  const response=await fetch(base+id+'.glb',{signal});
  if(!response.ok)throw Error('model '+id+' unavailable');
  const bytes=await response.arrayBuffer();
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
  if(digest!==sha256)throw Error('model '+id+' differs from the accepted file');
  return (await loader.parseAsync(bytes,base)).scene;
}
const fetchAsset=(kind:Kind,loader:GLTFLoader,signal:AbortSignal)=>fetchVerifiedGlb(GLB[kind].id,GLB[kind].sha256,loader,signal);

function disposeScene(scene:THREE.Object3D) {
  scene.traverse(n=>{if(n instanceof THREE.Mesh){n.geometry.dispose();for(const m of [n.material].flat())m.dispose();}});
}

export function createTwinRobotsScene(scene:THREE.Scene,robots:readonly RobotPose[],dockCount:number) {
  const root=new THREE.Group();root.name='warehouse-C-robots';root.layers.set(1);scene.add(root);
  const body=new THREE.MeshLambertMaterial({vertexColors:true});
  const signal=new THREE.MeshBasicMaterial(), glow=new THREE.MeshBasicMaterial({color:0x274cb6,transparent:true,opacity:.36,depthWrite:false});
  const markerMaterial=new THREE.MeshBasicMaterial({color:0x274cb6}),ringMaterial=new THREE.MeshBasicMaterial({transparent:true,opacity:.5,depthWrite:false});
  const count=(kind:RobotKind)=>robots.filter(r=>r.kind===kind).length;
  const groundCount=count('amr')+count('agv');
  const capacity:Record<Kind,number>={amr:count('amr'),agv:count('agv'),arm:count('arm'),drone:count('drone'),dock:dockCount};
  const scanMat=new THREE.MeshBasicMaterial({color:trim,transparent:true,opacity:.27,depthWrite:false,side:THREE.DoubleSide});
  const batches:THREE.InstancedMesh[]=[];
  function batch(geometry:THREE.BufferGeometry,material:THREE.Material,count:number,pick=false) {
    const mesh=new THREE.InstancedMesh(geometry,material,count);
    mesh.count=0;mesh.layers.set(1);mesh.frustumCulled=false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if(pick)Object.assign(mesh.userData,{semanticKind:'robot',semanticIds:[] as string[],demoShift:true});
    batches.push(mesh);root.add(mesh);return mesh;
  }
  function rig(kind:Kind,parts:{joint:number;geometry:THREE.BufferGeometry}[],joints:Joint[]=[]):Rig {
    return {joints,world:joints.map(()=>new THREE.Matrix4()),offset:new THREE.Matrix4().makeTranslation(...GLB[kind].offset),
      parts:parts.map(p=>({joint:p.joint,mesh:batch(p.geometry,body,capacity[kind],kind!=='dock')}))};
  }
  // Simple placeholder shapes, shown until the accepted GLB assets load (or if loading fails).
  const fixed=(kind:Kind,pieces:Piece[]):Rig=>{
    const r=rig(kind,[{joint:-1,geometry:painted(pieces)}]);r.offset.identity();return r;
  };
  const rigs:Record<Kind,Rig>={
    amr:fixed('amr',[
      box(.64,.14,.70,0,.13,0,ink),box(.61,.18,.67,0,.28,0,shell),
      box(.57,.035,.04,0,.27,.34,blue),box(.12,.035,.61,-.24,.39,0,trim),
      box(.12,.035,.61,.24,.39,0,trim),box(.46,.10,.47,0,.405,0,ink),
      box(.11,.13,.21,-.29,.11,-.16,ink),box(.11,.13,.21,.29,.11,-.16,ink),
      box(.11,.13,.21,-.29,.11,.16,ink),box(.11,.13,.21,.29,.11,.16,ink),
    ]),
    agv:fixed('agv',[
      box(1.13,.28,1.54,0,.26,-.17,ink),box(1.06,.46,1.45,0,.58,-.18,blue),
      box(.86,.14,.65,0,.87,-.47,shell),cylinder(.16,.12,0,1,-.49,ink),
      box(.09,1.19,.13,-.42,.8,.52,ink),box(.09,1.19,.13,.42,.8,.52,ink),
      box(.91,.08,.14,0,1.36,.52,shell),box(.85,.09,.13,0,.47,.56,shell),
      box(.13,.055,.60,-.29,.235,.87,ink),box(.13,.055,.60,.29,.235,.87,ink),
      ...[-.56,.56].flatMap(x=>[-.64,.41].map(z=>box(.22,.40,.38,x,.21,z,ink))),
    ]),
    arm:fixed('arm',[cylinder(.41,.13,0,.065,0,ink),cylinder(.27,.48,0,.35,0,blue),cylinder(.22,.13,0,.65,0,shell)]),
    drone:fixed('drone',[
      box(.39,.17,.42,0,.15,0,blue),box(.28,.10,.23,0,.26,0,shell),
      box(1.0,.075,.11,0,.16,0,ink),box(.11,.075,.57,-.4,.16,0,ink),box(.11,.075,.57,.4,.16,0,ink),
      ...[-.4,.4].flatMap(x=>[-.31,.31].map(z=>cylinder(.174,.028,x,.24,z,trim))),
      box(.12,.08,.13,0,.065,.12,ink),
    ]),
    dock:fixed('dock',[box(1.02,.055,.88,0,.027,0,ink),box(.87,.05,.08,0,.06,.37,blue),
      box(.71,.52,.16,0,.27,-.33,shell),box(.62,.065,.17,0,.52,-.33,blue)]),
  };
  const beacon=batch(new THREE.BoxGeometry(1,1,1),signal,robots.length);
  const marker=batch(new THREE.CircleGeometry(1,12),markerMaterial,robots.length);
  const markerCore=batch(new THREE.CircleGeometry(1,8),signal,robots.length);
  const parcel=batch(painted([box(1,1,1,0,0,0,cargo),box(.20,.015,1.008,0,.504,0,0xffe1a7)]),body,robots.length);
  const segment=batch(painted([box(.85,1,.85,0,0,0,blue),box(.36,.79,.91,0,0,0,shell)]),body,6);
  const ring=batch(new THREE.RingGeometry(.975,1,48).rotateX(-Math.PI/2),ringMaterial,robots.length*4);
  const route=batch(new THREE.PlaneGeometry(1,1).rotateX(-Math.PI/2),glow,groundCount*24);
  const beam=batch(new THREE.CylinderGeometry(.035,.65,1,9,1,true),scanMat,1);
  const view=new THREE.Matrix4(),clip=new THREE.Vector3(),model=new THREE.Matrix4(),local=new THREE.Matrix4(),motion=new THREE.Matrix4();
  const robotBase=new THREE.Matrix4(),assetBase=new THREE.Matrix4();
  const temp=new THREE.Object3D(), c=new THREE.Color(),up=new THREE.Vector3(0,1,0);
  const a=new THREE.Vector3(),b=new THREE.Vector3(),d=new THREE.Vector3();
  const billboard=new THREE.Matrix4();
  const odometer=new Map<string,{x:number;z:number;distance:number}>();
  const ready=new Set<Kind>();
  let padX=1,padY=1,badgeRadius=0,disposed=false;

  function put(mesh:THREE.InstancedMesh,base:THREE.Matrix4,x:number,y:number,z:number,w=1,h=1,depth=1) {
    local.makeScale(w,h,depth).setPosition(x,y,z).premultiply(base);
    mesh.setMatrixAt(mesh.count++,local);
  }
  function frame(position:XYZ,yaw:number) {
    return model.makeRotationY(yaw).setPosition(...position);
  }
  function visible(position:XYZ) {
    clip.fromArray(position).applyMatrix4(view);
    return Math.abs(clip.x)<=padX&&Math.abs(clip.y)<=padY&&Math.abs(clip.z)<=1.04;
  }
  /** Draws one instance of a rig; `value(joint)` gives the joint angle (rad) or slide (m). */
  function draw(kind:Kind,base:THREE.Matrix4,id:string|null,value:(joint:Joint)=>number) {
    const r=rigs[kind];
    assetBase.multiplyMatrices(base,r.offset);
    r.joints.forEach((joint,i)=>{
      const v=value(joint);
      if(joint.slide)motion.makeTranslation(joint.axis.x*v,joint.axis.y*v,joint.axis.z*v);
      else motion.makeRotationAxis(joint.axis,v);
      r.world[i].multiplyMatrices(joint.parent<0?assetBase:r.world[joint.parent],joint.rest).multiply(motion);
    });
    for(const part of r.parts){
      part.mesh.setMatrixAt(part.mesh.count++,part.joint<0?assetBase:r.world[part.joint]);
      if(id)part.mesh.userData.semanticIds.push(id);
    }
  }
  /** Distance driven, summed from successive poses; wheels roll by distance / wheel radius. */
  function travelled(r:RobotPose) {
    const last=odometer.get(r.id), [x,,z]=r.position;
    const step=last?Math.hypot(x-last.x,z-last.z):0;
    // A jump larger than a frame's travel is a timeline scrub, not driving.
    const distance=(last?.distance??0)+(step<2?step:0);
    odometer.set(r.id,{x,z,distance});
    return distance;
  }
  function link(from:THREE.Vector3,to:THREE.Vector3,width:number) {
    d.subVectors(to,from);
    temp.position.copy(from).lerp(to,.5);
    temp.quaternion.setFromUnitVectors(up,d.clone().normalize());
    temp.scale.set(width,d.length(),width);
    temp.updateMatrix();
    local.multiplyMatrices(model,temp.matrix);
    segment.setMatrixAt(segment.count++,local);
  }
  /** Gripper target in the arm frame (base at origin) into `b`, clamped to the rated reach. */
  function armTarget(robot:RobotPose) {
    const p=robot.activity, swing=THREE.MathUtils.smoothstep(p,.21,.72)*(1-THREE.MathUtils.smoothstep(p,.76,1));
    const reach=THREE.MathUtils.smoothstep(p,0,.2)*(1-THREE.MathUtils.smoothstep(p,.78,1));
    const height=1.12+.42*Math.sin(Math.PI*THREE.MathUtils.smoothstep(p,.21,.7));
    b.set(.15+.58*swing,height,.44+.78*reach);
    const reachScale=Math.min(1,ROBOT_ASSUMPTIONS.arm.reach_m/Math.hypot(b.x,b.z));
    b.x*=reachScale;b.z*=reachScale;
    return {swing,reach};
  }
  function placeholderArm(robot:RobotPose) {
    const {reach,swing}=armTarget(robot), tip=b.clone();
    a.set(0,.68,0);b.set(-.17,.99,.13+.24*reach);link(a,b,.19);
    a.set(.12+.31*swing,1.46,.28+.14*reach);link(b,a,.17);
    link(a,tip,.13);
    if(robot.loaded)put(parcel,model,tip.x,tip.y-.14,tip.z,.39,.31,.31);
  }
  /**
   * Six-joint arm: base yaw, then planar two-link IK (shoulder, elbow) for the wrist point
   * above the target, with the wrist pitched so the tool points straight down.
   * Link lengths come from the accepted asset; an unreachable target is pulled in along
   * the same direction, and the returned tip is where the tool actually is.
   */
  function armJoints(robot:RobotPose,joints:Joint[]) {
    const at=(name:string)=>joints.find(j=>j.name===name)!.position;
    const s=at('j2_shoulder'), l1=s.distanceTo(at('j3_elbow')), l2=at('j3_elbow').distanceTo(at('j4_wrist_1'));
    const wrist=ARM_TOOL_Z-at('j4_wrist_1').z;
    armTarget(robot);
    const yaw=Math.atan2(b.x,b.z);
    let rho=Math.hypot(b.x,b.z), h=b.y+wrist-s.y;
    const span=Math.hypot(rho,h), max=(l1+l2)*.999;
    if(span>max){rho*=max/span;h*=max/span;}
    const dist=Math.max(Math.hypot(rho,h),Math.abs(l1-l2)+1e-3);
    const bend=Math.acos(THREE.MathUtils.clamp((dist*dist-l1*l1-l2*l2)/(2*l1*l2),-1,1));
    const lift=Math.atan2(h,rho)+Math.atan2(l2*Math.sin(bend),l1+l2*Math.cos(bend));
    // Positive rotation about X pitches +Z downwards, so elevations enter with a minus sign.
    const angles:Record<string,number>={j1_base:yaw,j2_shoulder:-lift,j3_elbow:bend,j4_wrist_1:Math.PI/2+lift-bend};
    const tip:XYZ=[Math.sin(yaw)*rho,s.y+h-wrist,Math.cos(yaw)*rho];
    return {angles,tip};
  }
  function robotValue(r:RobotPose,distance:number,arm:Record<string,number>|null) {
    const spin=r.phase==='charging'?0:performance.now()/1000*PROP_RAD_S;
    return (joint:Joint)=>{
      if(arm)return arm[joint.name]??0;
      if(joint.name==='fork_carriage')return r.loaded?CARRY_LIFT_M:0;
      if(joint.name.startsWith('prop_'))return joint.name.endsWith('1')||joint.name.endsWith('3')?spin:-spin;
      if(joint.name.startsWith('wheel_')||joint.name.startsWith('caster_roll'))return distance/Math.max(joint.height,.02);
      return 0;
    };
  }

  const abort=new AbortController(), loader=new GLTFLoader();
  for(const kind of Object.keys(GLB) as Kind[]){
    void fetchAsset(kind,loader,abort.signal).then(asset=>{
      if(disposed){disposeScene(asset);return;}
      const {joints,pieces}=articulate(asset);
      disposeScene(asset);
      for(const part of rigs[kind].parts){
        batches.splice(batches.indexOf(part.mesh),1);part.mesh.removeFromParent();
        part.mesh.geometry.dispose();part.mesh.dispose();
      }
      rigs[kind]=rig(kind,pieces,joints);ready.add(kind);
    }).catch(error=>{if(!abort.signal.aborted)console.warn('Robot model kept as placeholder:',error);});
  }

  return {
    setView(camera:THREE.OrthographicCamera){
      view.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
      padX=1+5*camera.zoom/(camera.right-camera.left);
      padY=1+5*camera.zoom/(camera.top-camera.bottom);
      badgeRadius=(camera.right-camera.left)/camera.zoom*.0036;
      billboard.makeRotationFromQuaternion(camera.quaternion);
    },
    hide(){root.visible=false;},
    /** `stop` 0..1: how far the emergency stop has taken hold; machines turn red as it spreads. */
    apply(robots:readonly RobotPose[],docks:readonly XYZ[],stop=0){
      root.visible=true;
      for(const mesh of batches)mesh.count=0;
      for(const kind of TRACKED_KINDS)for(const part of rigs[kind].parts)part.mesh.userData.semanticIds.length=0;
      for(const p of docks){
        if(!visible(p))continue;
        const side=p[0]>HALL_MID_X?1:-1;
        draw('dock',ready.has('dock')?frame([p[0]+side*CHARGER_SIDE_M,p[1],p[2]],-side*Math.PI/2):frame(p,p[0]>140?-Math.PI/2:0),null,()=>0);
      }
      for(const r of robots){
        const distance=r.kind==='amr'||r.kind==='agv'?travelled(r):0;
        if(!visible(r.position))continue;
        const base=robotBase.copy(frame(r.position,r.yaw)), loaded=ready.has(r.kind);
        const arm=r.kind==='arm'&&loaded?armJoints(r,rigs.arm.joints):null;
        draw(r.kind,base,r.id,robotValue(r,distance,arm?.angles??null));
        const [bx,by,bz]=loaded?BEACON[r.kind]:[0,{amr:.42,agv:1.1,arm:.76,drone:.31}[r.kind],r.kind==='agv'?-.49:0];
        const tone=stop>0?STOP_RED:status[r.phase];beacon.setColorAt(beacon.count,c.set(tone));
        put(beacon,base,bx,by,bz,.13,.085,.13);
        if(badgeRadius>.25&&(r.phase!=='waiting'||badgeRadius>.46)){
          const height=r.kind==='arm'?1.8:by+.45;
          billboard.setPosition(r.position[0],r.position[1]+height,r.position[2]);
          const radius=badgeRadius*(r.phase==='waiting'?.62:1);
          put(marker,billboard,0,0,0,radius,radius,1);
          markerCore.setColorAt(markerCore.count,c.set(tone));
          put(markerCore,billboard,0,0,.02,radius*.46,radius*.46,1);
        }
        if(r.kind==='arm'&&!arm)placeholderArm(r);
        if(arm&&r.loaded)put(parcel,base,arm.tip[0],arm.tip[1]-.16,arm.tip[2],.31,.28,.31);
        if(r.kind==='drone'&&r.activity>0){
          const length=r.position[1]-r.activity;
          put(beam,base,0,-length/2,0,1,length,1);
        }
        if(r.loaded&&r.kind==='amr'){
          if(loaded)put(parcel,base,0,AMR_TOTE_Y+.12,0,.40,.24,.40);
          else put(parcel,base,0,.61,0,.43,.32,.41);
        }
        if(r.loaded&&r.kind==='agv'){
          if(loaded)put(parcel,base,PALLET_SEAT[0],PALLET_SEAT[1]+CARRY_LIFT_M+.275,PALLET_SEAT[2],.84,.55,.61);
          else put(parcel,base,0,.58,.85,.84,.55,.61);
        }
        if(stop>0){
          if(r.kind==='drone')continue;
          const radius=(r.kind==='agv'?1.9:1.25)*(.4+.6*stop);
          for(const k of [1,.978,.956,.934]){ring.setColorAt(ring.count,c.set(STOP_RED));put(ring,base,0,.047,0,radius*k,1,radius*k);}
          continue;
        }
        if((r.kind==='amr'||r.kind==='agv')&&(r.moving||r.phase==='yield')){
          const radius=ROBOT_ASSUMPTIONS[r.kind].slow_radius_m;
          if(r.phase==='yield'){ring.setColorAt(ring.count,c.set(status.yield));put(ring,base,0,.047,0,radius*.96,1,radius*.96);}
          ring.setColorAt(ring.count,c.set(r.phase==='yield'?status.yield:0x274cb6));
          put(ring,base,0,.047,0,radius,1,radius);
        }
        for(let i=1;i<r.reserved.length;i++){
          const p=r.reserved[i-1],q=r.reserved[i],x=q[0]-p[0],z=q[2]-p[2],length=Math.hypot(x,z);
          if(length<.01||route.count>=groundCount*24)continue;
          const matrix=frame([(p[0]+q[0])/2,.052,(p[2]+q[2])/2],Math.atan2(x,z));
          put(route,matrix,0,0,0,.09,1,length);
        }
      }
      if(ring.instanceColor)ring.instanceColor.needsUpdate=true;
      if(beacon.instanceColor)beacon.instanceColor.needsUpdate=true;
      if(markerCore.instanceColor)markerCore.instanceColor.needsUpdate=true;
      for(const mesh of batches)if(mesh.count)mesh.instanceMatrix.needsUpdate=true;
    },
    dispose(){
      disposed=true;abort.abort();
      root.removeFromParent();
      for(const mesh of batches){mesh.geometry.dispose();mesh.dispose();}
      for(const material of [body,signal,glow,scanMat,markerMaterial,ringMaterial])material.dispose();
    },
  };
}
