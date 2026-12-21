import * as THREE from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {RoundedBoxGeometry} from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

/** Counterbalance forklift, forward = +Z, ground = 0, metres. One merged geometry per
 * moving part (body, carriage, wheels) with vertex colours, so a fleet stays a few draw calls. */
export const FORKLIFT={
 front:{x:.47,z:.5,r:.3},rear:{x:.45,z:-.74,r:.235},
 /** Fork height above ground while driving, and where a carried pallet sits. */
 travelLift:.1,cargoZ:1.47,bladeTop:.045,
} as const;

const PAINT='#F2A21B',PAINT_DARK='#D98A0C',FRAME='#27343B',TYRE='#1D2326',STEEL='#8E9AA0',HUB='#E9EDEE',SEAT='#30383D',LIGHT='#FFF6DC',RED='#D8412F';
type V3=[number,number,number];

export function painted(g:THREE.BufferGeometry,c:string){
 const out=g.index?g.toNonIndexed():g;if(out!==g)g.dispose();
 out.deleteAttribute('uv');const n=out.attributes.position.count,col=new THREE.Color(c),a=new Float32Array(n*3);
 for(let i=0;i<n;i++)col.toArray(a,i*3);out.setAttribute('color',new THREE.BufferAttribute(a,3));return out;
}
export function box(c:string,[x,y,z]:V3,[w,h,d]:V3,round=0,rx=0){
 const g=round?new RoundedBoxGeometry(w,h,d,2,round):new THREE.BoxGeometry(w,h,d);
 return painted(g.rotateX(rx).translate(x,y,z),c);
}
export function rod(c:string,a:V3,b:V3,r:number,sides=8){
 const from=new THREE.Vector3(...a),to=new THREE.Vector3(...b),dir=to.clone().sub(from),g=new THREE.CylinderGeometry(r,r,dir.length(),sides);
 g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0,1,0),dir.normalize()));
 return painted(g.translate((a[0]+b[0])/2,(a[1]+b[1])/2,(a[2]+b[2])/2),c);
}
/** Mudguard: a half ring over the wheel, extruded across the tyre width. */
function arch(c:string,x:number,y:number,z:number,r:number,width:number){
 const s=new THREE.Shape();s.absarc(0,0,r+.045,0,Math.PI,false);s.absarc(0,0,r,Math.PI,0,true);
 const g=new THREE.ExtrudeGeometry(s,{depth:width,bevelEnabled:false,curveSegments:12});
 return painted(g.rotateY(Math.PI/2).translate(x-width/2,y,z),c);
}
export function merge(parts:THREE.BufferGeometry[]){const g=mergeGeometries(parts);for(const p of parts)p.dispose();if(!g)throw Error('FORKLIFT_GEOMETRY_MERGE');return g;}

function body(){
 const p:THREE.BufferGeometry[]=[],F=FORKLIFT.front,R=FORKLIFT.rear;
 // Frame between the wheels, axles into the hubs: this is what holds the wheels.
 p.push(box(FRAME,[0,.33,-.1],[.68,.3,1.72],.03),rod(STEEL,[-F.x,F.r,F.z],[F.x,F.r,F.z],.07,10),rod(STEEL,[-R.x,R.r,R.z],[R.x,R.r,R.z],.055,10));
 p.push(box(FRAME,[0,F.r,F.z],[.62,.24,.26],.03),box(FRAME,[0,R.r+.02,R.z],[.56,.16,.2],.03));
 // Battery hull, sills and counterweight.
 p.push(box(PAINT,[0,.68,-.22],[1.1,.5,.78],.06),box(FRAME,[0,.93,-.2],[.98,.04,.7],.02));
 for(const x of [-.5,.5])p.push(box(FRAME,[x,.4,-.1],[.12,.12,.62],.03));
 p.push(box(PAINT,[0,.84,-.86],[1.12,.6,.56],.12),box(PAINT_DARK,[0,.41,-1.08],[1.04,.36,.16],.06),box(FRAME,[0,.86,-1.145],[.62,.26,.02]));
 for(let i=0;i<4;i++)p.push(box(PAINT_DARK,[0,.77+i*.06,-1.158],[.56,.018,.02]));
 for(const s of [-1,1]){
  p.push(arch(PAINT,s*F.x,F.r,F.z,F.r+.035,.27),arch(PAINT,s*R.x,R.r,R.z,R.r+.03,.24));
  p.push(box(RED,[s*.44,.98,-1.135],[.12,.06,.03]));
 }
 // Driver's deck, front cowl, dash.
 p.push(box(FRAME,[0,.64,.42],[.98,.05,.5],.015),box(PAINT,[0,.84,.7],[.84,.56,.1],.04),box(FRAME,[0,1.14,.66],[.78,.08,.16],.03));
 // Seat with back.
 p.push(box(SEAT,[0,.945,-.03],[.5,.09,.46],.04),box(SEAT,[0,1.24,-.24],[.48,.56,.1],.045,-.12));
 // Steering column and wheel, tilted towards the driver.
 p.push(rod(FRAME,[0,1.12,.62],[0,1.34,.38],.028));
 p.push(painted(new THREE.TorusGeometry(.155,.018,6,20).rotateX(Math.PI/2-.65).translate(0,1.36,.36),SEAT),rod(SEAT,[-.15,1.36,.36],[.15,1.36,.36],.012,6));
 // Overhead guard with headlights.
 for(const s of [-1,1]){
  p.push(rod(FRAME,[s*.45,1.08,.68],[s*.43,2.31,.42],.03),rod(FRAME,[s*.47,1.08,-.72],[s*.43,2.31,-.55],.03),rod(FRAME,[s*.43,2.31,-.58],[s*.43,2.31,.45],.032));
  p.push(box(FRAME,[s*.5,2.1,.5],[.13,.13,.08],.02),box(LIGHT,[s*.5,2.1,.545],[.1,.1,.012]));
 }
 p.push(rod(FRAME,[-.43,2.31,.44],[.43,2.31,.44],.03),rod(FRAME,[-.43,2.31,-.56],[.43,2.31,-.56],.03));
 for(let i=0;i<6;i++)p.push(box(FRAME,[0,2.325,-.42+i*.145],[.86,.03,.05]));
 p.push(painted(new THREE.CylinderGeometry(.05,.055,.1,12).translate(-.33,2.39,-.5),PAINT));
 // Mast: outer channels, ties, lift cylinders and tilt rams back to the frame.
 for(const s of [-1,1])p.push(box(FRAME,[s*.33,1.1,.92],[.07,2,.13],.01),rod(STEEL,[s*.3,.62,.6],[s*.33,.82,.88],.022),rod(STEEL,[s*.12,.2,.93],[s*.12,1.95,.93],.022));
 p.push(box(FRAME,[0,.2,.9],[.66,.12,.09]),box(FRAME,[0,1.12,.89],[.62,.07,.05]),box(FRAME,[0,2.06,.92],[.73,.08,.13],.015));
 return merge(p);
}
/** Carriage, backrest and forks. Origin = blade underside, so lift is a plain Y offset. */
function carriage(){
 const p:THREE.BufferGeometry[]=[box(FRAME,[0,.16,1],[.86,.09,.05]),box(FRAME,[0,.44,1],[.86,.09,.05])];
 for(const s of [-1,1])p.push(box(FRAME,[s*.24,.3,.955],[.05,.4,.09]),box(FRAME,[s*.42,.78,1],[.04,.66,.035]));
 p.push(box(FRAME,[0,1.1,1],[.88,.04,.035]));for(let i=-2;i<=2;i++)p.push(box(FRAME,[i*.14,.78,1],[.022,.64,.025]));
 for(const s of [-1,1])p.push(box(STEEL,[s*.27,.26,1.045],[.12,.52,.045],.008),box(STEEL,[s*.27,.0225,1.5],[.12,.045,.92],.008),box(STEEL,[s*.27,.018,1.985],[.09,.028,.09],.008));
 return merge(p);
}
/** Wheel around its own axle (X); hub bolts make the rolling readable on camera. */
function wheel(r:number,w:number){
 const half=w/2,b=Math.min(.035,r*.13),profile=[[r*.58,-half],[r-b,-half],[r,-half+b],[r,half-b],[r-b,half],[r*.58,half]].map(([x,y])=>new THREE.Vector2(x,y));
 const p=[painted(new THREE.LatheGeometry(profile,28).rotateZ(Math.PI/2),TYRE),painted(new THREE.CylinderGeometry(r*.6,r*.6,w*.8,24).rotateZ(Math.PI/2),HUB)];
 for(const s of [-1,1]){
  p.push(painted(new THREE.CylinderGeometry(r*.2,r*.24,.03,12).rotateZ(Math.PI/2).translate(s*w*.42,0,0),FRAME));
  for(let i=0;i<5;i++){const a=i*Math.PI*2/5;p.push(box(FRAME,[s*w*.4,Math.cos(a)*r*.41,Math.sin(a)*r*.41],[.02,r*.13,r*.13]));}
 }
 return merge(p);
}

export function createForkliftGeometry(){return {body:body(),carriage:carriage(),front:wheel(FORKLIFT.front.r,.21),rear:wheel(FORKLIFT.rear.r,.18)};}
