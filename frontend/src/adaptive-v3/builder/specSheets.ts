/**
 * Warehouse spec (qoima.warehouse-spec.v1) ↔ Excel workbook: one sheet per collection,
 * row 1 holds the column keys, every further row is one object. Angles are degrees in the
 * sheet and radians in the spec. Lists (deck heights, bay centres, reserve levels, SKU rack
 * types) are written as "a; b; c". An empty cell leaves the field to the backend default.
 * This file only reshapes data; the backend validates the spec on save.
 */
import type {Cell,Sheet} from './xlsx';

type Kind='id'|'str'|'num'|'int'|'bool'|'deg'|'nums'|'ints'|'ids';
type Col=[header:string,path:string,kind:Kind];
type Table={sheet:string;key?:string;single?:boolean;cols:Col[];hint:string};
const xyz=(h:string,p:string):Col[]=>[[h+'_x_m',p+'.0','num'],[h+'_y_m',p+'.1','num'],[h+'_z_m',p+'.2','num']];
export const TABLES:Table[]=[
 {sheet:'building',single:true,hint:'Габариты зала, м',cols:[['width_x_m','width_x_m','num'],['length_z_m','length_z_m','num'],['clear_height_m','clear_height_m','num']]},
 {sheet:'rack_types',key:'rack_type',hint:'Типы стеллажей: размеры модуля, ярусы (высоты через «;»), центры ячеек по X, нагрузки, доступ walk/forklift',cols:[['rack_type','','id'],['label','label','str'],...xyz('outer','outer_xyz_m'),['operating_height_m','operating_height_m','num'],['deck_top_y_m','deck_top_y_m','nums'],['bay_centres_x_m','bay_centres_x_m','nums'],...xyz('cell','cell_usable_xyz_m'),['front_clearance_m','front_clearance_m','num'],['cell_payload_kg','cell_payload_kg','num'],['module_payload_kg','module_payload_kg','num'],['max_handling_units_per_cell','max_handling_units_per_cell','int'],['access','access','str'],['reserve_levels','reserve_levels','ints'],['reserve_access','reserve_access','str']]},
 {sheet:'zones',hint:'Зоны: прямоугольник min/max по X и Z, м; kind: storage, reserve, inbound, outbound, packing, buffer, charging, office, aisle, other',cols:[['zone_id','zone_id','id'],['kind','kind','str'],['label','label','str'],['min_x_m','rect.min.0','num'],['min_z_m','rect.min.1','num'],['max_x_m','rect.max.0','num'],['max_z_m','rect.max.1','num']]},
 {sheet:'modules',hint:'Отдельные стеллажи: позиция центра, поворот в градусах',cols:[['module_id','module_id','id'],['rack_type','rack_type','id'],['zone_id','zone_id','id'],['x_m','pos_xz.0','num'],['z_m','pos_xz.1','num'],['yaw_deg','yaw_rad','deg']]},
 {sheet:'rack_rows',hint:'Ряды: count стеллажей от start с шагом pitch_m по направлению direction_deg (0 = +X, 90 = +Z)',cols:[['row_id','row_id','id'],['rack_type','rack_type','id'],['zone_id','zone_id','id'],['start_x_m','start_xz.0','num'],['start_z_m','start_xz.1','num'],['count','count','int'],['pitch_m','pitch_m','num'],['direction_deg','direction_rad','deg'],['yaw_deg','yaw_rad','deg']]},
 {sheet:'ports',hint:'Ворота на стене здания: inbound/outbound, ширина, проезд погрузчика (TRUE/FALSE)',cols:[['port_id','port_id','id'],['kind','kind','str'],['x_m','pos_xz.0','num'],['z_m','pos_xz.1','num'],['width_m','width_m','num'],['vehicle','vehicle','bool']]},
 {sheet:'stations',hint:'Посты: packing, induction, charging, conveyor, workcell, other',cols:[['station_id','station_id','id'],['kind','kind','str'],['zone_id','zone_id','id'],['x_m','pos_xz.0','num'],['z_m','pos_xz.1','num'],['yaw_deg','yaw_rad','deg'],['footprint_x_m','footprint_xz_m.0','num'],['footprint_z_m','footprint_xz_m.1','num'],['height_m','height_m','num'],['blocks_traffic','blocks_traffic','bool']]},
 {sheet:'staff',hint:'Персонал: role picker, packer, receiver, shipper, driver, supervisor, other; смена в секундах',cols:[['actor_id','actor_id','id'],['role','role','str'],['name','name','str'],['home_zone','home_zone','id'],['shift_start_s','shift_start_s','num'],['shift_end_s','shift_end_s','num']]},
 {sheet:'equipment',hint:'Техника: forklift, amr, agv, arm, drone, charger, cart, other',cols:[['equipment_id','equipment_id','id'],['kind','kind','str'],['home_zone','home_zone','id'],['model_asset','model_asset','str']]},
 {sheet:'skus',hint:'Товары: габариты и масса единицы и грузового места; rack_types через «;»',cols:[['sku_id','sku_id','id'],['label','label','str'],...xyz('unit','unit_dims_xyz_m'),['unit_mass_kg','unit_mass_kg','num'],...xyz('hu','handling_unit_dims_xyz_m'),['hu_mass_kg','handling_unit_mass_kg','num'],['units_per_handling_unit','units_per_handling_unit','int'],['rack_types','rack_types','ids']]},
 {sheet:'stock',hint:'Остатки: sku_id в ячейке slot_id (id ячеек — из расчёта конструктора)',cols:[['sku_id','sku_id','id'],['slot_id','slot_id','id'],['handling_units','handling_units','int']]},
 {sheet:'traffic',single:true,hint:'Сетка проходов и радиусы, м',cols:[['grid_m','grid_m','num'],['walk_radius_m','walk_radius_m','num'],['forklift_radius_m','forklift_radius_m','num'],['access_reach_m','access_reach_m','num']]},
];
const DEG=180/Math.PI;
type Obj=Record<string,unknown>;
function get(o:unknown,path:string):unknown{for(const k of path.split('.'))o=(o as Obj|undefined)?.[k];return o;}
function put(o:Obj,path:string,v:unknown){
 const keys=path.split('.');let cur:Obj=o;
 keys.slice(0,-1).forEach((k,i)=>{cur[k]??=/^\d+$/.test(keys[i+1])?[]:{};cur=cur[k] as Obj;});
 cur[keys.at(-1)!]=v;
}

/* ---------- export ---------- */
function toCell(v:unknown,kind:Kind):Cell{
 if(v==null)return null;
 if(kind==='deg')return (v as number)*DEG;
 if(kind==='nums'||kind==='ints'||kind==='ids')return (v as unknown[]).join('; ');
 return v as Cell;
}
export function specToSheets(spec:Obj):Sheet[]{
 const sheets=TABLES.map(t=>{
  const rows:Cell[][]=[t.cols.map(c=>c[0])];
  const items=t.single?[spec[t.sheet]??{}]:t.key?Object.entries((spec[t.sheet]??{}) as Obj).map(([k,v])=>({...(v as Obj),'':k})):(spec[t.sheet] as Obj[]|undefined)??[];
  for(const it of items)rows.push(t.cols.map(([,path,kind])=>toCell(get(it,path),kind)));
  return {name:t.sheet,rows};
 });
 return [...sheets,{name:'README',rows:[['QoimaTwin · склад для конструктора (qoima.warehouse-spec.v1)'],['Строка 1 каждого листа — ключи полей, не переименовывать. Пустая ячейка — значение по умолчанию.'],['Метры, килограммы, секунды; углы в градусах. Начало координат — угол зала, X поперёк, Z вдоль.'],[],['Лист','Что заполнять'],...TABLES.map(t=>[t.sheet,t.hint])]}];
}

/* ---------- import ---------- */
export type SheetProblem={sheet:string;row:number;column:string;message:string};
export class SheetImportError extends Error{constructor(readonly problems:SheetProblem[]){super(problems.map(p=>`${p.sheet}!${p.column}${p.row}: ${p.message}`).join('; '));}}
const letter=(i:number)=>{let s='';for(i++;i>0;i=Math.floor((i-1)/26))s=String.fromCharCode(65+(i-1)%26)+s;return s;};
const blank=(v:Cell)=>v===null||v===''||typeof v==='string'&&!v.trim();

function fromCell(v:Cell,kind:Kind):unknown{
 const number=(x:Cell)=>{const n=typeof x==='number'?x:Number(String(x).trim().replace(',','.'));if(typeof x==='boolean'||!Number.isFinite(n))throw Error('нужно число');return n;};
 const list=(x:Cell)=>String(x).split(';').map(s=>s.trim()).filter(Boolean);
 switch(kind){
  case 'id':case 'str':return typeof v==='number'?String(v):String(v).trim();
  case 'num':return number(v);
  case 'deg':return number(v)/DEG;
  case 'int':{const n=number(v);if(!Number.isInteger(n))throw Error('нужно целое');return n;}
  case 'bool':{if(typeof v==='boolean')return v;const s=String(v).trim().toLowerCase();if(['true','1','да','истина'].includes(s))return true;if(['false','0','нет','ложь'].includes(s))return false;throw Error('нужно TRUE или FALSE');}
  case 'nums':return typeof v==='number'?[v]:list(v).map(number);
  case 'ints':return (typeof v==='number'?[v]:list(v).map(number)).map(n=>{if(!Number.isInteger(n))throw Error('нужны целые');return n;});
  case 'ids':return list(v);
 }
}
/** Spec from a workbook, plus where each object came from ("zones.0" → "zones!3"). */
export function sheetsToSpec(sheets:Sheet[],specId:string,name:string){
 const problems:SheetProblem[]=[],spec:Obj={schema_id:'qoima.warehouse-spec.v1',spec_id:specId,name},origin:Record<string,string>={};
 const byName=new Map(sheets.map(s=>[s.name.trim().toLowerCase(),s]));
 for(const t of TABLES){
  const s=byName.get(t.sheet);
  if(!s){if(t.sheet==='building')problems.push({sheet:t.sheet,row:1,column:'A',message:'нет листа building с размерами зала'});continue;}
  const header=(s.rows[0]??[]).map(h=>String(h??'').trim()),index=new Map(header.map((h,i)=>[h,i]));
  header.forEach((h,i)=>{if(h&&!t.cols.some(c=>c[0]===h))problems.push({sheet:t.sheet,row:1,column:letter(i),message:`неизвестный столбец «${h}»`});});
  const items:Obj[]=[];
  s.rows.slice(1).forEach((row,r)=>{
   if(row.every(blank))return;
   const item:Obj={};
   for(const [h,path,kind] of t.cols){
    const i=index.get(h);if(i===undefined||blank(row[i]??null))continue;
    try{const v=fromCell(row[i],kind);if(path)put(item,path,v);else item['']=v;}
    catch(e){problems.push({sheet:t.sheet,row:r+2,column:letter(i),message:(e as Error).message});}
   }
   if(t.key&&!item[''])problems.push({sheet:t.sheet,row:r+2,column:'A',message:`пустой ${t.key}`});
   origin[`${t.sheet}.${t.key?String(item['']??''):items.length}`]=`${t.sheet}!${r+2}`;
   items.push(item);
  });
  if(t.single)spec[t.sheet]=items[0]??{};
  else if(t.key)spec[t.sheet]=Object.fromEntries(items.map(({'':k,...rest})=>[k,rest]));
  else spec[t.sheet]=items;
 }
 if(problems.length)throw new SheetImportError(problems);
 return {spec,origin};
}
/** Backend schema messages name objects by position ("zones.0.rect"); point them at sheet rows. */
export const locateSpecMessage=(message:string,origin:Record<string,string>)=>
 message.replace(/\b([a-z_]+)\.([A-Za-z0-9_:-]+)(?=[.:\s]|$)/g,(m,sheet,key)=>{const at=origin[`${sheet}.${key}`];return at?`${m} (${at})`:m;});
