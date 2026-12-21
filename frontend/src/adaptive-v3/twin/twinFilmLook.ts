/**
 * Film-mode visual look module ('режим съёмки', ?film=1 only).
 *
 * Scoped strictly to filming mode so the normal twin renders identically:
 *  - Stage-1 PBR roughness/metalness tuning via cloned materials (restored on dispose).
 *  - Soft procedural contact shadows (AO decals) under racks, stations, conveyors,
 *    workers, carts, forklifts, staging pallets, and trucks — zero external assets.
 *  - Real PCFSoftShadowMap key light frustum tracking the hero/target in Beats 0–1.
 *  - Subtle aerial depth fog (Beats 0–1 only; cleared for ortho Beats 2–6).
 *  - Optional EffectComposer pipeline (half/quarter-res GTAOPass + Vignette + OutputPass)
 *    configurable via `aoMode` so performance stays smooth at 1920x1080.
 */
import * as THREE from 'three';
import {EffectComposer} from 'three/examples/jsm/postprocessing/EffectComposer.js';
import {RenderPass} from 'three/examples/jsm/postprocessing/RenderPass.js';
import {GTAOPass} from 'three/examples/jsm/postprocessing/GTAOPass.js';
import {ShaderPass} from 'three/examples/jsm/postprocessing/ShaderPass.js';
import {OutputPass} from 'three/examples/jsm/postprocessing/OutputPass.js';
import type {V3Record,WarehouseBundle,XYZ} from '../warehouseTypes';

/** Multiplicative linear-space vignette (Three's stock VignetteShader blends toward grey 1-darkness, which washes out linear HDR). */
const FilmVignetteShader={
 name:'FilmVignetteShader',
 uniforms:{
  tDiffuse:{value:null as THREE.Texture|null},
  darkness:{value:0.20},
  inner:{value:0.42},
  outer:{value:1.08},
 },
 vertexShader:'varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
 fragmentShader:'uniform sampler2D tDiffuse;uniform float darkness;uniform float inner;uniform float outer;varying vec2 vUv;void main(){vec4 texel=texture2D(tDiffuse,vUv);float d=length((vUv-0.5)*vec2(1.18,1.32));float vig=smoothstep(inner,outer,d);texel.rgb*=mix(1.0,1.0-darkness,vig);gl_FragColor=texel;}',
};

export type FilmAoMode='none'|'gtao-full'|'gtao-half'|'gtao-quarter';

export type FilmContactEntry={
 x:number;z:number;sx:number;sz:number;yaw:number;opacity?:number;
};

export type FilmLookConfig={
 aoMode:FilmAoMode;
 aoIntensity:number;
 shadowMapSize:number;
 dynamicShadows:boolean;
 fog:boolean;
 vignette:boolean;
 materialTuning:boolean;
};

export const DEFAULT_FILM_LOOK_CONFIG:FilmLookConfig={
 aoMode:'none',
 aoIntensity:0.42,
 shadowMapSize:1024,
 dynamicShadows:true,
 fog:true,
 vignette:true,
 materialTuning:true,
};

export type FilmLookEffectsState={
 enabled:true;
 shadows:boolean;
 contactShadows:boolean;
 ao:FilmAoMode;
 fog:boolean;
 vignette:boolean;
 materialTuning:boolean;
};

type SavedLight={
 light:THREE.Light;
 intensity:number;
 color:THREE.Color;
};

type SavedKeyShadow={
 light:THREE.DirectionalLight;
 mapSize:THREE.Vector2;
 radius:number;
 bias:number;
 normalBias:number;
};

type TunedMatEntry={
 mat:THREE.MeshStandardMaterial;
 origRoughness:number;
 origMetalness:number;
 origColor:THREE.Color;
 targetRoughness:number;
 targetMetalness:number;
 targetColor:THREE.Color;
};

type SavedMeshMat={
 mesh:THREE.Mesh;
 material:THREE.Material|THREE.Material[];
};

const FOG_COLOR=0xdce4e0;
const FOG_NEAR=28;
const FOG_FAR=138;
const HERO_ENV_INTENSITY=0.45;
const ORTHO_ENV_INTENSITY=0.22;
const HERO_KEY_COLOR=new THREE.Color('#ffebd0');
const HERO_KEY_INTENSITY=3.6;
const HERO_HEMI_INTENSITY=1.18;
const HERO_FILL_COLOR=new THREE.Color('#cce0ff');
const HERO_FILL_INTENSITY=0.82;
const MAX_DYNAMIC_CONTACTS=512;

/** Material roughness/metalness profile inspired by Stage 1 of the realism roadmap. */
function filmPbrProfile(name:string):{roughness:number;metalness:number}|null{
 if(!name)return null;
 // Reflective vest tape: bright specular glint
 if(/Reflective/i.test(name))return {roughness:0.28,metalness:0.80};
 // Hard hats / headwear: subtle satin polymer
 if(/RoleHeadwear/i.test(name))return {roughness:0.30,metalness:0.06};
 // Skin: warm matte
 if(/SkinWarm/i.test(name))return {roughness:0.68,metalness:0.0};
 // Hair
 if(/HairDark/i.test(name))return {roughness:0.78,metalness:0.0};
 // Worker fabric / vest / trousers / shirt: matte cloth
 if(/RoleVest|TrousersShared|ShirtShared|BadgeBase|BadgeInk/i.test(name))return {roughness:0.88,metalness:0.0};
 // Unpainted steel / metallic hardware
 if(/Conveyor_Bolt|GRIPPER_silver|ClampTool_Aluminium|LONG_profiles_metal/i.test(name))return {roughness:0.34,metalness:0.88};
 // Rubber tires, boots, dock bumpers, conveyor belts
 if(/Rubber|tyre|BootsShared|Dock_Bumper|Conveyor_Belt/i.test(name))return {roughness:0.82,metalness:0.0};
 // Cardboard / wood / paper / parcel
 if(/cardboard|carton|wood|paper|PARCEL|dunnage/i.test(name))return {roughness:0.91,metalness:0.0};
 // Concrete floor: slightly satin industrial finish so it reads less flat
 if(/Wayfinding_concrete|Shell_floor/i.test(name))return {roughness:0.62,metalness:0.06};
 // Painted floor markings: subtle epoxy paint sheen
 if(/V3_PAINT_/i.test(name))return {roughness:0.48,metalness:0.08};
 // Skylight / translucent panes
 if(/opaque_pane/i.test(name))return {roughness:0.26,metalness:0.12};
 // Architectural shell walls / plinth
 if(/Shell_wall|Shell_plinth/i.test(name))return {roughness:0.82,metalness:0.02};
 // Painted industrial metal (forklifts, racks, dock steel, conveyors, stations, carts)
 if(/Forklift_|STANDARD_|SMALL \||LONG_RACK_|HEAVY \||FLEX \||Dock_|Conveyor_|P08 \||CART_frame|CART_rims/i.test(name)){
  return {roughness:0.42,metalness:0.40};
 }
 return null;
}

/** Generate a soft radial ellipse contact shadow texture (zero external assets). */
function createEllipseShadowTexture():THREE.CanvasTexture{
 const size=128;
 const canvas=document.createElement('canvas');
 canvas.width=size;canvas.height=size;
 const ctx=canvas.getContext('2d')!;
 const g=ctx.createRadialGradient(size/2,size/2,size*0.03,size/2,size/2,size*0.5);
 g.addColorStop(0.0,'rgba(14,24,24,0.72)');
 g.addColorStop(0.32,'rgba(14,24,24,0.44)');
 g.addColorStop(0.68,'rgba(14,24,24,0.14)');
 g.addColorStop(1.0,'rgba(14,24,24,0.0)');
 ctx.fillStyle=g;
 ctx.fillRect(0,0,size,size);
 const tex=new THREE.CanvasTexture(canvas);
 tex.colorSpace=THREE.SRGBColorSpace;
 tex.needsUpdate=true;
 return tex;
}

/** Generate a soft rounded-rectangle contact shadow texture for racks & stations. */
function createRectShadowTexture():THREE.CanvasTexture{
 const size=128;
 const canvas=document.createElement('canvas');
 canvas.width=size;canvas.height=size;
 const ctx=canvas.getContext('2d')!;
 ctx.clearRect(0,0,size,size);
 const img=ctx.createImageData(size,size);
 const d=img.data;
 for(let y=0;y<size;y++){
  const ny=Math.abs((y+0.5)/size*2-1);
  for(let x=0;x<size;x++){
   const nx=Math.abs((x+0.5)/size*2-1);
   // Smooth super-ellipse falloff near edges
   const dx=Math.max(0,(nx-0.55)/0.45);
   const dy=Math.max(0,(ny-0.55)/0.45);
   const dist=Math.min(1,Math.hypot(dx,dy));
   const alpha=Math.pow(1-dist,1.8)*0.42;
   const idx=(y*size+x)*4;
   d[idx]=18;d[idx+1]=30;d[idx+2]=29;
   d[idx+3]=Math.round(alpha*255);
  }
 }
 ctx.putImageData(img,0,0);
 const tex=new THREE.CanvasTexture(canvas);
 tex.colorSpace=THREE.SRGBColorSpace;
 tex.needsUpdate=true;
 return tex;
}

function aoScaleForMode(mode:FilmAoMode):number{
 if(mode==='gtao-full')return 1;
 if(mode==='gtao-half')return 0.5;
 if(mode==='gtao-quarter')return 0.25;
 return 0;
}

export function createFilmLook(
 renderer:THREE.WebGLRenderer,
 scene:THREE.Scene,
 bundle:WarehouseBundle,
 initialConfig?:Partial<FilmLookConfig>,
){
 const config:FilmLookConfig={...DEFAULT_FILM_LOOK_CONFIG,...initialConfig};
 const savedBg=scene.background;
 const savedFog=scene.fog;
 const savedEnvIntensity=scene.environmentIntensity;
 const savedShadowAutoUpdate=renderer.shadowMap.autoUpdate;

 const savedLights:SavedLight[]=[];
 let keyLight:THREE.DirectionalLight|null=null;
 let savedKeyEntry:SavedLight|null=null;
 let hemiLight:THREE.HemisphereLight|null=null;
 let savedHemiEntry:SavedLight|null=null;
 let fillLight:THREE.DirectionalLight|null=null;
 let savedFillEntry:SavedLight|null=null;
 let savedKeyShadow:SavedKeyShadow|null=null;

 scene.traverse(o=>{
  if(o instanceof THREE.Light){
   const entry:SavedLight={light:o,intensity:o.intensity,color:o.color.clone()};
   savedLights.push(entry);
   if(o instanceof THREE.DirectionalLight&&o.castShadow&&!keyLight){
    keyLight=o;
    savedKeyEntry=entry;
    savedKeyShadow={
     light:o,
     mapSize:o.shadow.mapSize.clone(),
     radius:o.shadow.radius,
     bias:o.shadow.bias,
     normalBias:o.shadow.normalBias,
    };
   }else if(o instanceof THREE.HemisphereLight&&!hemiLight){
    hemiLight=o;
    savedHemiEntry=entry;
   }else if(o instanceof THREE.DirectionalLight&&!o.castShadow&&!fillLight){
    fillLight=o;
    savedFillEntry=entry;
   }
  }
 });

 // Apply tuned key shadow properties once for film mode (keeps shadow map crisp & soft)
 if(keyLight){
  const kl:THREE.DirectionalLight=keyLight;
  if(kl.shadow.mapSize.x!==config.shadowMapSize||kl.shadow.mapSize.y!==config.shadowMapSize){
   kl.shadow.map?.dispose();
   kl.shadow.map=null;
   kl.shadow.mapSize.set(config.shadowMapSize,config.shadowMapSize);
  }
  kl.shadow.radius=2.6;
  kl.shadow.bias=-0.00025;
  kl.shadow.normalBias=0.022;
 }

 // ---- Material cloning & Stage-1 PBR tuning (scoped strictly to film mode) ----
 const savedMats:SavedMeshMat[]=[];
 const clonedMatCache=new Map<THREE.Material,THREE.Material>();
 const ownedMats:THREE.Material[]=[];
 const tunedMats:TunedMatEntry[]=[];
 let lastMatWeight=-1;

 function tuneMaterial(orig:THREE.Material):THREE.Material{
  const cached=clonedMatCache.get(orig);
  if(cached)return cached;
  if(!(orig instanceof THREE.MeshStandardMaterial))return orig;
  const profile=filmPbrProfile(orig.name);
  if(!profile)return orig;
  const clone=orig.clone();
  const origColor=orig.color.clone();
  const targetColor=origColor.clone();
  // Slightly deepen concrete albedo contrast in linear space so floor lines pop subtly
  if(/Wayfinding_concrete|Shell_floor/i.test(orig.name)){
   targetColor.multiplyScalar(0.94);
  }
  clone.roughness=profile.roughness;
  clone.metalness=profile.metalness;
  clone.color.copy(targetColor);
  clone.needsUpdate=true;
  clonedMatCache.set(orig,clone);
  ownedMats.push(clone);
  tunedMats.push({
   mat:clone,
   origRoughness:orig.roughness,
   origMetalness:orig.metalness,
   origColor,
   targetRoughness:profile.roughness,
   targetMetalness:profile.metalness,
   targetColor,
  });
  return clone;
 }

 function applyMaterialWeight(weight:number){
  if(!config.materialTuning||!tunedMats.length)return;
  const w=Math.max(0,Math.min(1,weight));
  if(lastMatWeight>=0&&Math.abs(w-lastMatWeight)<0.002)return;
  lastMatWeight=w;
  for(const e of tunedMats){
   e.mat.roughness=e.origRoughness+(e.targetRoughness-e.origRoughness)*w;
   e.mat.metalness=e.origMetalness+(e.targetMetalness-e.origMetalness)*w;
   e.mat.color.copy(e.origColor).lerp(e.targetColor,w);
  }
 }

 function applyMaterialTuning(){
  if(!config.materialTuning||savedMats.length)return;
  scene.traverse(o=>{
   if(!(o instanceof THREE.Mesh))return;
   if(o.userData.filmContactShadow)return;
   if(Array.isArray(o.material)){
    let changed=false;
    const next=o.material.map(m=>{
     const t=tuneMaterial(m);
     if(t!==m)changed=true;
     return t;
    });
    if(changed){savedMats.push({mesh:o,material:o.material});o.material=next;}
   }else if(o.material){
    const next=tuneMaterial(o.material);
    if(next!==o.material){savedMats.push({mesh:o,material:o.material});o.material=next;}
   }
  });
 }

 function restoreMaterialTuning(){
  for(const s of savedMats)s.mesh.material=s.material;
  savedMats.length=0;
  lastMatWeight=-1;
 }

 // ---- Soft contact shadows (AO decals, zero external assets) ----
 const quadGeo=new THREE.PlaneGeometry(1,1).rotateX(-Math.PI/2);
 const ellipseTex=createEllipseShadowTexture();
 const rectTex=createRectShadowTexture();

 const staticMat=new THREE.MeshBasicMaterial({
  map:rectTex,
  transparent:true,
  depthWrite:false,
  polygonOffset:true,
  polygonOffsetFactor:-1,
  polygonOffsetUnits:-1,
  opacity:0.78,
 });
 const dynamicMat=new THREE.MeshBasicMaterial({
  map:ellipseTex,
  transparent:true,
  depthWrite:false,
  polygonOffset:true,
  polygonOffsetFactor:-2,
  polygonOffsetUnits:-2,
  opacity:0.86,
 });

 // Build static contact shadow entries for racks, packing stations, and conveyor line.
 const staticEntries:FilmContactEntry[]=[];
 for(const m of bundle.layout.modules){
  const b=m.outer_bounds_world;
  const cx=(b.min[0]+b.max[0])/2;
  const cz=(b.min[2]+b.max[2])/2;
  const sx=Math.max(0.8,(b.max[0]-b.min[0])+0.65);
  const sz=Math.max(0.8,(b.max[2]-b.min[2])+0.65);
  staticEntries.push({x:cx,z:cz,sx,sz,yaw:0});
 }
 const conveyor=bundle.layout.data.conveyor as {packing_stations?:V3Record[];physical_modules?:V3Record[]}|undefined;
 for(const p of conveyor?.packing_stations??[]){
  const orig=p.table_origin as XYZ|undefined;
  if(orig)staticEntries.push({x:orig[0],z:orig[2],sx:2.1,sz:1.35,yaw:0});
 }
 for(const p of conveyor?.physical_modules??[]){
  const orig=p.origin as XYZ|undefined;
  if(orig)staticEntries.push({x:orig[0],z:orig[2],sx:2.4,sz:1.5,yaw:(p.rotation_y_rad as number|undefined)??0});
 }

 const staticContacts=new THREE.InstancedMesh(quadGeo,staticMat,Math.max(1,staticEntries.length));
 staticContacts.name='film_static_contact_shadows';
 staticContacts.userData.filmContactShadow=true;
 staticContacts.frustumCulled=false;
 staticContacts.renderOrder=1;
 staticContacts.layers.set(0);
 staticContacts.count=staticEntries.length;
 const tmpObj=new THREE.Object3D();
 for(let i=0;i<staticEntries.length;i++){
  const e=staticEntries[i];
  tmpObj.position.set(e.x,0.016,e.z);
  tmpObj.rotation.set(0,e.yaw,0);
  tmpObj.scale.set(e.sx,1,e.sz);
  tmpObj.updateMatrix();
  staticContacts.setMatrixAt(i,tmpObj.matrix);
 }
 staticContacts.instanceMatrix.needsUpdate=true;

 const dynamicContacts=new THREE.InstancedMesh(quadGeo,dynamicMat,MAX_DYNAMIC_CONTACTS);
 dynamicContacts.name='film_dynamic_contact_shadows';
 dynamicContacts.userData.filmContactShadow=true;
 dynamicContacts.frustumCulled=false;
 dynamicContacts.renderOrder=2;
 dynamicContacts.layers.set(1);
 dynamicContacts.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
 dynamicContacts.count=0;

 const contactGroup=new THREE.Group();
 contactGroup.name='film_contact_shadows';
 contactGroup.userData.filmContactShadow=true;
 contactGroup.add(staticContacts,dynamicContacts);
 contactGroup.visible=false;
 scene.add(contactGroup);

 // Reusable fog instance (active in perspective Beats 0–1 only)
 const heroFog=new THREE.Fog(FOG_COLOR,FOG_NEAR,FOG_FAR);

 // ---- Post-processing composer (perspective Beats 0–1 only) ----
 let composer:EffectComposer|null=null;
 let renderPass:RenderPass|null=null;
 let gtaoPass:GTAOPass|null=null;
 let vignettePass:ShaderPass|null=null;
 let outputPass:OutputPass|null=null;
 let composerW=0,composerH=0;
 let activeAoMode:FilmAoMode='none';
 const vigTarget=new THREE.Vector2();

 function disposeComposer(){
  if(!composer)return;
  gtaoPass?.dispose();
  outputPass?.dispose();
  vignettePass?.material.dispose();
  composer.renderTarget1.dispose();
  composer.renderTarget2.dispose();
  composer=null;renderPass=null;gtaoPass=null;vignettePass=null;outputPass=null;
  composerW=0;composerH=0;activeAoMode='none';
 }

 function ensureComposer(sc:THREE.Scene,cam:THREE.PerspectiveCamera,w:number,h:number){
  const wantAo=config.aoMode;
  // When AO is disabled, render directly to the sRGB framebuffer (zero HalfFloat copy overhead)
  // and let the lightweight CSS radial-gradient vignette handle Beats 0–1 at zero GPU bandwidth cost.
  const needPost=wantAo!=='none';
  if(!needPost){disposeComposer();return null;}
  if(composer&&(composerW!==w||composerH!==h||activeAoMode!==wantAo)){
   disposeComposer();
  }
  if(!composer){
   const rt=new THREE.WebGLRenderTarget(w,h,{type:THREE.HalfFloatType});
   composer=new EffectComposer(renderer,rt);
   composer.setPixelRatio(1);
   composer.setSize(w,h);
   renderPass=new RenderPass(sc,cam);
   composer.addPass(renderPass);

   const scale=aoScaleForMode(wantAo);
   if(scale>0){
    const gw=Math.max(64,Math.round(w*scale));
    const gh=Math.max(64,Math.round(h*scale));
    const pass=new GTAOPass(sc,cam,gw,gh,{});
    pass.updateGtaoMaterial({
     radius:0.55,
     distanceExponent:1.8,
     thickness:1.2,
     scale:1.0,
     samples:8,
     distanceFallOff:1.0,
     screenSpaceRadius:false,
    });
    pass.updatePdMaterial({
     rings:2,
     samples:8,
     radius:6,
     depthPhi:2,
     normalPhi:3,
     lumaPhi:10,
    });
    pass.blendIntensity=config.aoIntensity;
    // Keep contact shadow decals out of the AO G-buffer so they don't create flat seams.
    const origOverride=pass.overrideVisibility.bind(pass);
    const origRestore=pass.restoreVisibility.bind(pass);
    let savedContactsVisible=false;
    pass.overrideVisibility=()=>{savedContactsVisible=contactGroup.visible;contactGroup.visible=false;origOverride();};
    pass.restoreVisibility=()=>{origRestore();contactGroup.visible=savedContactsVisible;};
    // Preserve half/quarter resolution even after composer.addPass calls setSize(w, h).
    const origSetSize=pass.setSize.bind(pass);
    pass.setSize=(pw:number,ph:number)=>origSetSize(Math.max(64,Math.round(pw*scale)),Math.max(64,Math.round(ph*scale)));
    composer.addPass(pass);
    gtaoPass=pass;
   }
   if(config.vignette){
    vignettePass=new ShaderPass(FilmVignetteShader);
    vignettePass.uniforms.darkness.value=0.22;
    vignettePass.uniforms.inner.value=0.40;
    vignettePass.uniforms.outer.value=1.08;
    composer.addPass(vignettePass);
   }
   outputPass=new OutputPass();
   composer.addPass(outputPass);
   composerW=w;composerH=h;activeAoMode=wantAo;
  }else{
   renderPass!.scene=sc;
   renderPass!.camera=cam;
   if(gtaoPass){gtaoPass.scene=sc;gtaoPass.camera=cam;}
  }
  return composer;
 }

 // ---- Per-frame lighting/fog/contact helpers ----
 const heroPosTmp=new THREE.Vector3();
 const lastShadowTarget=new THREE.Vector3(NaN,NaN,NaN);
 let lastShadowSpan=-1;
 let shadowFrameCounter=0;
 let appElCache:HTMLElement|null|undefined;
 function getAppEl(){if(appElCache===undefined)appElCache=renderer.domElement.closest<HTMLElement>('.tw-app');return appElCache;}
 let lastLightWeight=-1;
 let lastEffectWeight=1;
 let disposed=false;

 function applyLightingWeight(weight:number){
  const w=Math.max(0,Math.min(1,weight));
  if(lastLightWeight>=0&&Math.abs(w-lastLightWeight)<0.002)return;
  lastLightWeight=w;
  scene.environmentIntensity=ORTHO_ENV_INTENSITY+(HERO_ENV_INTENSITY-ORTHO_ENV_INTENSITY)*w;
  if(keyLight&&savedKeyEntry){
   keyLight.color.copy(savedKeyEntry.color).lerp(HERO_KEY_COLOR,w);
   keyLight.intensity=savedKeyEntry.intensity+(HERO_KEY_INTENSITY-savedKeyEntry.intensity)*w;
  }
  if(hemiLight&&savedHemiEntry){
   hemiLight.intensity=savedHemiEntry.intensity+(HERO_HEMI_INTENSITY-savedHemiEntry.intensity)*w;
  }
  if(fillLight&&savedFillEntry){
   fillLight.color.copy(savedFillEntry.color).lerp(HERO_FILL_COLOR,w);
   fillLight.intensity=savedFillEntry.intensity+(HERO_FILL_INTENSITY-savedFillEntry.intensity)*w;
  }
 }

 function updateKeyShadowForHero(target:XYZ,halfSpan=22){
  if(!keyLight)return;
  heroPosTmp.set(target[0],target[1],target[2]);
  keyLight.position.set(target[0]-16,target[1]+26,target[2]+11);
  keyLight.target.position.copy(heroPosTmp);
  keyLight.target.updateMatrixWorld();
  keyLight.shadow.camera.left=-halfSpan;
  keyLight.shadow.camera.right=halfSpan;
  keyLight.shadow.camera.top=halfSpan;
  keyLight.shadow.camera.bottom=-halfSpan;
  keyLight.shadow.camera.near=2;
  keyLight.shadow.camera.far=90;
  keyLight.shadow.camera.updateProjectionMatrix();
 }

 function updateDynamicContacts(entries:readonly FilmContactEntry[]){
  const count=Math.min(MAX_DYNAMIC_CONTACTS,entries.length);
  dynamicContacts.count=count;
  for(let i=0;i<count;i++){
   const e=entries[i];
   tmpObj.position.set(e.x,0.021,e.z);
   tmpObj.rotation.set(0,e.yaw,0);
   tmpObj.scale.set(e.sx,1,e.sz);
   tmpObj.updateMatrix();
   dynamicContacts.setMatrixAt(i,tmpObj.matrix);
  }
  dynamicContacts.instanceMatrix.needsUpdate=true;
 }

 // ---- Reusable perspective frame renderer ----
 const warehouseABox=new THREE.Box3(new THREE.Vector3(-4,-1,-4),new THREE.Vector3(148,12,76));
 const warehouseBBox=new THREE.Box3(new THREE.Vector3(-4,-1,80),new THREE.Vector3(148,12,160));
 const frustum=new THREE.Frustum();
 const projScreen=new THREE.Matrix4();

 function isBoxVisible(cam:THREE.Camera,box:THREE.Box3):boolean{
  projScreen.multiplyMatrices(cam.projectionMatrix,cam.matrixWorldInverse);
  frustum.setFromProjectionMatrix(projScreen);
  return frustum.intersectsBox(box);
 }

 // Also keep subtle crispness on beat-0/1 hero transitions
 function renderPerspective(
  cam:THREE.PerspectiveCamera,
  overlay:THREE.Scene,
  target:XYZ,
  shadowSpan:number,
  effectWeight:number,
  dynamicEntries:readonly FilmContactEntry[],
  renderBPass:((shiftCam:THREE.PerspectiveCamera)=>void)|null,
  overlayOnlyFn?:()=>void,
 ){
  if(disposed)return;
  const w=Math.max(0,Math.min(1,effectWeight));
  lastEffectWeight=w;
  applyMaterialTuning();
  applyMaterialWeight(w);
  applyLightingWeight(w);
  contactGroup.visible=true;
  updateDynamicContacts(dynamicEntries);

  // Subtle depth haze faded smoothly across the entire crane (zero cliff at handover).
  const camDist=Math.hypot(cam.position.x-target[0],cam.position.y-target[1],cam.position.z-target[2]);
  if(config.fog&&w>0.01){
   const distPad=Math.max(0,camDist-10);
   heroFog.near=distPad+FOG_NEAR+(1-w)*180;
   heroFog.far=distPad+FOG_FAR+(1-w)*700;
   scene.fog=heroFog;
  }else{
   scene.fog=null;
  }

  // Tune key shadow frustum and fade shadow intensity smoothly to 0 across the crane.
  const shadowsOn=config.dynamicShadows&&w>0.005;
  if(keyLight){
   keyLight.shadow.intensity=w;
  }
  updateKeyShadowForHero(target,shadowSpan);

  // Enable BOTH static (layer 0) and dynamic (layer 1) so ONE render pass draws everything
  // and casts real shadows from racks, cargo, workers, carts, and forklifts onto the floor!
  const savedMask=cam.layers.mask;
  cam.layers.enable(0);
  cam.layers.enable(1);

  renderer.getDrawingBufferSize(vigTarget);
  const bw=Math.max(1,Math.round(vigTarget.x));
  const bh=Math.max(1,Math.round(vigTarget.y));

  // Update shadow map cleanly every 2nd frame (always on jumps/span changes) to halve shadow GPU cost
  // while keeping dynamic forklift/worker shadows visually smooth at 30–60 FPS.
  const targetMoved=Number.isNaN(lastShadowTarget.x)||Math.hypot(target[0]-lastShadowTarget.x,target[2]-lastShadowTarget.z)>0.6||Math.abs(shadowSpan-lastShadowSpan)>2;
  const updateShadow=shadowsOn&&(targetMoved||(shadowFrameCounter++%2===0));
  if(updateShadow){
   lastShadowTarget.set(target[0],target[1],target[2]);
   lastShadowSpan=shadowSpan;
  }
  renderer.shadowMap.enabled=shadowsOn;
  renderer.shadowMap.autoUpdate=false;
  renderer.shadowMap.needsUpdate=updateShadow;

  const showB=isBoxVisible(cam,warehouseBBox);
  const comp=ensureComposer(scene,cam,bw,bh);
  const savedAutoClear=renderer.autoClear;

  // Drive zero-bandwidth CSS vignette when running the direct render path.
  const appEl=getAppEl();
  if(appEl){
   appEl.style.setProperty('--film-vig',!comp&&config.vignette?String(w.toFixed(3)):'0');
  }

  try{
   if(comp){
    if(vignettePass){
     vignettePass.uniforms.darkness.value=0.24*w;
     vignettePass.enabled=config.vignette&&w>0.01;
    }
    if(gtaoPass){
     gtaoPass.blendIntensity=config.aoIntensity*Math.max(0.20,w);
    }
    // Render A (static + dynamic) through composer (includes optional GTAO + vignette + output)
    comp.render();
    // Draw Warehouse B directly on top if visible (only during wide crane framing)
    if(showB&&renderBPass){
     renderer.shadowMap.needsUpdate=false;
     if(keyLight)keyLight.shadow.intensity=0;
     renderBPass(cam);
     if(keyLight)keyLight.shadow.intensity=w;
    }
    // Draw overlay cleanly on top without vignette/AO/fog blur (filmRing uses depthTest:false)
    renderer.autoClear=false;
    overlayOnlyFn?.();
    renderer.render(overlay,cam);
   }else{
    renderer.setRenderTarget(null);
    renderer.autoClear=true;
    renderer.render(scene,cam);
    if(showB&&renderBPass){
     renderer.shadowMap.needsUpdate=false;
     if(keyLight)keyLight.shadow.intensity=0;
     renderBPass(cam);
     if(keyLight)keyLight.shadow.intensity=w;
    }
    renderer.autoClear=false;
    overlayOnlyFn?.();
    renderer.render(overlay,cam);
   }
  }finally{
   renderer.autoClear=savedAutoClear;
   renderer.shadowMap.autoUpdate=savedShadowAutoUpdate;
   cam.layers.mask=savedMask;
   // Reset fog so ortho passes never inherit haze
   scene.fog=savedFog;
  }
  void warehouseABox;
 }

 function prepareOrtho(){
  if(disposed)return;
  lastEffectWeight=0;
  applyMaterialTuning();
  applyMaterialWeight(0);
  applyLightingWeight(0);
  if(keyLight)keyLight.shadow.intensity=1;
  scene.fog=null;
  contactGroup.visible=true;
  const appEl=getAppEl();
  if(appEl)appEl.style.setProperty('--film-vig','0');
 }

 function effectsState(inPerspective:boolean):FilmLookEffectsState{
  return {
   enabled:true,
   shadows:inPerspective?config.dynamicShadows&&lastEffectWeight>0.005:true,
   contactShadows:true,
   ao:inPerspective?config.aoMode:'none',
   fog:inPerspective&&config.fog&&lastEffectWeight>0.01,
   vignette:inPerspective&&config.vignette&&lastEffectWeight>0.01,
   materialTuning:config.materialTuning&&(inPerspective?lastEffectWeight>0.005:false),
  };
 }

 function setConfig(partial:Partial<FilmLookConfig>){
  Object.assign(config,partial);
  if(keyLight&&config.shadowMapSize!==keyLight.shadow.mapSize.x){
   keyLight.shadow.map?.dispose();
   keyLight.shadow.map=null;
   keyLight.shadow.mapSize.set(config.shadowMapSize,config.shadowMapSize);
  }
  if(!config.materialTuning)restoreMaterialTuning();
  else applyMaterialTuning();
 }

 function dispose(){
  if(disposed)return;
  disposed=true;
  const appEl=getAppEl();
  if(appEl)appEl.style.removeProperty('--film-vig');
  disposeComposer();
  restoreMaterialTuning();
  for(const m of ownedMats)m.dispose();
  ownedMats.length=0;clonedMatCache.clear();tunedMats.length=0;
  for(const s of savedLights){
   s.light.intensity=s.intensity;
   s.light.color.copy(s.color);
  }
  if(savedKeyShadow){
   const kl=savedKeyShadow.light;
   kl.shadow.intensity=1;
   if(kl.shadow.mapSize.x!==savedKeyShadow.mapSize.x||kl.shadow.mapSize.y!==savedKeyShadow.mapSize.y){
    kl.shadow.map?.dispose();
    kl.shadow.map=null;
    kl.shadow.mapSize.copy(savedKeyShadow.mapSize);
   }
   kl.shadow.radius=savedKeyShadow.radius;
   kl.shadow.bias=savedKeyShadow.bias;
   kl.shadow.normalBias=savedKeyShadow.normalBias;
  }
  renderer.shadowMap.autoUpdate=savedShadowAutoUpdate;
  scene.fog=savedFog;
  scene.background=savedBg;
  scene.environmentIntensity=savedEnvIntensity;
  contactGroup.removeFromParent();
  staticContacts.dispose();
  dynamicContacts.dispose();
  quadGeo.dispose();
  staticMat.dispose();
  dynamicMat.dispose();
  ellipseTex.dispose();
  rectTex.dispose();
 }

 return {
  renderPerspective,
  prepareOrtho,
  updateDynamicContacts,
  isBoxVisible,
  warehouseBBox,
  effectsState,
  setConfig,
  getConfig:()=>({...config}),
  dispose,
 };
}

export type FilmLookHandle=ReturnType<typeof createFilmLook>;
