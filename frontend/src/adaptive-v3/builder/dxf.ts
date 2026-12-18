/**
 * Floor plan from an ASCII DXF → warehouse spec (qoima.warehouse-spec.v1).
 *
 * parseDxf reads LINE, LWPOLYLINE, POLYLINE and INSERT (blocks, MINSERT arrays, nested up to 8
 * levels) into flat shapes in drawing units. Arcs, circles, splines, text, hatches, invisible
 * entities and external references are counted and skipped; skipped geometry is also counted per
 * layer so the report can say which outline may be incomplete. dxfToSpec turns shapes into the spec by layer role:
 *  - building: the bounding box of its geometry is the hall (all used layers if none is marked);
 *  - racks: closed rectangles whose size matches a known rack type (±5 cm) become modules;
 *  - zone:<kind>: closed outlines become zones (bounding rectangle);
 *  - port:<kind>: each entity becomes a gate on the nearest wall, width = its span along the wall.
 * Axes: drawing (x, y) seen from above → spec (x − minX, maxY − y). This is a rotation of the
 * plan, not a mirror, so the builder shows the drawing the way CAD does. A module's local X
 * (rack width) points along spec (cos yaw, −sin yaw) (backend models.world), which makes yaw the
 * drawing angle of the rack's width edge. A rectangle does not say which long side is the front,
 * so yaw is reduced to [0, π) and the report says to check access.
 */
export type Pt=[number,number];
/** group: the object an entity belongs to (a top-level entity, or one block insert); id: the entity itself. */
export type Shape={layer:string;points:Pt[];closed:boolean;group:string;id:string;curved?:boolean};
export type ParsedDxf={insunits:number;shapes:Shape[];skipped:Record<string,number>;skippedLayers:Record<string,number>};

/* ---------- parse ---------- */
type Rec={type:string;pairs:[number,string][]};
const CODEPAGES:Record<string,string>={ANSI_874:'windows-874',ANSI_932:'shift_jis',ANSI_936:'gbk',ANSI_949:'euc-kr',ANSI_950:'big5',DOS866:'ibm866'};
/** UTF-8 (every DXF since R2007), else the file's $DWGCODEPAGE, else windows-1251. */
function decode(bytes:Uint8Array){
 const head=new TextDecoder('latin1').decode(bytes.subarray(0,65536));
 if(head.startsWith('AutoCAD Binary DXF'))throw Error('DXF_BINARY');
 try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{/* an older file in a code page */}
 const page=/\$DWGCODEPAGE\s*[\r\n]+\s*3\s*[\r\n]+\s*(\S+)/.exec(head)?.[1].toUpperCase()??'',ansi=/^ANSI_(125\d)$/.exec(page);
 try{return new TextDecoder(CODEPAGES[page]??(ansi?`windows-${ansi[1]}`:'windows-1251')).decode(bytes);}catch{return new TextDecoder('windows-1251').decode(bytes);}
}
function records(text:string):Rec[]{
 const lines=text.split(/\r\n|\r|\n/),out:Rec[]=[];
 for(let i=0;i+1<lines.length;i+=2){
  const c=lines[i].trim();
  if(!/^-?\d+$/.test(c))throw Error('DXF_NOT_ASCII');
  // \U+XXXX per value: an escaped line break must not split the file's lines.
  const code=Number(c),value=lines[i+1].trim().replace(/\\U\+([0-9A-Fa-f]{4})/g,(_,h)=>String.fromCharCode(parseInt(h,16)));
  if(code===999)continue;// comment
  if(code===0&&value==='EOF')break;
  if(code===0)out.push({type:value,pairs:[]});else out.at(-1)?.pairs.push([code,value]);
 }
 return out;
}
const finite=(v:string)=>{const n=Number(v);if(!Number.isFinite(n))throw Error('DXF_BAD_NUMBER');return n;};
const num=(r:Rec,code:number,d=0)=>{const p=r.pairs.find(([c])=>c===code);return p?finite(p[1]):d;};
const str=(r:Rec,code:number)=>r.pairs.find(([c])=>c===code)?.[1]??'';
/** LWPOLYLINE vertices: each 10 starts one, the next 20 is its y (vertex ids and widths may come between). */
const pts=(r:Rec):Pt[]=>{const o:Pt[]=[];for(const [c,v] of r.pairs){if(c===10)o.push([finite(v),0]);else if(c===20&&o.length)o[o.length-1][1]=finite(v);}return o;};
/** Same point, with a tolerance relative to the coordinates (site coordinates reach 1e8 mm). */
const same=(a:Pt,b:Pt)=>Math.hypot(a[0]-b[0],a[1]-b[1])<=1e-9*Math.max(1,Math.abs(a[0]),Math.abs(a[1]));
const GEOMETRY=/^(ARC|CIRCLE|ELLIPSE|SPLINE|HATCH|SOLID|TRACE|REGION|MLINE|MPOLYGON)$/;

type Ent={type:string;layer:string;rec:Rec;vertices?:Pt[];curved?:boolean};
export function parseDxf(bytes:Uint8Array):ParsedDxf{
 // Block names are case-insensitive; an external reference (flags 4, 8) has no geometry in this file.
 type Block={base:Pt;ents:Ent[];xref:boolean};
 const recs=records(decode(bytes)),blocks=new Map<string,Block>(),top:Ent[]=[];
 const skippedTop:Record<string,number>={};
 let insunits=0,section='',block:Block|null=null,poly:Ent|null=null;
 for(const r of recs){
  if(r.type==='SECTION'){section=str(r,2);if(section==='HEADER'){const i=r.pairs.findIndex(([c,v])=>c===9&&v==='$INSUNITS');if(i>=0)insunits=Number(r.pairs.slice(i+1).find(([c])=>c===70)?.[1]??0);}continue;}
  if(r.type==='ENDSEC'){section='';continue;}
  if(section==='BLOCKS'&&r.type==='BLOCK'){block={base:[num(r,10),num(r,20)],ents:[],xref:(num(r,70)&12)!==0};blocks.set(str(r,2).toUpperCase(),block);continue;}
  if(r.type==='ENDBLK'){block=null;continue;}
  const into=section==='ENTITIES'?top:section==='BLOCKS'&&block?block.ents:null;if(!into)continue;
  // Spline frame vertices (16) are control points off the curve.
  if(r.type==='VERTEX'){if(poly&&!(num(r,70)&16)){poly.vertices!.push([num(r,10),num(r,20)]);if(num(r,42))poly.curved=true;}continue;}
  if(r.type==='SEQEND'){poly=null;continue;}
  const e:Ent={type:r.type,layer:str(r,8)||'0',rec:r};
  poly=r.type==='POLYLINE'?e:null;
  if(poly)e.vertices=[];
  // Paper space (67 = 1) holds sheet frames and viewports, not the plan.
  if(into===top&&num(r,67)===1){skippedTop['лист (paper space)']=(skippedTop['лист (paper space)']??0)+1;continue;}
  into.push(e);
 }
 const shapes:Shape[]=[],skipped:Record<string,number>=skippedTop,skippedLayers:Record<string,number>={};
 const skip=(t:string,layer?:string)=>{skipped[t]=(skipped[t]??0)+1;if(layer!==undefined)skippedLayers[layer]=(skippedLayers[layer]??0)+1;};
 const emit=(e:Ent,xf:(p:Pt)=>Pt,inherited:string|null,group:string,id:string,depth:number)=>{
  const layer=e.layer==='0'&&inherited?inherited:e.layer,r=e.rec,flip=num(r,230,1)<0;
  // Hidden entities (60 = 1) include the inactive visibility states of dynamic blocks.
  if(num(r,60)===1)return skip('невидимый объект');
  // OCS with extrusion (0,0,-1) mirrors X (arbitrary axis algorithm); a tilted extrusion is not plan geometry.
  const ocs=(p:Pt):Pt=>flip?[-p[0],p[1]]:p;
  if(e.type!=='LINE'&&(Math.abs(num(r,210))>1e-9||Math.abs(num(r,220))>1e-9))return skip(`${e.type} не в плане`,e.type==='INSERT'?undefined:layer);
  if(e.type==='LINE')shapes.push({layer,group,id,closed:false,points:[xf([num(r,10),num(r,20)]),xf([num(r,11),num(r,21)])]});
  // Bulges (42) and fitted curves are kept as straight chords for bounds and flagged so they never pass as a rack rectangle.
  else if(e.type==='LWPOLYLINE')shapes.push({layer,group,id,closed:(num(r,70)&1)===1,curved:r.pairs.some(([c,v])=>c===42&&+v!==0),points:pts(r).map(p=>xf(ocs(p)))});
  else if(e.type==='POLYLINE'){const f=num(r,70);if(f&(8|16|64))return skip('POLYLINE 3D',layer);shapes.push({layer,group,id,closed:(f&1)===1,curved:!!e.curved||!!(f&(2|4)),points:e.vertices!.map(p=>xf(ocs(p)))});}
  else if(e.type==='INSERT'){
   const b=blocks.get(str(r,2).toUpperCase());if(!b||depth>=8)return skip('INSERT');if(b.xref)return skip('внешняя ссылка (XREF)');
   const [ix,iy]=[num(r,10),num(r,20)],sx=num(r,41,1),sy=num(r,42,1),a=num(r,50)*Math.PI/180,c=Math.cos(a),s=Math.sin(a);
   // A MINSERT with zero spacing repeats one place; draw it once.
   const cs=num(r,44),rs=num(r,45),cols=cs?Math.max(1,num(r,70,1)):1,rows=rs?Math.max(1,num(r,71,1)):1;
   for(let i=0;i<cols;i++)for(let j=0;j<rows;j++){
    const local=(p:Pt):Pt=>{const x=(p[0]-b.base[0])*sx+i*cs,y=(p[1]-b.base[1])*sy+j*rs;return ocs([x*c-y*s+ix,x*s+y*c+iy]);};
    const g=cols*rows>1?`${group}:${i}.${j}`:group;
    // Lines of one block stay one object (a door); nested inserts are objects of their own.
    b.ents.forEach((sub,k)=>emit(sub,p=>xf(local(p)),layer,sub.type==='INSERT'?`${g}/${k}`:g,`${g}.${k}`,depth+1));
   }
  }
  else skip(e.type,GEOMETRY.test(e.type)?layer:undefined);
 };
 top.forEach((e,i)=>emit(e,p=>p,null,String(i),String(i),0));
 return {insunits,shapes:shapes.map(s=>({...s,...closing(s)})).filter(s=>s.points.length>=2),skipped,skippedLayers};
}
/** A closed outline drawn with its first point repeated at the end. */
function closing(s:Shape){
 const p=s.points,a=p[0],b=p.at(-1);
 return p.length>2&&a&&b&&same(a,b)?{closed:true,points:p.slice(0,-1)}:{};
}

/** Metres per drawing unit for $INSUNITS; absent when the file does not say. */
export const UNIT_M:Record<number,number>={1:.0254,2:.3048,3:1609.344,4:.001,5:.01,6:1,7:1000,8:2.54e-8,9:2.54e-5,10:.9144,11:1e-10,12:1e-9,13:1e-6,14:.1,15:10,16:100,21:1200/3937};
/** Bounding box without spreading: drawings can hold more points than the argument limit. */
function bbox(p:Pt[]){
 let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
 for(const [x,y] of p){if(x<minX)minX=x;if(x>maxX)maxX=x;if(y<minY)minY=y;if(y>maxY)maxY=y;}
 return {minX,minY,maxX,maxY};
}
/** Units from the header, else a guess: a plan wider than 1000 units is in millimetres, otherwise metres. */
export function unitsFor(d:ParsedDxf):{metresPerUnit:number;guessed:boolean}{
 if(UNIT_M[d.insunits])return {metresPerUnit:UNIT_M[d.insunits],guessed:false};
 const b=bbox(d.shapes.flatMap(s=>s.points)),extent=Math.max(b.maxX-b.minX,b.maxY-b.minY,0);
 return {metresPerUnit:extent>1000?.001:1,guessed:true};
}

/* ---------- layers ---------- */
export const ZONE_KINDS=['storage','reserve','inbound','outbound','packing','buffer','charging','office','aisle','other'] as const;
export type Role='ignore'|'building'|'racks'|`zone:${typeof ZONE_KINDS[number]}`|'port:inbound'|'port:outbound';
export function guessRole(layer:string):Role{
 const l=layer.toLowerCase();
 if(/стен|wall|здан|building|контур|outline/.test(l))return 'building';
 if(/стелл|rack|shelf|полк/.test(l))return 'racks';
 if(/ворот|door|gate|dock|док|двер/.test(l))return /отгр|out|ship|экспед/.test(l)?'port:outbound':'port:inbound';
 if(/зон|zone|area/.test(l)){
  for(const [re,k] of [[/хран|stor/,'storage'],[/резерв|reserv/,'reserve'],[/приём|прием|receiv|inbound/,'inbound'],[/отгр|ship|outbound/,'outbound'],[/упак|pack/,'packing'],[/буфер|buffer/,'buffer'],[/заряд|charg/,'charging'],[/офис|office/,'office'],[/проход|проезд|aisle/,'aisle']] as const)if(re.test(l))return `zone:${k}`;
  return 'zone:storage';
 }
 return 'ignore';
}
export function layerStats(shapes:Shape[]){
 const m=new Map<string,{shapes:number;closed:number}>();
 for(const s of shapes){const v=m.get(s.layer)??{shapes:0,closed:0};v.shapes++;if(s.closed)v.closed++;m.set(s.layer,v);}
 return [...m].sort(([a],[b])=>a.localeCompare(b));
}

/* ---------- spec ---------- */
type RackType={outer_xyz_m:number[]};
export type DxfOptions={roles:Record<string,Role>;metresPerUnit:number;clearHeightM:number;rackTypes:Record<string,RackType>;specId:string;name:string;skippedLayers?:Record<string,number>};
export type DxfReport={racks:Record<string,number>;unmatched:{w:number;d:number;count:number}[];notRectangles:number;zones:number;ports:number;notes:string[]};
const TOL=.05,mm=(v:number)=>Math.round(v*1000)/1000;

/** Closed outline without repeated vertices and without vertices that lie on a straight side. */
function corners(raw:Pt[]){
 const p=raw.filter((a,i)=>!same(a,raw[(i+1)%raw.length]));
 return p.filter((b,i)=>{const a=p[(i+p.length-1)%p.length],c=p[(i+1)%p.length],u=[b[0]-a[0],b[1]-a[1]],v=[c[0]-b[0],c[1]-b[1]],n=Math.hypot(...u)*Math.hypot(...v);
  return n>1e-12&&Math.abs(u[0]*v[1]-u[1]*v[0])/n>1e-6||n>1e-12&&u[0]*v[0]+u[1]*v[1]<0;});
}
function rectangle(raw:Pt[]){
 const p=corners(raw);
 if(p.length!==4)return null;
 const e=p.map((a,i)=>{const b=p[(i+1)%4];return [b[0]-a[0],b[1]-a[1]] as Pt;}),len=e.map(v=>Math.hypot(...v));
 if(Math.min(...len)<1e-6)return null;
 const square=e.every((v,i)=>{const w=e[(i+1)%4];return Math.abs(v[0]*w[0]+v[1]*w[1])/(len[i]*len[(i+1)%4])<1e-3;});
 if(!square||Math.abs(len[0]-len[2])>1e-3*len[0]||Math.abs(len[1]-len[3])>1e-3*len[1])return null;
 return {centre:[(p[0][0]+p[2][0])/2,(p[0][1]+p[2][1])/2] as Pt,a:e[0],b:e[1],la:len[0],lb:len[1]};
}
/** Drawing angle of a direction, reduced to [0, π); exact multiples of π/2 stay exact. */
function angle(v:Pt){
 let y=Math.atan2(v[1],v[0])%Math.PI;if(y<0)y+=Math.PI;
 const q=Math.round(y/(Math.PI/2));if(Math.abs(y-q*Math.PI/2)<1e-9)y=q*Math.PI/2;
 return y>=Math.PI?0:y;
}

export function dxfToSpec(shapes:Shape[],o:DxfOptions){
 const k=o.metresPerUnit,role=(s:Shape)=>o.roles[s.layer]??'ignore';
 const used=shapes.filter(s=>role(s)!=='ignore').map(s=>({...s,points:s.points.map(([x,y])=>[x*k,y*k] as Pt)}));
 const hall=used.some(s=>role(s)==='building')?used.filter(s=>role(s)==='building'):used;
 if(!hall.length)throw Error('На выбранных слоях нет геометрии.');
 const {minX,minY,maxX,maxY}=bbox(hall.flatMap(s=>s.points)),W=mm(maxX-minX),L=mm(maxY-minY);
 const toSpec=(p:Pt):Pt=>[mm(p[0]-minX),mm(maxY-p[1])];
 const report:DxfReport={racks:{},unmatched:[],notRectangles:0,zones:0,ports:0,notes:[]};
 for(const [layer,n] of Object.entries(o.skippedLayers??{}))if((o.roles[layer]??'ignore')!=='ignore')report.notes.push(`Слой «${layer}»: не прочитано объектов: ${n} (дуги, сплайны, штриховки) — контур может быть неполным.`);
 for(const layer of new Set(used.filter(s=>s.curved&&(role(s)==='building'||role(s).startsWith('zone:'))).map(s=>s.layer)))report.notes.push(`Слой «${layer}»: дуги взяты по хордам — размеры могут быть меньше чертежа.`);

 // Zones first: modules are assigned to the zone that contains them.
 type Zone={zone_id:string;kind:string;label:string;rect:{min:Pt;max:Pt}};
 const zones:Zone[]=[];
 for(const s of used.filter(s=>role(s).startsWith('zone:'))){
  if(!s.closed){report.notes.push(`Слой «${s.layer}»: незамкнутый контур зоны пропущен.`);continue;}
  const q=s.points.map(toSpec),xs=q.map(p=>p[0]),zs=q.map(p=>p[1]),id=`Z${String(zones.length+1).padStart(2,'0')}`;
  const r=rectangle(s.points);
  if(!r||Math.min(Math.abs(r.a[0]),Math.abs(r.a[1]))>1e-6)report.notes.push(`${id} («${s.layer}»): контур не прямоугольник вдоль осей, взят охватывающий прямоугольник.`);
  const rect={min:[Math.min(...xs),Math.min(...zs)] as Pt,max:[Math.max(...xs),Math.max(...zs)] as Pt};
  if(!(rect.min[0]<rect.max[0]&&rect.min[1]<rect.max[1])){report.notes.push(`Слой «${s.layer}»: зона без площади пропущена.`);continue;}
  zones.push({zone_id:id,kind:role(s).slice(5),label:s.layer,rect});
 }

 const modules:{module_id:string;rack_type:string;zone_id:string;pos_xz:Pt;yaw_rad:number;foot?:Pt[]}[]=[];
 const usedTypes=new Set<string>(),unmatched=new Map<string,number>(),types=Object.entries(o.rackTypes);
 for(const s of used.filter(s=>role(s)==='racks')){
  const r=s.closed&&!s.curved?rectangle(s.points):null;if(!r){report.notRectangles++;continue;}
  const hits=types.flatMap(([id,t])=>{const [x,,z]=t.outer_xyz_m;
   return Math.abs(r.la-x)<=TOL&&Math.abs(r.lb-z)<=TOL?[{id,edge:r.a}]:Math.abs(r.lb-x)<=TOL&&Math.abs(r.la-z)<=TOL?[{id,edge:r.b}]:[];});
  if(!hits.length){const key=`${mm(Math.max(r.la,r.lb))}×${mm(Math.min(r.la,r.lb))}`;unmatched.set(key,(unmatched.get(key)??0)+1);continue;}
  if(hits.length>1)report.notes.push(`Габариты ${mm(r.la)}×${mm(r.lb)} м подходят к ${hits.map(h=>h.id).join(', ')}; выбран ${hits[0].id}.`);
  const {id,edge}=hits[0];usedTypes.add(id);report.racks[id]=(report.racks[id]??0)+1;
  const [w,,d]=o.rackTypes[id].outer_xyz_m,yaw=angle(edge),pos=toSpec(r.centre),c=Math.cos(yaw),sn=Math.sin(yaw);
  // Footprint corners as the backend computes them (models.world), for zone containment.
  const foot=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b]):Pt=>[pos[0]+a*w/2*c+b*d/2*sn,pos[1]-a*w/2*sn+b*d/2*c]);
  modules.push({module_id:`M${String(modules.length+1).padStart(3,'0')}`,rack_type:id,zone_id:'',pos_xz:pos,yaw_rad:yaw,foot});
 }
 report.unmatched=[...unmatched].map(([key,count])=>{const [w,d]=key.split('×').map(Number);return {w,d,count};});
 if(modules.length&&!zones.length)zones.push({zone_id:'HALL',kind:'storage',label:'Весь зал',rect:{min:[0,0],max:[W,L]}});
 // A zone that holds the whole footprint (storage/reserve first); none → the nearest, noted, and the compiler reports it.
 const dist=(p:Pt,z:Zone)=>Math.hypot(Math.max(z.rect.min[0]-p[0],0,p[0]-z.rect.max[0]),Math.max(z.rect.min[1]-p[1],0,p[1]-z.rect.max[1]));
 const rank=(z:Zone)=>z.kind==='storage'||z.kind==='reserve'?0:1;
 const outside:string[]=[];
 for(const m of modules){
  const holding=zones.filter(z=>m.foot!.every(p=>dist(p,z)<1e-6)).sort((a,b)=>rank(a)-rank(b));
  if(!holding.length)outside.push(m.module_id);
  m.zone_id=(holding[0]??[...zones].sort((a,b)=>dist(m.pos_xz,a)-dist(m.pos_xz,b)||rank(a)-rank(b))[0]).zone_id;
  delete m.foot;
 }
 if(outside.length)report.notes.push(`Не целиком в одной зоне: ${outside.join(', ')}.`);
 if(modules.length)report.notes.push('Фронт стеллажа по прямоугольнику не определить: проверьте, с какой стороны доступ к ячейкам.');

 const ports:{port_id:string;kind:string;pos_xz:Pt;width_m:number}[]=[];
 const groups=new Map<string,{kind:string;layer:string;points:Pt[]}>();
 // The lines of one block are one gate, unless the block also holds racks or zones (a whole plan drawn
 // as one block): then its entities count one by one, as at the top level.
 const plans=new Set(used.filter(s=>role(s)==='racks'||role(s).startsWith('zone:')).flatMap(s=>s.group.split('/').map((_,i,a)=>a.slice(0,i+1).join('/'))));
 for(const s of used.filter(s=>role(s).startsWith('port:'))){
  const key=`${s.layer}|${plans.has(s.group)?s.id:s.group}`,g=groups.get(key)??{kind:role(s).slice(5),layer:s.layer,points:[]};
  g.points.push(...s.points.map(toSpec));groups.set(key,g);
 }
 for(const g of groups.values()){
  const cx=g.points.reduce((a,p)=>a+p[0],0)/g.points.length,cz=g.points.reduce((a,p)=>a+p[1],0)/g.points.length;
  const walls=[[Math.abs(cx),'x',0],[Math.abs(W-cx),'x',W],[Math.abs(cz),'z',0],[Math.abs(L-cz),'z',L]] as const,[off,axis,at]=[...walls].sort((a,b)=>a[0]-b[0])[0];
  // The span along the wall, clipped to the wall itself.
  const along=g.points.map(p=>axis==='x'?p[1]:p[0]),end=axis==='x'?L:W,lo=Math.max(0,Math.min(...along)),hi=Math.min(end,Math.max(...along)),id=`D${String(ports.length+1).padStart(2,'0')}`;
  if(hi-lo<.1){report.notes.push(`Слой «${g.layer}»: объект без ширины вдоль стены пропущен.`);continue;}
  if(off>.5)report.notes.push(`${id}: был в ${mm(off)} м от стены, поставлен на стену.`);
  ports.push({port_id:id,kind:g.kind,pos_xz:axis==='x'?[at,mm((lo+hi)/2)]:[mm((lo+hi)/2),at],width_m:mm(hi-lo)});
 }
 report.zones=zones.length;report.ports=ports.length;
 const spec={schema_id:'qoima.warehouse-spec.v1',spec_id:o.specId,name:o.name,
  building:{width_x_m:W,length_z_m:L,clear_height_m:o.clearHeightM},
  rack_types:Object.fromEntries([...usedTypes].map(id=>[id,o.rackTypes[id]])),zones,modules,ports};
 return {spec,report};
}
