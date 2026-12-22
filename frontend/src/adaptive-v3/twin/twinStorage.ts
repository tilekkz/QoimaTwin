import * as THREE from 'three';
import {box,merge,painted,rod} from './twinForklift';
import type {Variant} from './twinScenario';

/** High-bay racking that fills the demo warehouse. Set dressing: its cargo is not inventory, so it is
 * never counted, searched or picked, and it is hidden for computed runs. Rows stand only where no
 * worker, vehicle or robot passes during the whole 30 min shift (B is checked together with C). */
export type StorageClass='pallet'|'long'|'tote';
/** [west end x, row centre z, bays, class, 2 = back to back] */
export type StorageRow=readonly [number,number,number,StorageClass,1|2];
export const BAY_M=2.8,STORAGE_HEIGHT_M=7.1;
export const STORAGE_ROWS:Record<Variant,readonly StorageRow[]>={
 A:[
  [36.4,21.9,11,'long',2],
  [36.4,26.9,11,'pallet',2],
  [36.4,31.9,11,'pallet',2],
  [76.4,21.9,13,'long',2],
  [76.4,26.9,13,'pallet',2],
  [76.4,31.9,13,'pallet',2],
  [9,70.7,20,'pallet',1],
  [79,70.7,22,'tote',1],
  [20.6,24,1,'tote',2],
  [19.35,29,1,'tote',2],
 ],
 B:[
  [36.2,21.9,5,'long',2],
  [53.55,21.9,1,'long',2],
  [62.2,21.9,1,'long',2],
  [36.2,26,5,'pallet',2],
  [53.55,26,1,'pallet',2],
  [62.2,26,1,'pallet',2],
  [36.2,30.1,5,'pallet',2],
  [53.55,30.1,1,'pallet',2],
  [62.2,30.1,1,'pallet',2],
  [81.2,21.5,3,'long',2],
  [92.7,21.5,4,'long',2],
  [81.2,30,3,'pallet',2],
  [92.7,30,4,'pallet',2],
  [39.95,43.6,6,'tote',2],
  [62.1,43.6,2,'tote',2],
  [36.2,48,8,'pallet',2],
  [62.2,48,1,'pallet',2],
  [81.2,44.5,3,'tote',2],
  [92.7,44.5,4,'tote',2],
  [81.2,49,3,'pallet',2],
  [92.7,49,4,'pallet',2],
  [81.7,53.3,2,'pallet',2],
  [92.65,53.3,4,'pallet',2],
  [9.4,70.7,8,'pallet',1],
 ],
};
/** Block-stacked pallets on the floor: [west pallet x, row centre z, pallets]. Same clearance search as the racks. */
export type FloorRow=readonly [number,number,number];
export const FLOOR_PITCH_M=1.4;
export const FLOOR_ROWS:Record<Variant,readonly FloorRow[]>={
 A:[[36.8,42.8,10],[36.8,46.42,10],[55,46.42,8],[41,51.04,13],[50.8,52.16,3],[21.2,16.8,3],[21.2,17.92,3],[12.8,20.52,3],[21.2,20.52,3],[12.8,21.64,3],[21.2,21.64,3],[21.2,26.74,3],[28.2,27.86,3],[28.2,30.46,3],[21.2,31.58,3],[28.2,31.58,3],[36.8,12.8,3],[79.6,46.3,8],[95,46.3,9],[81,51.42,4],[90.8,51.42,8],[90.8,52.54,3],[112.8,17.3,3],[121.2,17.3,3],[112.8,18.42,3],[121.2,18.42,3],[121.2,21.02,3],[128.2,21.02,3],[121.2,22.14,3],[128.2,22.14,3],[112.8,24.74,14],[114.2,25.86,13],[128.2,28.46,3],[112.8,29.58,3],[128.2,29.58,3],[128.2,32.18,3],[114.2,33.3,5],[125.4,33.3,5],[36.8,58.8,10],[94.8,58.8,9],[26.8,60.8,4],[79.6,60.8,7],[26.8,1.8,11],[24,2.92,13],[12.8,7.02,10]],
 B:[[91.6,13.7,3],[121.2,17.3,3],[121.2,18.42,3],[121.2,21.02,3],[126.8,23.14,3],[126.8,24.26,3],[82.4,60.8,5],[24,2.8,3],[24,3.92,3],[34.2,68.9,23],[49.6,70.02,12]],
};
/** Native shelf space the inventory never uses (reserve or blocked): free for dressing. */
export type SpareSlot={usable_bounds_world:{min:readonly number[];max:readonly number[]}};
type ModuleLike={module_id:string;family:string;yaw_rad:number;outer_bounds_world:{min:readonly number[];max:readonly number[]}};
const POST='#1F6F68',BEAM='#E58A1F',DECK='#A9B2B0',INK='#27343B',WOOD='#C08F52';
const D1=1.12,LEVELS=[.12,1.72,3.32,4.92],TOTE_LEVELS=[.14,.72,1.3,1.88,2.46,3.04,3.62,4.2,4.78,5.36,5.94],LONG_LEVELS=[.2,1.55,2.9,4.25,5.6];

function uprights(p:THREE.BufferGeometry[],y0:number,y1:number){
 for(const x of [-BAY_M/2,BAY_M/2]){for(const z of [-D1/2+.05,D1/2-.05])p.push(box(POST,[x,(y0+y1)/2,z],[.09,y1-y0,.09]));
  for(let y=y0+.3,k=0;y+1<y1;y+=1.15,k++)p.push(rod(POST,[x,y,k%2?.5:-.5],[x,y+1.05,k%2?-.5:.5],.022,4));}
}
function palletBay(y0:number,y1:number,levels:readonly number[]){
 const p:THREE.BufferGeometry[]=[];uprights(p,y0,y1);
 for(const y of levels)if(y>.5)for(const z of [-D1/2+.05,D1/2-.05])p.push(box(BEAM,[0,y-.07,z],[BAY_M-.08,.13,.06]));
 return merge(p);
}
function toteBay(){const p:THREE.BufferGeometry[]=[];uprights(p,0,6.7);for(const y of TOTE_LEVELS)p.push(box(DECK,[0,y-.03,0],[BAY_M-.08,.04,D1-.08]));return merge(p);}
/** Two more tiers of bins above the native 1.55 m small-goods shelf, footprint 2.4 x 1.0. */
const MINI_LEVELS=[1.62,2.06,2.5,2.94];
function miniTop(){const p:THREE.BufferGeometry[]=[];for(const x of [-1.16,1.16])for(const z of [-.45,.45])p.push(box(POST,[x,2.45,z],[.07,1.8,.07]));for(const y of MINI_LEVELS)p.push(box(DECK,[0,y-.02,0],[2.36,.035,.94]));for(const z of [-.45,.45])p.push(box(BEAM,[0,3.32,z],[2.4,.07,.05]));return merge(p);}
function longBay(){
 const p:THREE.BufferGeometry[]=[];
 for(const x of [-.9,.9]){p.push(box(POST,[x,3.3,-.45],[.16,6.6,.2]),box(INK,[x,.07,0],[.2,.14,1.1]));for(const y of LONG_LEVELS)p.push(box(BEAM,[x,y-.05,.05],[.1,.1,.95]));}
 return merge(p);
}
/** Pallet, footprint 1.2 x 1.0, top at .14. */
function pallet(){const p:THREE.BufferGeometry[]=[];for(const z of [-.4,0,.4])p.push(box(WOOD,[0,.12,z],[1.2,.035,.2]));for(const x of [-.5,0,.5])p.push(box('#9C713B',[x,.05,0],[.1,.1,1]));return p;}
function cartonTexture(){
 const c=document.createElement('canvas');c.width=c.height=256;const g=c.getContext('2d')!;g.fillStyle='#fff';g.fillRect(0,0,256,256);
 for(let r=0;r<4;r++)for(let k=0;k<3;k++){const x=k*85.3+(r%2?0:0),y=r*64;g.fillStyle=(r+k)%2?'#f1ece4':'#ffffff';g.fillRect(x,y,85.3,64);g.fillStyle='rgba(120,90,50,.28)';g.fillRect(x+36,y,12,64);g.fillStyle='#fbfbf8';g.fillRect(x+9,y+34,20,17);g.fillStyle='#4b4b4b';for(let l=0;l<3;l++)g.fillRect(x+11,y+37+l*4,15-l*3,1.6);g.strokeStyle='rgba(70,45,20,.6)';g.lineWidth=2.4;g.strokeRect(x,y,85.3,64);}
 const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;t.anisotropy=4;return t;
}
/** Same seed, same warehouse. */
const hash=(a:number,b:number,c:number)=>{let h=(Math.imul(a,374761393)+Math.imul(b,668265263)+Math.imul(c,2147483647-61))|0;h=Math.imul(h^(h>>>13),1274126177);return ((h^(h>>>16))>>>0)/4294967296;};
const CARTONS=['#D9A566','#C98F4E','#E3B981','#B98247','#EFE9DD','#D9A566','#9FC3D8'],TOTES=['#2F8A80','#3D6FB6','#E0A12B','#7E8B90','#2F8A80'];

export function createTwinStorage(modules:readonly ModuleLike[],spare:readonly SpareSlot[]){
 const root=new THREE.Group();root.name='twin_storage';const owned:{dispose():void}[]=[],own=<T extends {dispose():void}>(x:T)=>{owned.push(x);return x;};
 const paint=own(new THREE.MeshStandardMaterial({vertexColors:true,roughness:.62,metalness:.05})),carton=own(new THREE.MeshStandardMaterial({map:own(cartonTexture()),roughness:.86})),plain=own(new THREE.MeshStandardMaterial({roughness:.7})),film=own(new THREE.MeshStandardMaterial({color:'#EEF4F5',roughness:.22,transparent:true,opacity:.42,depthWrite:false}));
 const geo={
  pallet:own(palletBay(0,STORAGE_HEIGHT_M,[...LEVELS])),tote:own(toteBay()),long:own(longBay()),
  // Two more tiers on top of the native 3.85 m modules.
  mini:own(miniTop()),
  top:own(palletBay(3.85,7,[3.99,5.5])),
  base:own(merge(pallet())),stack:own(new THREE.BoxGeometry(1.12,1,.94).translate(0,.5,0)),wrap:own(new THREE.BoxGeometry(1.17,1,.99).translate(0,.5,0)),
  drums:own(merge([-.29,.29].flatMap(x=>[-.24,.24].flatMap(z=>[painted(new THREE.CylinderGeometry(.235,.235,.86,12).translate(x,.57,z),'#2F7F88'),painted(new THREE.CylinderGeometry(.243,.243,.04,12).translate(x,.72,z),'#1E5C63'),painted(new THREE.CylinderGeometry(.05,.05,.05,6).translate(x+.1,1.01,z),INK)])))),
  crate:own(merge([box('#D2A266',[0,.62,0],[1.08,.92,.9]),...[-.5,.5].flatMap(x=>[-.42,.42].map(z=>box('#A87840',[x,.62,z],[.1,.96,.1]))),...[.2,1.04].flatMap(y=>[-.46,.46].map(z=>box('#A87840',[0,y,z],[1.1,.1,.04]))),box('#FFFFFF',[0,.62,.465],[.34,.26,.02])])),
  bin:own(new THREE.BoxGeometry(.4,.34,.56)),
  pipes:own(merge([0,1,2,3,4,5,6].map(i=>rod(i%3?'#A8B4B9':'#8D9BA1',[-1.36,.09+(i>3?.15:0),-.28+(i>3?i-3.5:i)*.17],[1.36,.09+(i>3?.15:0),-.28+(i>3?i-3.5:i)*.17],.08,8)))),
  beams:own(merge([0,1,2].flatMap(i=>[box('#C9803B',[0,.1+i*.17,0],[2.7,.13,.62]),box('#A7652A',[0,.18+i*.17,0],[2.6,.03,.5])]))),
 };
 type Key=keyof typeof geo;const material:Partial<Record<Key,THREE.Material>>={stack:carton,wrap:film,bin:plain};
 const tmp=new THREE.Object3D(),color=new THREE.Color();
 function build(rows:readonly StorageRow[],floor:readonly FloorRow[],mods:readonly ModuleLike[],slots:readonly SpareSlot[]){
  const list=Object.fromEntries(Object.keys(geo).map(k=>[k,[] as {m:THREE.Matrix4;c?:string}[]])) as Record<Key,{m:THREE.Matrix4;c?:string}[]>;
  const put=(k:Key,o:THREE.Matrix4,x:number,y:number,z:number,h=1,c?:string)=>{tmp.position.set(x,y,z);tmp.rotation.set(0,0,0);tmp.scale.set(1,h,1);tmp.updateMatrix();list[k].push({m:new THREE.Matrix4().multiplyMatrices(o,tmp.matrix),c});};
  const load=(o:THREE.Matrix4,x:number,y:number,a:number,b:number,c:number,max:number)=>{const r=hash(a,b,c),q=hash(b,c,a+7);if(r<.07)return;put('base',o,x,y,0);
   if(r<.16)put('drums',o,x,y,0);else if(r<.26)put('crate',o,x,y,0);else{const h=Math.min(max,.62+Math.floor(q*4)*.2);put('stack',o,x,y+.14,0,h,CARTONS[Math.floor(hash(c,a,b)*CARTONS.length)]);if(q>.55)put('wrap',o,x,y+.13,0,h+.03);}};
  rows.forEach(([x0,z,n,cls,deep],ri)=>{for(let i=0;i<n;i++)for(let s=0;s<deep;s++){
   const o=new THREE.Matrix4().makeRotationY(s?Math.PI:0).setPosition(x0+(i+.5)*BAY_M,0,deep===2?z+(s?-.6:.6):z),seed=ri*100+i*2+s;
   if(cls==='pallet'){put('pallet',o,0,0,0);LEVELS.forEach((y,l)=>{for(const x of [-.67,.67])load(o,x,y,seed,l,x>0?1:0,1.3);});}
   else if(cls==='tote'){put('tote',o,0,0,0);TOTE_LEVELS.forEach((y,l)=>{for(let k=0;k<6;k++)if(hash(seed,l,k)>.1)put('bin',o,-1.12+k*.448,y+.19,.18,1,TOTES[Math.floor(hash(k,seed,l)*TOTES.length)]);});}
   else{put('long',o,0,0,0);LONG_LEVELS.forEach((y,l)=>{const r=hash(seed,l,3);if(r>.1)put(r>.45?'pipes':'beams',o,0,y,.05);});}
  }});
  // One to three pallets high, lower towards the open end of a row, so it reads as stock in progress.
  floor.forEach(([x0,z,n],ri)=>{for(let i=0;i<n;i++){const o=new THREE.Matrix4().setPosition(x0+i*FLOOR_PITCH_M,0,z),high=1+Math.floor(hash(ri,i,11)*2.99*(i===n-1?.5:1));for(let l=0;l<high;l++){const y=l*1.06,k=hash(ri,i,l+30);put('base',o,0,y,0);if(k<.14&&l===high-1)put('drums',o,0,y,0);else{put('stack',o,0,y+.14,0,.9,CARTONS[Math.floor(hash(ri,3,1)*CARTONS.length)]);if(hash(ri,9,2)>.45)put('wrap',o,0,y+.13,0,.92);}}}});
  mods.forEach((m,mi)=>{if(m.family!=='SMALL')return;const {min,max}=m.outer_bounds_world,o=new THREE.Matrix4().makeRotationY(max[0]-min[0]<max[2]-min[2]?Math.PI/2:0).setPosition((min[0]+max[0])/2,0,(min[2]+max[2])/2);put('mini',o,0,0,0);MINI_LEVELS.forEach((y,l)=>{for(let k=0;k<5;k++)if(hash(mi,l,k+50)>.12)put('bin',o,-.92+k*.46,y+.18,0,1,TOTES[Math.floor(hash(k,mi,l)*TOTES.length)]);});});
  mods.forEach((m,mi)=>{if(m.family!=='STANDARD')return;const {min,max}=m.outer_bounds_world,o=new THREE.Matrix4().makeRotationY(max[0]-min[0]<max[2]-min[2]?Math.PI/2:0).setPosition((min[0]+max[0])/2,0,(min[2]+max[2])/2);put('top',o,0,0,0);for(const [l,y] of [[0,3.99],[1,5.5]])for(const x of [-.67,.67])load(o,x,y,900+mi,l,x>0?1:0,1.2);});
  slots.forEach((s,i)=>{const {min,max}=s.usable_bounds_world,turned=max[0]-min[0]<max[2]-min[2];load(new THREE.Matrix4().makeRotationY(turned?Math.PI/2:0).setPosition((min[0]+max[0])/2,min[1],(min[2]+max[2])/2),0,0,5000+i,1,2,max[1]-min[1]-.2);});
  const group=new THREE.Group();
  for(const k of Object.keys(geo) as Key[]){const a=list[k];if(!a.length)continue;const mesh=own(new THREE.InstancedMesh(geo[k],material[k]??paint,a.length));a.forEach((e,i)=>{mesh.setMatrixAt(i,e.m);if(e.c)mesh.setColorAt(i,color.set(e.c));});mesh.name='storage_'+k;mesh.layers.set(1);mesh.frustumCulled=false;mesh.receiveShadow=true;if(k==='wrap')mesh.renderOrder=3;group.add(mesh);}
  return group;
 }
 const groups={} as Record<Variant,THREE.Group|undefined>;let shown=true,shadows=false;
 const mount=(v:Variant,g:THREE.Group|undefined)=>{const old=groups[v];if(old){old.removeFromParent();for(const m of old.children)(m as THREE.InstancedMesh).dispose();}groups[v]=g;if(g){for(const m of g.children)m.castShadow=shadows&&m.name!=='storage_wrap';root.add(g);}};
 mount('A',build(STORAGE_ROWS.A,FLOOR_ROWS.A,modules,spare));
 return {root,
  /** B stands on its own plan; without one its shift keeps the original aisles, so it stays bare. */
  setPlan(next:readonly ModuleLike[]|null,slots:readonly SpareSlot[]){mount('B',next?build(STORAGE_ROWS.B,FLOOR_ROWS.B,next,slots):undefined);},
  setShown(on:boolean){shown=on;},
  apply(v:Variant,run:boolean){for(const k of ['A','B'] as Variant[]){const g=groups[k];if(g)g.visible=shown&&!run&&k===v;}},
  setShadows(on:boolean){shadows=on;for(const g of Object.values(groups))if(g)for(const m of g.children)m.castShadow=on&&m.name!=='storage_wrap';},
  dispose(){root.removeFromParent();for(const x of owned)x.dispose();}};
}
