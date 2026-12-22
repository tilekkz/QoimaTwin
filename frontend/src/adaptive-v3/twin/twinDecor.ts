import * as THREE from 'three';
import {box,merge,painted,rod} from './twinForklift';
import type {YardPort} from './twinYard';

/** Interior set dressing: floor signs, slab joints, tyre marks, gate shutters, wall equipment.
 * Shared by every copy, outside the routes, and never counted, picked or searched. */
type Zone={zone_id:string;kind:string;floor_bounds_xz_m:{min:[number,number];max:[number,number]}};
const W=144,D=72,INK='#2C3B42',STEEL='#8E9AA0',TEAL='#12897D',YELLOW='#F2B72E',WHITE='#EEF3F1',RED='#D8412F',GREEN='#1FA667',WOOD='#C99A5B';
const SIGN:Record<string,string>={SMALL:'Мелкий товар',STANDARD:'Стандарт',HEAVY:'Тяжёлый груз',LONG:'Длинномер',FLEX:'Гибкая зона',RESERVE:'Резерв',STAGE_IN_W_BULK:'Приёмка',STAGE_IN_E_PARCEL:'Приёмка посылок',STAGE_IN_N_W:'Приёмка',STAGE_IN_N_E:'Приёмка',STAGE_OUT_E_B2B:'Отгрузка B2B',STAGE_OUT_W_RETAIL:'Отгрузка в розницу',STAGE_OUT_S_EXPRESS:'Экспресс-отгрузка',PACKING_LIGHT_LINE:'Упаковка'};
export const signFor=(id:string):string|undefined=>/SERVICE/.test(id)?undefined:SIGN[id]??SIGN[id.split('_')[0]];
const flat=(c:string,x:number,z:number,w:number,d:number,y:number)=>painted(new THREE.PlaneGeometry(w,d).rotateX(-Math.PI/2).translate(x,y,z),c);

function signAtlas(texts:string[]){
 const c=document.createElement('canvas');c.width=1024;c.height=96*texts.length;const g=c.getContext('2d')!;g.textBaseline='middle';g.textAlign='center';g.fillStyle='#4A5B60';g.font='650 66px "Segoe UI",Arial,sans-serif';
 texts.forEach((t,i)=>g.fillText(t,512,i*96+50,1000));
 const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;t.anisotropy=8;return t;
}
export function createTwinDecor(zones:readonly Zone[],ports:readonly YardPort[]){
 const root=new THREE.Group();root.name='twin_decor';const owned:{dispose():void}[]=[],own=<T extends {dispose():void}>(x:T)=>{owned.push(x);return x;};
 const p:THREE.BufferGeometry[]=[],floor:THREE.BufferGeometry[]=[];
 // Slab joints on a 12 m grid; tyre marks where forklifts really run: the spine and the cross aisles.
 for(let x=12;x<W;x+=12)floor.push(flat('#C3C6BD',x,D/2,.05,D-.8,.006));
 for(let z=12;z<D;z+=12)floor.push(flat('#C3C6BD',W/2,z,W-.8,.05,.006));
 for(const o of [-1.75,-1.05,1.05,1.75]){floor.push(flat('#C9CBC3',72+o,37,.2,50,.007),flat('#C9CBC3',40,38+o,54,.2,.007),flat('#C9CBC3',104,38+o,54,.2,.007),flat('#C9CBC3',6+o,37,.2,62,.007),flat('#C9CBC3',138+o,37,.2,62,.007));}
 // Pedestrian crossings at the mouths of the spine.
 for(const z of [13.4,60.4])for(let k=0;k<7;k++)floor.push(flat('#F1F4F0',68.9+k*1.03,z,.55,2.2,.012));
 for(const x of [66.4,77.6])for(let k=0;k<7;k++)floor.push(flat('#F1F4F0',x,34.9+k*1.03,2.2,.55,.012));
 // Zone signs along the south edge of each zone, readable from the default camera.
 const signed=zones.filter(z=>z.kind!=='circulation'&&signFor(z.zone_id)),texts=[...new Set(signed.map(z=>signFor(z.zone_id)!))],perZone:{id:string;sign:THREE.BufferGeometry;posts:THREE.BufferGeometry|null}[]=[];
 for(const z of signed){const {min,max}=z.floor_bounds_xz_m,w=Math.min(12.8,(max[0]-min[0])*.8),h=w*96/1024,i=texts.indexOf(signFor(z.zone_id)!),posts:THREE.BufferGeometry[]=[],g=new THREE.PlaneGeometry(w,h).rotateX(-Math.PI/2).translate((min[0]+max[0])/2,.02,min[1]+.95),uv=g.attributes.uv;
  // The default camera looks from +Z, so the top of a letter points to -Z.
  for(let k=0;k<uv.count;k++)uv.setY(k,1-(i+1-uv.getY(k))/texts.length);
  if(z.kind==='storage')for(const x of [min[0]+.12,max[0]-.12])for(const y of [min[1]+.12,max[1]-.12])posts.push(rod(YELLOW,[x,0,y],[x,.95,y],.09,10),rod(INK,[x,.4,y],[x,.58,y],.095,10));
  perZone.push({id:z.zone_id,sign:g,posts:posts.length?merge(posts):null});
 }
 // Empty pallets and bins stand in the corners, clear of racks and aisles.
 for(const [x,zc] of [[1.6,D-1.5],[W-8.8,1.5]]){for(let s=0;s<3;s++)for(let k=0;k<5+s*2;k++){for(const o of [-.42,0,.42])p.push(box(WOOD,[x+s*1.5,.16*k+.13,zc+o],[1.18,.03,.2]));for(const o of [-.5,0,.5])p.push(box('#A87C43',[x+s*1.5+o,.16*k+.06,zc],[.1,.09,1]));}
   for(const [k,c] of [[0,TEAL],[1,YELLOW]] as const)p.push(box(c,[x+5+k*1.1,.52,zc],[.8,.95,.7],.05),box(INK,[x+5+k*1.1,1.03,zc],[.86,.08,.76],.03));}
 // Gates: rolled shutter with its housing, side rails and a rubber dock seal outside.
 ports.forEach((q,i)=>{const [nx,,nz]=q.outward_normal,side=Math.abs(nx)>0,half=q.clear_width_m/2,h=/OUT_W|OUT_E|BULK|STANDARD/.test(q.port_id)?4.5:3.5;
  const at=(al:number,y:number,off:number):[number,number,number]=>side?[q.world_pos[0]+nx*off,y,q.world_pos[2]+al]:[q.world_pos[0]+al,y,q.world_pos[2]+nz*off],size=(al:number,y:number,off:number):[number,number,number]=>side?[off,y,al]:[al,y,off];
  p.push(box(STEEL,at(0,h+.62,-.42),size(half*2+.7,.62,.6),.08));for(let k=0;k<3;k++)p.push(box(k%2?'#C9D4D1':'#DCE5E2',at(0,h+.18-k*.24,-.2),size(half*2+.1,.22,.06)));
  p.push(box(YELLOW,at(0,h-.44,-.2),size(half*2+.1,.08,.08)));
  for(const s of [-1,1])p.push(box(INK,at(s*(half+.42),h/2,.42),size(.5,h,.5),.08),box(STEEL,at(s*(half+.12),h/2,-.2),size(.1,h,.14)));
  p.push(box(INK,at(0,h+.3,.42),size(half*2+1.35,.55,.5),.08));
  // Control box beside the opening and a lamp above it.
  p.push(box(WHITE,at(half+.75,1.4,-.2),size(.34,.5,.14),.02),box(i%2?RED:GREEN,at(half+.75,1.5,-.29),size(.12,.12,.05)),box('#FFF6DC',at(0,h+1.12,-.3),size(1.4,.14,.24),.03));
 });
 // Wall equipment every 16 m, skipping the gates: extinguisher, exit sign, first aid, board, clock.
 const free=(x:number,z:number)=>ports.every(q=>Math.hypot(q.world_pos[0]-x,q.world_pos[2]-z)>q.clear_width_m/2+2.4);
 const wall=(x:number,z:number,nx:number,nz:number,k:number)=>{if(!free(x,z))return;const side=nx!==0,at=(al:number,y:number,off:number):[number,number,number]=>side?[x+nx*off,y,z+al]:[x+al,y,z+nz*off],size=(al:number,y:number,off:number):[number,number,number]=>side?[off,y,al]:[al,y,off];
  if(k%3===0){const b=at(0,.75,.45);p.push(rod(RED,b,[b[0],1.35,b[2]],.13,12),rod(INK,[b[0],1.35,b[2]],[b[0],1.5,b[2]],.05,8),box(RED,at(0,2.2,.34),size(.5,.5,.05),.02),box(WHITE,at(0,2.2,.37),size(.12,.3,.04)));}
  else if(k%3===1){p.push(box(GREEN,at(0,3,.36),size(1.5,.5,.12),.03),box(WHITE,at(-.35,3,.43),size(.22,.3,.03)),box(WHITE,at(.25,3,.43),size(.5,.1,.03)),box(WHITE,at(1.6,1.6,.36),size(.5,.5,.18),.04),box(GREEN,at(1.6,1.6,.46),size(.3,.1,.03)),box(GREEN,at(1.6,1.6,.46),size(.1,.3,.03)));}
  else{p.push(box(INK,at(0,1.9,.34),size(2.5,1.4,.07),.03),box(WHITE,at(0,1.9,.38),size(2.36,1.26,.03)));for(let r=0;r<3;r++)for(let c=0;c<4;c++)p.push(box([TEAL,YELLOW,'#A9C8F0',WHITE][(r*3+c*2)%4],at(-.84+c*.56,2.28-r*.38,.4),size(.44,.27,.02)));
   const o=at(2.1,3,.36),e=at(2.1,3,.46);p.push(rod(INK,o,e,.42,24),rod(WHITE,at(2.1,3,.45),at(2.1,3,.48),.36,24),box(INK,at(2.1,3.12,.49),size(.04,.24,.02)),box(INK,at(2.2,3,.49),size(.2,.04,.02)));}
 };
 let k=0;for(let x=8;x<W-4;x+=16,k++){wall(x,0,0,1,k);wall(x+5,D,0,-1,k+1);}for(let z=9;z<D-4;z+=13,k++){wall(0,z,1,0,k);wall(W,z,-1,0,k+2);}
 // Cable tray and lamps along the top of the walls.
 for(const [z,s] of [[.45,1],[D-.45,-1]] as const){p.push(box(STEEL,[W/2,6.6,z],[W-1.4,.1,.34]));for(let x=10;x<W;x+=12)p.push(box(INK,[x,6.1,z+s*.2],[1.7,.1,.4],.03),box('#FFF6DC',[x,6.03,z+s*.2],[1.5,.05,.3]));}
 for(const x of [.45,W-.45])p.push(box(STEEL,[x,6.6,D/2],[.34,.1,D-1.4]));
 const paint=own(new THREE.MeshStandardMaterial({vertexColors:true,roughness:.75})),ground=own(new THREE.MeshStandardMaterial({vertexColors:true,roughness:.95,transparent:true,opacity:.75,depthWrite:false})),text=own(new THREE.MeshBasicMaterial({map:own(signAtlas(texts)),transparent:true,depthWrite:false}));
 const add=(g:THREE.BufferGeometry,m:THREE.Material,name:string,order=0)=>{const x=new THREE.Mesh(own(g),m);x.name=name;x.layers.set(1);x.renderOrder=order;root.add(x);return x;};
 add(merge(floor),ground,'decor_floor',1).receiveShadow=true;const solid=add(merge(p),paint,'decor_solid');
 const zoneMeshes=perZone.map(z=>({id:z.id,meshes:[add(z.sign,text,'decor_sign',2),...(z.posts?[add(z.posts,paint,'decor_posts')]:[])]}));let moved=new Set<string>();
 return {root,/** Zones the B plan moves carry their own sign there. */setMoved(ids:Iterable<string>){moved=new Set(ids);},
  apply(v:'A'|'B'){for(const z of zoneMeshes)for(const m of z.meshes)m.visible=v==='A'||!moved.has(z.id);},
  setShadows(on:boolean){solid.castShadow=on;},dispose(){root.removeFromParent();for(const x of owned)x.dispose();}};
}
