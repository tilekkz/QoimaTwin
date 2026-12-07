import * as THREE from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {XYZ} from '../warehouseTypes';
import {ROBOT_ASSUMPTIONS, type RobotKind, type RobotPose} from './twinRobots';

const ink=0x142539, shell=0xe6f0ff, blue=0x3168ff, trim=0x89adff, cargo=0xd5a16e;
const status={working:0x3b8eff,'with-picker':0x3b8eff,yield:0xffba48,charging:0x83f3d1,'to-charge':0x83f3d1,waiting:0x768eab};
const TRACKED_KINDS=['amr','agv','arm','drone'] as const;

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

export function createTwinRobotsScene(scene:THREE.Scene,robots:readonly RobotPose[],dockCount:number) {
  const root=new THREE.Group();root.name='warehouse-C-robots';root.layers.set(1);scene.add(root);
  const body=new THREE.MeshLambertMaterial({vertexColors:true});
  const signal=new THREE.MeshBasicMaterial(), glow=new THREE.MeshBasicMaterial({color:0x274cb6,transparent:true,opacity:.36,depthWrite:false});
  const markerMaterial=new THREE.MeshBasicMaterial({color:0x274cb6});
  const count=(kind:RobotKind)=>robots.filter(r=>r.kind===kind).length;
  const groundCount=count('amr')+count('agv');
  const scanMat=new THREE.MeshBasicMaterial({color:trim,transparent:true,opacity:.27,depthWrite:false,side:THREE.DoubleSide});
  const batches:THREE.InstancedMesh[]=[];
  function batch(geometry:THREE.BufferGeometry,material:THREE.Material,count:number,pick=false) {
    const mesh=new THREE.InstancedMesh(geometry,material,count);
    mesh.count=0;mesh.layers.set(1);mesh.frustumCulled=false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if(pick)Object.assign(mesh.userData,{semanticKind:'robot',semanticIds:[] as string[],demoShift:true});
    batches.push(mesh);root.add(mesh);return mesh;
  }
  const models:Record<RobotKind,THREE.InstancedMesh>={
    amr:batch(painted([
      box(.64,.14,.70,0,.13,0,ink),box(.61,.18,.67,0,.28,0,shell),
      box(.57,.035,.04,0,.27,.34,blue),box(.12,.035,.61,-.24,.39,0,trim),
      box(.12,.035,.61,.24,.39,0,trim),box(.46,.10,.47,0,.405,0,ink),
      box(.11,.13,.21,-.29,.11,-.16,ink),box(.11,.13,.21,.29,.11,-.16,ink),
      box(.11,.13,.21,-.29,.11,.16,ink),box(.11,.13,.21,.29,.11,.16,ink),
    ]),body,count('amr'),true),
    agv:batch(painted([
      box(1.13,.28,1.54,0,.26,-.17,ink),box(1.06,.46,1.45,0,.58,-.18,blue),
      box(.86,.14,.65,0,.87,-.47,shell),cylinder(.16,.12,0,1,-.49,ink),
      box(.09,1.19,.13,-.42,.8,.52,ink),box(.09,1.19,.13,.42,.8,.52,ink),
      box(.91,.08,.14,0,1.36,.52,shell),box(.85,.09,.13,0,.47,.56,shell),
      box(.13,.055,.60,-.29,.235,.87,ink),box(.13,.055,.60,.29,.235,.87,ink),
      ...[-.56,.56].flatMap(x=>[-.64,.41].map(z=>box(.22,.40,.38,x,.21,z,ink))),
    ]),body,count('agv'),true),
    arm:batch(painted([cylinder(.41,.13,0,.065,0,ink),cylinder(.27,.48,0,.35,0,blue),
      cylinder(.22,.13,0,.65,0,shell)]),body,count('arm'),true),
    drone:batch(painted([
      box(.39,.17,.42,0,.15,0,blue),box(.28,.10,.23,0,.26,0,shell),
      box(1.0,.075,.11,0,.16,0,ink),box(.11,.075,.57,-.4,.16,0,ink),box(.11,.075,.57,.4,.16,0,ink),
      ...[-.4,.4].flatMap(x=>[-.31,.31].map(z=>cylinder(.174,.028,x,.24,z,trim))),
      box(.12,.08,.13,0,.065,.12,ink),
    ]),body,count('drone'),true),
  };
  const station=batch(painted([box(1.02,.055,.88,0,.027,0,ink),box(.87,.05,.08,0,.06,.37,blue),
    box(.71,.52,.16,0,.27,-.33,shell),box(.62,.065,.17,0,.52,-.33,blue)]),body,dockCount);
  const beacon=batch(new THREE.BoxGeometry(1,1,1),signal,robots.length);
  const marker=batch(new THREE.CircleGeometry(1,12),markerMaterial,robots.length);
  const markerCore=batch(new THREE.CircleGeometry(1,8),signal,robots.length);
  const parcel=batch(painted([box(1,1,1,0,0,0,cargo),box(.20,.015,1.008,0,.504,0,0xffe1a7)]),body,robots.length);
  const segment=batch(painted([box(.85,1,.85,0,0,0,blue),box(.36,.79,.91,0,0,0,shell)]),body,6);
  const ring=batch(new THREE.RingGeometry(.989,1,40).rotateX(-Math.PI/2),glow,groundCount);
  const route=batch(new THREE.PlaneGeometry(1,1).rotateX(-Math.PI/2),glow,groundCount*24);
  const beam=batch(new THREE.CylinderGeometry(.035,.65,1,9,1,true),scanMat,1);
  const view=new THREE.Matrix4(),clip=new THREE.Vector3(),model=new THREE.Matrix4(),local=new THREE.Matrix4();
  const temp=new THREE.Object3D(), c=new THREE.Color(),up=new THREE.Vector3(0,1,0);
  const a=new THREE.Vector3(),b=new THREE.Vector3(),d=new THREE.Vector3();
  const billboard=new THREE.Matrix4();
  let padX=1,padY=1,badgeRadius=0;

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
  function link(from:THREE.Vector3,to:THREE.Vector3,width:number) {
    d.subVectors(to,from);
    temp.position.copy(from).lerp(to,.5);
    temp.quaternion.setFromUnitVectors(up,d.clone().normalize());
    temp.scale.set(width,d.length(),width);
    temp.updateMatrix();
    local.multiplyMatrices(model,temp.matrix);
    segment.setMatrixAt(segment.count++,local);
  }
  function arm(robot:RobotPose) {
    const p=robot.activity, swing=THREE.MathUtils.smoothstep(p,.21,.72)*(1-THREE.MathUtils.smoothstep(p,.76,1));
    const reach=THREE.MathUtils.smoothstep(p,0,.2)*(1-THREE.MathUtils.smoothstep(p,.78,1));
    const height=1.12+.42*Math.sin(Math.PI*THREE.MathUtils.smoothstep(p,.21,.7));
    a.set(0,.68,0);b.set(-.17,.99,.13+.24*reach);link(a,b,.19);
    a.set(.12+.31*swing,1.46,.28+.14*reach);link(b,a,.17);
    b.set(.15+.58*swing,height,.44+.78*reach);
    const reachScale=Math.min(1,ROBOT_ASSUMPTIONS.arm.reach_m/Math.hypot(b.x,b.z));
    b.x*=reachScale;b.z*=reachScale;
    link(a,b,.13);
    if(robot.loaded)put(parcel,model,b.x,b.y-.14,b.z,.39,.31,.31);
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
    apply(robots:readonly RobotPose[],docks:readonly XYZ[]){
      root.visible=true;
      for(const mesh of batches)mesh.count=0;
      for(const kind of TRACKED_KINDS)models[kind].userData.semanticIds.length=0;
      for(const p of docks)if(visible(p))put(station,frame(p,p[0]>140?-Math.PI/2:0),0,0,0);
      for(const r of robots){
        if(!visible(r.position))continue;
        const mesh=models[r.kind], base=frame(r.position,r.yaw);
        mesh.userData.semanticIds.push(r.id);
        put(mesh,base,0,0,0);
        const y={amr:.42,agv:1.1,arm:.76,drone:.31}[r.kind];
        beacon.setColorAt(beacon.count,c.set(status[r.phase]));
        put(beacon,base,0,y,r.kind==='agv'?-.49:0,.13,.085,.13);
        if(badgeRadius>.25&&(r.phase!=='waiting'||badgeRadius>.46)){
          const height=r.kind==='arm'?1.8:y+.45;
          billboard.setPosition(r.position[0],r.position[1]+height,r.position[2]);
          const radius=badgeRadius*(r.phase==='waiting'?.62:1);
          put(marker,billboard,0,0,0,radius,radius,1);
          markerCore.setColorAt(markerCore.count,c.set(status[r.phase]));
          put(markerCore,billboard,0,0,.02,radius*.46,radius*.46,1);
        }
        if(r.kind==='arm')arm(r);
        if(r.kind==='drone'&&r.activity>0){
          const length=r.position[1]-r.activity;
          put(beam,base,0,-length/2,0,1,length,1);
        }
        if(r.loaded&&r.kind==='amr')put(parcel,base,0,.61,0,.43,.32,.41);
        if(r.loaded&&r.kind==='agv')put(parcel,base,0,.58,.85,.84,.55,.61);
        if((r.kind==='amr'||r.kind==='agv')&&(r.moving||r.phase==='yield')){
          const radius=ROBOT_ASSUMPTIONS[r.kind].slow_radius_m;
          put(ring,base,0,.047,0,radius,1,radius);
        }
        for(let i=1;i<r.reserved.length;i++){
          const p=r.reserved[i-1],q=r.reserved[i],x=q[0]-p[0],z=q[2]-p[2],length=Math.hypot(x,z);
          if(length<.01||route.count>=groundCount*24)continue;
          const matrix=frame([(p[0]+q[0])/2,.052,(p[2]+q[2])/2],Math.atan2(x,z));
          put(route,matrix,0,0,0,.09,1,length);
        }
      }
      if(beacon.instanceColor)beacon.instanceColor.needsUpdate=true;
      if(markerCore.instanceColor)markerCore.instanceColor.needsUpdate=true;
      for(const mesh of batches)if(mesh.count)mesh.instanceMatrix.needsUpdate=true;
    },
    dispose(){
      root.removeFromParent();
      for(const mesh of batches){mesh.geometry.dispose();mesh.dispose();}
      for(const material of [body,signal,glow,scanMat,markerMaterial])material.dispose();
    },
  };
}
