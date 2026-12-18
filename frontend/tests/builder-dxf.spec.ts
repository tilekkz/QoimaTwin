import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {parseDxf,dxfToSpec,guessRole,layerStats,unitsFor,type Role} from '../src/adaptive-v3/builder/dxf';

// DXF floor plan → builder spec. Fixtures are drawn by ezdxf (fixtures/builder/make-dxf-fixture.py):
// the same 40 × 24 m plan in mm as R2010 (LWPOLYLINE, UTF-8, $INSUNITS) and R12 (POLYLINE, \U+ names, no units).
const fixture=(p:string)=>new Uint8Array(readFileSync(new URL('./fixtures/builder/'+p,import.meta.url)));
const rackTypes=JSON.parse(readFileSync(new URL('./fixtures/builder/qoima-144x72.spec.json',import.meta.url),'utf8')).rack_types;
const guessed=(shapes:{layer:string}[])=>Object.fromEntries(shapes.map(s=>[s.layer,guessRole(s.layer)])) as Record<string,Role>;

for(const file of ['plan-r2010.dxf','plan-r12.dxf'])test(`${file}: layers, racks, zones and gates become the expected spec`,()=>{
 const dxf=parseDxf(fixture(file));
 expect(layerStats(dxf.shapes).map(([l])=>l)).toEqual(['Ворота отгрузки','Ворота приёмки','Зона приёмки','Зона хранения','Стеллажи','Стены']);
 expect(dxf.skipped).toEqual({TEXT:1,CIRCLE:1});
 expect(unitsFor(dxf)).toEqual({metresPerUnit:.001,guessed:file==='plan-r12.dxf'});
 const roles=guessed(dxf.shapes);
 expect(roles).toEqual({'Ворота отгрузки':'port:outbound','Ворота приёмки':'port:inbound','Зона приёмки':'zone:inbound','Зона хранения':'zone:storage','Стеллажи':'racks','Стены':'building'});

 const {spec,report}=dxfToSpec(dxf.shapes,{roles,metresPerUnit:.001,clearHeightM:8,rackTypes,specId:'plan',name:'План'});
 expect(spec.building).toEqual({width_x_m:40,length_z_m:24,clear_height_m:8});
 expect(Object.keys(spec.rack_types)).toEqual(['STANDARD','SMALL']);
 // Drawing y is flipped into spec z (z = 24 − y), so the plan is rotated, not mirrored.
 expect(spec.zones).toEqual([
  {zone_id:'Z01',kind:'storage',label:'Зона хранения',rect:{min:[2,4],max:[38,20]}},
  {zone_id:'Z02',kind:'inbound',label:'Зона приёмки',rect:{min:[0,0],max:[12,4]}}]);
 expect(spec.modules.map(({yaw_rad,...rest})=>({...rest,yaw_deg:+(yaw_rad*180/Math.PI).toFixed(9)}))).toEqual([
  ...[6,8.9,11.8,14.7,17.6].map((x,i)=>({module_id:`M00${i+1}`,rack_type:'STANDARD',zone_id:'Z01',pos_xz:[x,16],yaw_deg:0})),
  {module_id:'M006',rack_type:'STANDARD',zone_id:'Z01',pos_xz:[30,14],yaw_deg:90},
  {module_id:'M007',rack_type:'SMALL',zone_id:'Z01',pos_xz:[25,9],yaw_deg:30}]);
 expect(spec.ports).toEqual([
  {port_id:'D01',kind:'inbound',pos_xz:[6,0],width_m:4},
  {port_id:'D02',kind:'outbound',pos_xz:[40,16.25],width_m:3.5}]);
 expect(report).toMatchObject({racks:{STANDARD:6,SMALL:1},unmatched:[{w:3,d:1,count:1}],notRectangles:1,zones:2,ports:2});
});

test('the backend footprint of an imported rack lands on the drawn corners',()=>{
 const dxf=parseDxf(fixture('plan-r2010.dxf'));
 const {spec}=dxfToSpec(dxf.shapes,{roles:guessed(dxf.shapes),metresPerUnit:.001,clearHeightM:8,rackTypes,specId:'p',name:'p'});
 const toSpec=([x,y]:number[])=>[x/1000,24-y/1000];
 const drawn=dxf.shapes.filter(s=>s.layer==='Стеллажи'&&s.closed&&s.points.length===4).map(s=>s.points.map(toSpec));
 for(const m of spec.modules){
  // Backend models.world: local (x, z) → (pos.x + x·cos + z·sin, pos.z − x·sin + z·cos).
  const [w,,d]=rackTypes[m.rack_type].outer_xyz_m,c=Math.cos(m.yaw_rad),s=Math.sin(m.yaw_rad);
  const corners=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([sx,sz])=>[m.pos_xz[0]+sx*w/2*c+sz*d/2*s,m.pos_xz[1]-sx*w/2*s+sz*d/2*c]);
  const match=drawn.find(r=>corners.every(p=>r.some(q=>Math.hypot(p[0]-q[0],p[1]-q[1])<1e-6)));
  expect(match,`${m.module_id} footprint equals a drawn rectangle`).toBeTruthy();
 }
});

// Hand-written DXF for quirks the ezdxf fixtures do not contain (found in review).
const lw=(layer:string,pts:number[][],extra:(string|number)[]=[],bulgeFirst=false)=>['0','LWPOLYLINE','8',layer,...extra,'90',pts.length,'70',1,...pts.flatMap(([x,y],i)=>['10',x,'20',y,...(bulgeFirst&&!i?['42',1]:[])])];
const dxfDoc=(blocks:(string|number)[][],entities:(string|number)[][])=>new TextEncoder().encode(['0','SECTION','2','HEADER','9','$INSUNITS','70',6,'0','ENDSEC',
 '0','SECTION','2','BLOCKS',...blocks.flat(),'0','ENDSEC','0','SECTION','2','ENTITIES',...entities.flat(),'0','ENDSEC','0','EOF'].join('\n'));
const block=(name:string,...ents:(string|number)[][])=>['0','BLOCK','8','0','2',name,'10',0,'20',0,...ents.flat(),'0','ENDBLK'];
const box=(cx:number,cy:number,w=2.8,d=1.4)=>[[cx-w/2,cy-d/2],[cx+w/2,cy-d/2],[cx+w/2,cy+d/2],[cx-w/2,cy+d/2]];

test('review quirks: paper space, comments, bulges, split sides, MINSERT, nested gate arrays, wall clipping',()=>{
 const withMid=lw('racks',[[8.6,9.3],[10,9.3],[11.4,9.3],[11.4,10.7],[8.6,10.7]]);
 withMid.splice(withMid.indexOf(9.3)-1,0,'999','a comment between x and y');
 const bytes=dxfDoc([
  block('RACK',['0','LWPOLYLINE','8','0','90',4,'70',1,...box(0,0).flatMap(([x,y])=>['10',x,'20',y])]),
  block('DOOR',['0','LINE','8','0','10',0,'20',0,'11',2,'21',0]),
  block('GATES',['0','INSERT','8','0','2','DOOR','10',0,'20',0,'70',2,'44',3],['0','INSERT','8','0','2','DOOR','10',10,'20',0,'70',2,'44',3]),
 ],[
  lw('walls',[[0,0],[40,0],[40,24],[0,24]]),
  lw('walls',[[0,0],[420,0],[420,297],[0,297]],['67',1]),
  lw('zone',[[2,4],[38,4],[38,20],[2,20]]),
  lw('zone',[[0,8],[1,8],[2,8]]),
  withMid,
  lw('racks',box(30,10),[],true),
  lw('racks',box(34,10),['210',0,'220',1,'230',0]),
  ['0','INSERT','8','racks','2','RACK','10',20,'20',10,'70',3,'44',0],
  ['0','INSERT','8','in','2','GATES','10',5,'20',24],
  ['0','LINE','8','out','10',40.3,'20',3,'11',40.3,'21',-1],
 ]);
 const dxf=parseDxf(bytes);
 expect(dxf.skipped).toEqual({'лист (paper space)':1,'LWPOLYLINE не в плане':1});
 const {spec,report}=dxfToSpec(dxf.shapes,{roles:{walls:'building',zone:'zone:storage',racks:'racks',in:'port:inbound',out:'port:outbound'},metresPerUnit:1,clearHeightM:8,rackTypes,specId:'q',name:'q'});
 expect(spec.building).toEqual({width_x_m:40,length_z_m:24,clear_height_m:8});
 expect(spec.zones.map(z=>z.zone_id)).toEqual(['Z01']);
 expect(spec.modules.map(m=>[m.rack_type,m.pos_xz,m.zone_id])).toEqual([['STANDARD',[10,14],'Z01'],['STANDARD',[20,14],'Z01']]);
 expect(report.notRectangles).toBe(1);
 expect(spec.ports).toEqual([
  ...[6,9,16,19].map((x,i)=>({port_id:`D0${i+1}`,kind:'inbound',pos_xz:[x,0],width_m:2})),
  {port_id:'D05',kind:'outbound',pos_xz:[40,22.5],width_m:3}]);// 21..25 m along the wall, clipped at 24
 expect(report.notes).toEqual(expect.arrayContaining(['Слой «zone»: зона без площади пропущена.']));
});

test('binary or broken files are refused with a code',()=>{
 expect(()=>parseDxf(new TextEncoder().encode('0\nSECTION\n2\nENTITIES\n0\nLINE\n8\nx\n10\noops\n20\n0\n11\n1\n21\n1\n0\nENDSEC\n0\nEOF'))).toThrow('DXF_BAD_NUMBER');
 expect(()=>parseDxf(new TextEncoder().encode('AutoCAD Binary DXF\r\n\x1a\0'))).toThrow('DXF_BINARY');
 expect(()=>parseDxf(new TextEncoder().encode('hello\nworld\n'))).toThrow('DXF_NOT_ASCII');
});

test('second review: vertex order, duplicates, block case, XREF, hidden states, spline frames, plan blocks, escapes',()=>{
 const rack91=lw('racks',box(10,14)).flatMap(v=>v==='20'?['91',7,'20']:[v]);// a vertex id between x and y
 const dup=lw('racks',[[18.6,13.3],[21.4,13.3],[21.4,13.3],[21.4,14.7],[18.6,14.7],[18.6,13.3]]);// repeated corner and closing point
 const spline=['0','POLYLINE','8','zone','66',1,'70',5,'0','VERTEX','8','zone','10',50,'20',50,'70',16,
  ...[[2,4],[38,4],[38,20],[2,20]].flatMap(([x,y])=>['0','VERTEX','8','zone','10',x,'20',y,'70',8]),'0','SEQEND'];
 const bytes=dxfDoc([
  block('Rack_Std',['0','LWPOLYLINE','8','0','90',4,'70',1,...box(0,0).flatMap(([x,y])=>['10',x,'20',y])]),
  ['0','BLOCK','8','0','2','SITE','70',4,'1','site.dwg','10',0,'20',0,'0','ENDBLK'],
  block('PLAN',['0','LINE','8','in','10',4,'20',24,'11',8,'21',24],['0','LINE','8','in','10',20,'20',24,'11',24,'21',24],
   ['0','LWPOLYLINE','8','racks','90',4,'70',1,...box(30,14).flatMap(([x,y])=>['10',x,'20',y])]),
 ],[
  lw('walls',[[0,0],[40,0],[40,24],[0,24]]),
  ['0','ARC','8','walls','10',20,'20',24,'40',3,'50',0,'51',180],
  spline,rack91,dup,
  ['0','INSERT','8','racks','2','RACK_STD','10',14,'20',10],
  lw('racks',box(26,10),['60',1]),
  ['0','INSERT','8','walls','2','SITE','10',0,'20',0],
  ['0','INSERT','8','0','2','PLAN','10',0,'20',0],
  ['0','TEXT','8','notes','10',1,'20',1,'1','line\U+000Abreak'],
 ]);
 const withTrailer=new Uint8Array([...bytes,...new TextEncoder().encode('\nnot dxf after EOF\n')]);
 const dxf=parseDxf(withTrailer);
 expect(dxf.skipped).toEqual({ARC:1,TEXT:1,'невидимый объект':1,'внешняя ссылка (XREF)':1});
 expect(dxf.skippedLayers).toEqual({walls:1});
 const roles={walls:'building',zone:'zone:storage',racks:'racks',in:'port:inbound'} as Record<string,Role>;
 const {spec,report}=dxfToSpec(dxf.shapes,{roles,metresPerUnit:1,clearHeightM:8,rackTypes,specId:'r',name:'r',skippedLayers:dxf.skippedLayers});
 expect(spec.zones.map(z=>z.rect)).toEqual([{min:[2,4],max:[38,20]}]);// the spline frame point (50, 50) is not part of it
 expect(spec.modules.map(m=>m.pos_xz).sort((a,b)=>a[0]-b[0]||a[1]-b[1])).toEqual([[10,10],[14,14],[20,10],[30,10]]);
 expect(spec.ports.map(p=>[p.pos_xz,p.width_m])).toEqual([[[6,0],4],[[22,0],4]]);// two doors of one plan block stay two
 expect(report.notes).toEqual(expect.arrayContaining([expect.stringContaining('Слой «walls»: не прочитано объектов: 1'),expect.stringContaining('Слой «zone»: дуги взяты по хордам')]));
 // Old Mac line ends and an ANSI code page.
 const cr=new TextDecoder().decode(bytes).replace(/\n/g,'\r');
 expect(parseDxf(new TextEncoder().encode(cr)).shapes.length).toBe(dxf.shapes.length);
 const latin=(s:string)=>Uint8Array.from(s,c=>c.charCodeAt(0));
 const cp=(page:string,layer:string)=>parseDxf(latin(['0','SECTION','2','HEADER','9','$DWGCODEPAGE','3',page,'0','ENDSEC','0','SECTION','2','ENTITIES','0','LINE','8',layer,'10',0,'20',0,'11',1,'21',0,'0','ENDSEC','0','EOF'].join('\r\n'))).shapes[0].layer;
 expect(cp('ANSI_1252','Zon\xe9')).toBe('Zoné');
 expect(cp('ANSI_1251','\xd1\xf2\xe5\xed\xfb')).toBe('Стены');
 expect(cp('DOS866','\x91\xe2\xa5\xad\xeb')).toBe('Стены');
});
