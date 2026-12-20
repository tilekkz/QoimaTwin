/**
 * Warehouse builder: create, edit and check twins of any warehouse through /api/v3/warehouses.
 * Every number on this page is read from the backend compiler's output (qoima.warehouse-compiled.v1); the page computes none.
 * Every edit is one API call that writes a new immutable version guarded by If-Match, so two open tabs cannot overwrite each other.
 */
import './builder.css';
import {createBuilderScene,ROLE_COLOR,type Compiled,type CompiledSlot,type PickKind,type Spec} from './builderScene';
import {readXlsx,writeXlsx} from './xlsx';
import {specToSheets,sheetsToSpec,locateSpecMessage,SheetImportError} from './specSheets';
import {parseDxf,dxfToSpec,guessRole,layerStats,unitsFor,ZONE_KINDS,type ParsedDxf,type Role,type DxfOptions} from './dxf';
import {apiFetch} from '../auth/session';

type Item=Record<string,unknown>;
type Meta={warehouse_id:string;name:string;head:number;parent:{warehouse_id:string;version:number}|null};
const API='/api/v3/warehouses';
const COLLECTIONS={zones:'zone_id',modules:'module_id',rack_rows:'row_id',ports:'port_id',stations:'station_id',staff:'actor_id',equipment:'equipment_id',skus:'sku_id',stock:'sku_id@slot_id'} as const;
type Col=keyof typeof COLLECTIONS;type Section=Col|'building'|'rack_types';
const SECTION_RU:Record<Section,string>={building:'Здание',rack_types:'Типы стеллажей',zones:'Зоны',rack_rows:'Ряды стеллажей',modules:'Отдельные стеллажи',ports:'Ворота',stations:'Посты',staff:'Персонал',equipment:'Техника',skus:'Товары (SKU)',stock:'Остатки по ячейкам'};
const ROLE_RU:Record<string,string>={picker:'Комплектовщик',packer:'Упаковщик',receiver:'Приёмщик',shipper:'Отгрузчик',driver:'Водитель',supervisor:'Старший смены',other:'Другое'};
const CODE_RU:Record<string,string>={CELLS_OVERLAP:'Ячейки пересекаются',CELL_OUTSIDE_RACK:'Ячейка вне стеллажа',DUPLICATE_ID:'Повтор ID',MODULE_ABOVE_CLEAR_HEIGHT:'Стеллаж выше зала',MODULE_OUTSIDE_ZONE:'Стеллаж вне своей зоны',MODULE_OUT_OF_BUILDING:'Стеллаж выходит за стены',MODULE_OVERLAP:'Стеллажи пересекаются',MODULE_OVER_PAYLOAD:'Перегруз стеллажа',NO_PORTS:'Нет ворот',PORT_BLOCKED:'Ворота заблокированы',PORT_NOT_ON_WALL:'Ворота не на стене',PORT_TOO_NARROW:'Узкие ворота',SHIFT_INVALID:'Неверная смена',SLOT_UNREACHABLE:'Ячейка недоступна',STATION_OUT_OF_BUILDING:'Пост за стенами',STATION_OVERLAP:'Пост на стеллаже',STOCK_DOES_NOT_FIT:'Груз не помещается',STOCK_OVER_CELL_CAPACITY:'Слишком много мест',STOCK_OVER_CELL_PAYLOAD:'Перегруз ячейки',STOCK_RACK_TYPE_NOT_ALLOWED:'Товару нельзя в этот стеллаж',STOCK_UNKNOWN_SKU:'Неизвестный товар',STOCK_UNKNOWN_SLOT:'Неизвестная ячейка',UNKNOWN_LEVEL:'Неизвестный ярус',UNKNOWN_RACK_TYPE:'Неизвестный тип стеллажа',UNKNOWN_ZONE:'Неизвестная зона',ZONE_OUT_OF_BUILDING:'Зона за стенами',ZONE_OVERLAP:'Зоны пересекаются'};

const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const main=$('builder'),select=$<HTMLSelectElement>('bd-select'),statusEl=$('bd-status'),sectionSel=$<HTMLSelectElement>('bd-collection'),json=$<HTMLTextAreaElement>('bd-json'),editError=$('bd-edit-error');
const esc=(s:unknown)=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!));
const num=(v:number|null|undefined,d=1)=>v==null?'—':v.toLocaleString('ru-RU',{maximumFractionDigits:d});

let meta:Meta|null=null,spec:Spec|null=null,compiled:Compiled|null=null,section:Section='zones',editing:string|null=null,selectedSlot:string|null=null,busy=false;
const scene=createBuilderScene($('bd-view'),pick);

async function api<T>(path:string,init:RequestInit={}):Promise<T>{
 const headers:Record<string,string>={'content-type':'application/json'};
 if(meta&&init.method&&init.method!=='GET'&&path.startsWith('/'+meta.warehouse_id))headers['if-match']=String(meta.head);
 let r:Response;
 try{r=await apiFetch(API+path,{...init,headers});}catch{throw Error('API недоступен. Запустите бэкенд и повторите.');}
 const body=await r.json().catch(()=>null);
 if(!r.ok){const raw=body?.error?.message??body?.detail??r.statusText,text=(typeof raw==='string'?raw:JSON.stringify(raw)).replace(/^\d{3}: /,'');throw Error(r.status===409?`Конфликт: ${text}`:text);}
 return body as T;
}
function setStatus(text:string,kind:'ok'|'error'|'busy'='ok'){statusEl.textContent=text;statusEl.dataset.kind=kind;}

async function refreshList(selectId?:string){
 const list=await api<Meta[]>('');select.replaceChildren(...list.map(m=>new Option(`${m.name} · v${m.head}`,m.warehouse_id)));
 const want=[selectId,new URL(location.href).searchParams.get('w')].find(w=>w&&list.some(m=>m.warehouse_id===w))??list[0]?.warehouse_id;
 if(!want){main.dataset.phase='empty';setStatus('Складов пока нет. Создайте первый ниже.');$<HTMLDetailsElement>('bd-new').open=true;return;}
 select.value=want;await load(want);
}
async function load(id:string){
 setStatus('Загружаем и пересчитываем…','busy');
 const [rec,c]=await Promise.all([api<{meta:Meta;spec:Spec}>(`/${id}`),api<Compiled>(`/${id}/compiled`)]);
 meta=rec.meta;spec=rec.spec;compiled=c;main.dataset.phase='ready';$('bd-export').hidden=false;
 const u=new URL(location.href);u.searchParams.set('w',id);history.replaceState(null,'',u);
 scene.show(spec,c);if(selectedSlot&&!c.slots.some(s=>s.slot_id===selectedSlot))selectedSlot=null;scene.selectSlot(selectedSlot);
 renderSummary();renderIssues();renderItems();void renderVersions();
 setStatus(`v${meta.head} · ${c.valid?'ошибок нет':'есть ошибки'} · sha ${c.spec_sha256.slice(0,8)}`,c.valid?'ok':'error');
}
async function mutate(run:()=>Promise<unknown>,okText:string){
 if(busy||!meta)return;busy=true;editError.textContent='';const id=meta.warehouse_id;
 try{await run();await refreshList(id);setStatus(`${okText} · v${meta.head} · ${compiled!.valid?'ошибок нет':'есть ошибки'}`,compiled!.valid?'ok':'error');}
 catch(e){const m=(e as Error).message;editError.textContent=m;if(m.startsWith('Конфликт')){await refreshList(id);editError.textContent=m+'. Данные обновлены до последней версии — повторите правку.';}}
 finally{busy=false;}
}

function renderSummary(){
 const v=compiled!.volume,b=spec!.building,fill=v.all.fill_ratio;
 const roles=Object.entries(spec!.staff.reduce<Record<string,number>>((a,s)=>(a[s.role]=(a[s.role]??0)+1,a),{})).map(([r,n])=>`<span class="bd-chip" style="--c:${ROLE_COLOR[r]??'#63726E'}">${esc(ROLE_RU[r]??r)} ${n}</span>`).join('');
 $('bd-summary').innerHTML=`<h1>${esc(meta!.name)}</h1>
 <dl class="bd-kpis">
  <div><dt>Зал</dt><dd>${num(b.width_x_m)}×${num(b.length_z_m)}×${num(b.clear_height_m)} м</dd></div>
  <div><dt>Площадь · объём зала</dt><dd>${num(v.floor_area_m2,0)} м² · ${num(v.gross_volume_m3,0)} м³</dd></div>
  <div><dt>Стеллажи · ячейки</dt><dd>${v.modules} · ${v.all.slots}</dd></div>
  <div><dt>Полезный объём ячеек</dt><dd>${num(v.all.usable_volume_m3,2)} м³</dd></div>
  <div><dt>Занято товаром</dt><dd>${num(v.all.stock_volume_m3,2)} м³ · ${fill==null?'—':num(fill*100)+' %'}</dd></div>
  <div><dt>Ячеек с товаром</dt><dd>${v.all.slots_with_stock} из ${v.all.slots}</dd></div>
  <div><dt>Масса товара</dt><dd>${num(v.stock_mass_kg,0)} кг</dd></div>
  <div><dt>Персонал · техника</dt><dd>${spec!.staff.length} · ${spec!.equipment.length}</dd></div>
 </dl>${roles?`<p class="bd-chips">${roles}</p>`:''}
 <p class="bd-note">Числа — расчёт компилятора по геометрии описания склада; объём товара — по габаритам грузовых мест.</p>`;
}
function renderIssues(){
 const issues=compiled!.issues,errors=issues.filter(i=>i.severity==='error').length;
 $('bd-issue-count').textContent=issues.length?`${errors} ошиб. · ${issues.length-errors} предупр.`:'— всё в порядке';
 // One group per issue code (errors first, the compiler's order): a count, then up to 60 entities to jump to.
 const groups=new Map<string,number[]>();issues.forEach((i,n)=>{const g=groups.get(i.code)??[];g.push(n);groups.set(i.code,g);});
 $('bd-issues').innerHTML=[...groups].map(([code,ns])=>{const first=issues[ns[0]];
  return`<li data-sev="${first.severity}"><details${groups.size===1&&ns.length<=8?' open':''}><summary><b>${esc(CODE_RU[code]??code)}</b> · ${ns.length}<small>${esc(first.message)}</small></summary><div class="bd-issue-ids">${ns.slice(0,60).map(n=>`<button type="button" data-n="${n}">${esc(issues[n].entity)}</button>`).join('')}${ns.length>60?`<span>и ещё ${ns.length-60}</span>`:''}</div></details></li>`;}).join('');
}
$('bd-issues').addEventListener('click',e=>{const b=(e.target as HTMLElement).closest<HTMLButtonElement>('button[data-n]');if(!b)return;const id=compiled!.issues[+b.dataset.n!].entity.split('|')[0];
 if(compiled!.slots.some(s=>s.slot_id===id))pick('slot',id);else if(compiled!.modules.some(m=>m.module_id===id))pick('module',id);else openById(id);});
function openById(id:string){for(const c of Object.keys(COLLECTIONS) as Col[])if(items(c).some(i=>key(c,i)===id)){openSection(c,id);return;}}

async function renderVersions(){
 if(!meta)return;const m=meta,list=await api<{version:number;message:string;created_at:string}[]>(`/${m.warehouse_id}/versions`);
 const parent=m.parent?`<li class="bd-empty">Вариант от ${esc(m.parent.warehouse_id)} v${m.parent.version}</li>`:'';
 $('bd-versions').innerHTML=parent+list.reverse().map(v=>`<li><span><b>v${v.version}</b> ${esc(v.message)}</span><small>${new Date(v.created_at).toLocaleString('ru-RU')}</small>${v.version===m.head?'<em>текущая</em>':`<button type="button" class="bd-link" data-v="${v.version}">Вернуть</button>`}</li>`).join('');
}
$('bd-versions').addEventListener('click',e=>{const b=(e.target as HTMLElement).closest<HTMLButtonElement>('button[data-v]');if(!b||!meta)return;const v=+b.dataset.v!,id=meta.warehouse_id;
 mutate(async()=>{const old=await api<{spec:Spec}>(`/${id}?version=${v}`);await api('/'+id,{method:'PUT',body:JSON.stringify({spec:old.spec,message:`revert to v${v}`})});},`Возврат к v${v}`);});

/* ---------- editor ---------- */
const items=(c:Col)=>(spec?.[c] as Item[]|undefined)??[];
const key=(c:Col,i:Item)=>c==='stock'?`${i.sku_id}@${i.slot_id}`:String(i[COLLECTIONS[c]]);
function freeId(c:Col,prefix:string){const used=new Set(items(c).map(i=>key(c,i)));let n=1;while(used.has(prefix+n))n++;return prefix+n;}
function template(c:Col):Item{
 const s=spec!,z=s.zones[0]?.zone_id??'S1',rt=Object.keys(s.rack_types)[0]??'PAL',{width_x_m:W,length_z_m:L}=s.building,mid:[number,number]=[+(W/2).toFixed(2),+(L/2).toFixed(2)];
 const rw=(s.rack_types[rt] as {outer_xyz_m?:number[]}|undefined)?.outer_xyz_m?.[0]??2.7;
 switch(c){
  case 'zones':return{zone_id:freeId(c,'Z'),kind:'storage',label:'',rect:{min:[0,0],max:[Math.min(10,W),Math.min(10,L)]}};
  case 'modules':return{module_id:freeId(c,'M'),rack_type:rt,zone_id:z,pos_xz:mid,yaw_rad:0};
  case 'rack_rows':return{row_id:freeId(c,'ROW'),rack_type:rt,zone_id:z,start_xz:[rw,mid[1]],count:Math.max(1,Math.floor((W-2*rw)/rw)),pitch_m:rw,direction_rad:0,yaw_rad:0};
  case 'ports':return{port_id:freeId(c,'D'),kind:'inbound',pos_xz:[mid[0],0],width_m:4,vehicle:true};
  case 'stations':return{station_id:freeId(c,'ST'),kind:'packing',zone_id:z,pos_xz:mid,yaw_rad:0,footprint_xz_m:[2,1],height_m:1,blocks_traffic:true};
  case 'staff':return{actor_id:freeId(c,'W'),role:'picker',name:'',home_zone:z,shift_start_s:0,shift_end_s:28800};
  case 'equipment':return{equipment_id:freeId(c,'E'),kind:'forklift',home_zone:z,model_asset:''};
  case 'skus':return{sku_id:freeId(c,'SKU'),label:'',unit_dims_xyz_m:[.4,.3,.3],unit_mass_kg:5,handling_unit_dims_xyz_m:[1.2,1,.8],handling_unit_mass_kg:300,units_per_handling_unit:40,rack_types:[]};
  case 'stock':return{sku_id:(s.skus as Item[])[0]?.sku_id??'SKU1',slot_id:selectedSlot??compiled?.slots[0]?.slot_id??'',handling_units:1};
 }
}
function describe(c:Col,i:Item){
 switch(c){case 'rack_rows':return`${i.count} × ${i.rack_type}`;case 'modules':return String(i.rack_type);case 'ports':return i.kind==='inbound'?'приёмка':'отгрузка';
  case 'staff':return ROLE_RU[String(i.role)]??String(i.role);case 'stock':return`${i.handling_units} мест`;case 'skus':return String(i.label??'');default:return String(i.kind??'');}
}
function renderItems(){
 const whole=section==='building'||section==='rack_types',host=$('bd-items');
 $('bd-new-item').hidden=whole;
 if(whole){host.innerHTML=`<li class="bd-empty">${section==='building'?'Название, габариты зала и параметры проходов':'Все типы стеллажей одним объектом: ключ — ID типа'}</li>`;$('bd-editing').textContent=SECTION_RU[section];$('bd-delete').hidden=true;
  json.value=JSON.stringify(section==='building'?{name:spec!.name,building:spec!.building,traffic:spec!.traffic}:spec!.rack_types,null,2);return;}
 const c=section as Col,list=items(c),cur=editing==null?undefined:list.find(i=>key(c,i)===editing);
 if(!cur)editing=null;
 host.innerHTML=list.length?list.map(i=>{const k=key(c,i);return`<li><button type="button" data-k="${esc(k)}"${k===editing?' aria-current="true"':''}>${esc(k)}<small>${esc(describe(c,i))}</small></button></li>`;}).join(''):'<li class="bd-empty">Пусто — нажмите «+ Новый»</li>';
 $('bd-editing').textContent=editing??`Новый: ${SECTION_RU[c]}`;$('bd-delete').hidden=editing==null;json.value=JSON.stringify(cur??template(c),null,2);
 host.querySelector('[aria-current]')?.scrollIntoView({block:'nearest'});
}
function openSection(s:Section,id:string|null=null){section=s;sectionSel.value=s;editing=id;editError.textContent='';renderItems();}
sectionSel.append(...(Object.keys(SECTION_RU) as Section[]).map(s=>new Option(SECTION_RU[s],s)));sectionSel.value=section;
sectionSel.addEventListener('change',()=>openSection(sectionSel.value as Section));
$('bd-items').addEventListener('click',e=>{const b=(e.target as HTMLElement).closest<HTMLButtonElement>('button[data-k]');if(b)openSection(section,b.dataset.k!);});
$('bd-new-item').addEventListener('click',()=>openSection(section,null));
$('bd-save').addEventListener('click',()=>{
 if(!meta||!spec)return;let value:Item;
 try{value=JSON.parse(json.value);}catch(e){editError.textContent='JSON не разобран: '+(e as Error).message;return;}
 const id=meta.warehouse_id;
 if(section==='building'||section==='rack_types'){const next={...spec,...(section==='building'?value:{rack_types:value})};
  void mutate(()=>api('/'+id,{method:'PUT',body:JSON.stringify({spec:next,message:`edit ${section}`})}),'Сохранено');return;}
 const c=section,k=key(c,value),was=editing;
 void mutate(async()=>{await api(was==null?`/${id}/${c}`:`/${id}/${c}/${encodeURIComponent(was)}`,{method:was==null?'POST':'PUT',body:JSON.stringify(value)});editing=k;},was==null?'Добавлено':'Сохранено');
});
$('bd-delete').addEventListener('click',()=>{
 if(!meta||editing==null||section==='building'||section==='rack_types')return;const c=section,k=editing,id=meta.warehouse_id;
 if(!confirm(`Удалить ${k} из раздела «${SECTION_RU[c]}»? Предыдущая версия останется в истории.`))return;
 void mutate(async()=>{await api(`/${id}/${c}/${encodeURIComponent(k)}`,{method:'DELETE'});editing=null;},'Удалено');
});

/* ---------- picking ---------- */
function pick(kind:PickKind,id:string){
 const box=$('bd-pick');box.hidden=false;selectedSlot=kind==='slot'?id:null;scene.selectSlot(selectedSlot);
 if(kind==='slot'){box.innerHTML=slotCard(compiled!.slots.find(x=>x.slot_id===id)!);return;}
 if(kind==='module'){const m=compiled!.modules.find(x=>x.module_id===id)!,n=compiled!.slots.filter(s=>s.module_id===id).length,row=m.source.startsWith('row:')?m.source.slice(4):null;
  box.innerHTML=`<h3>Стеллаж ${esc(id)}</h3><dl><dt>Тип</dt><dd>${esc(m.rack_type)}</dd><dt>Зона</dt><dd>${esc(m.zone_id)}</dd><dt>Площадь</dt><dd>${num(m.footprint_m2,2)} м²</dd><dt>Ячеек</dt><dd>${n}</dd><dt>Грузоподъёмность</dt><dd>${num(m.module_payload_kg,0)} кг</dd></dl>${row?`<p class="bd-note">Входит в ряд ${esc(row)} — правка ряда меняет все его стеллажи.</p>`:''}`;
  openSection(row?'rack_rows':'modules',row??id);return;}
 const col:Record<string,Col>={station:'stations',port:'ports',zone:'zones',staff:'staff',equipment:'equipment'};
 box.innerHTML=`<h3>${esc(id)}</h3>${kind==='staff'||kind==='equipment'?'<p class="bd-note">Позиция на плане условная: в описании задана только домашняя зона.</p>':''}`;
 openSection(col[kind],id);
}
function slotCard(s:CompiledSlot){
 const stock=s.stock?.map(l=>`${esc(l.sku_id)} × ${l.handling_units}`).join(', ')||'пусто',[x,y,z]=s.usable_dimensions_xyz_m;
 return`<h3>Ячейка ${esc(s.slot_id)}</h3><dl><dt>Стеллаж</dt><dd>${esc(s.module_id)} · ярус ${s.level} · место ${s.bay}</dd><dt>Полезный размер</dt><dd>${num(x,2)}×${num(y,2)}×${num(z,2)} м · ${num(s.usable_volume_m3,3)} м³</dd>
 <dt>Нагрузка</dt><dd>${num(s.stock_mass_kg??0,0)} из ${num(s.cell_payload_kg,0)} кг</dd><dt>Доступ</dt><dd>${s.access==='walk'?'пешком':'погрузчиком'}${s.reserve?' · резерв':''}</dd>
 <dt>До ворот</dt><dd>${s.reachable?num(s.distance_to_port_m)+' м по проходам':'<b class="bd-bad">нет пути</b>'}</dd><dt>Товар</dt><dd>${stock}</dd></dl>
 <button type="button" class="bd-link" id="bd-stock-here">+ Положить товар сюда</button>`;
}
$('bd-pick').addEventListener('click',e=>{if((e.target as HTMLElement).id==='bd-stock-here')openSection('stock',null);});

/* ---------- create ---------- */
function blankSpec(id:string,name:string,W:number,L:number,H:number){
 // A starting point to edit, not measured data: one example pallet-rack type, one storage zone over the hall, one inbound door.
 return{spec_id:id,name,building:{width_x_m:W,length_z_m:L,clear_height_m:H},
  rack_types:{PAL:{label:'Паллетный стеллаж (пример)',outer_xyz_m:[2.7,4.8,1.1],deck_top_y_m:[.15,1.65,3.15],bay_centres_x_m:[-.675,.675],cell_usable_xyz_m:[1.25,1.4,1],cell_payload_kg:1000,module_payload_kg:6000,access:'forklift'}},
  zones:[{zone_id:'S1',kind:'storage',label:'Хранение',rect:{min:[0,0],max:[W,L]}}],ports:[{port_id:'D1',kind:'inbound',pos_xz:[W/2,0],width_m:4,vehicle:true}]};
}
$('bd-create').addEventListener('submit',async e=>{
 e.preventDefault();const f=new FormData(e.target as HTMLFormElement),id=String(f.get('warehouse_id')),name=String(f.get('name')||id),base=String(f.get('base'));
 try{
  if(base==='fork'){if(!meta)throw Error('Сначала выберите склад, от которого делать вариант.');await api(`/${meta.warehouse_id}/variants`,{method:'POST',body:JSON.stringify({warehouse_id:id,name})});}
  else if(base==='xlsx')await importXlsx(id,name,f.get('file') as File|null);
  else if(base==='dxf'){if(!dxf)throw Error('Выберите файл .dxf.');await api('',{method:'POST',body:JSON.stringify({warehouse_id:id,name,spec:dxfToSpec(dxf.shapes,dxfOptions(id,name)).spec})});}
  else await api('',{method:'POST',body:JSON.stringify(base==='blank'?{warehouse_id:id,name,spec:blankSpec(id,name,+f.get('w')!,+f.get('l')!,+f.get('h')!)}:{warehouse_id:id,name,template:base})});
  $<HTMLDetailsElement>('bd-new').open=false;editing=null;await refreshList(id);
 }catch(err){setStatus((err as Error).message,'error');}
});

/* ---------- Excel exchange ---------- */
// The workbook only carries the spec; the backend validates it and the compiler checks the geometry.
async function importXlsx(id:string,name:string,file:File|null){
 if(!file||!file.size)throw Error('Выберите файл .xlsx.');
 let sheets;try{sheets=await readXlsx(new Uint8Array(await file.arrayBuffer()));}catch{throw Error('Файл не читается как .xlsx. Сохраните его в Excel как «Книга Excel (.xlsx)».');}
 let parsed;
 try{parsed=sheetsToSpec(sheets,id,name);}
 catch(e){if(!(e instanceof SheetImportError))throw e;const p=e.problems;const lines=p.slice(0,12).map(x=>`${x.sheet}!${x.column}${x.row} — ${x.message}`);if(p.length>12)lines.push(`и ещё ${p.length-12}`);throw Error([`Ошибок в файле: ${p.length}`,...lines].join('\n'));}
 try{await api('',{method:'POST',body:JSON.stringify({warehouse_id:id,name,spec:parsed.spec})});}
 catch(e){throw Error(locateSpecMessage((e as Error).message,parsed.origin));}
}
function download(bytes:Uint8Array,filename:string){
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([bytes as BlobPart],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
$('bd-export').addEventListener('click',()=>{if(meta&&spec)download(writeXlsx(specToSheets(spec as unknown as Record<string,unknown>)),`${meta.warehouse_id}-v${meta.head}.xlsx`);});
$('bd-xlsx-template').addEventListener('click',()=>{const f=new FormData($<HTMLFormElement>('bd-create'));download(writeXlsx(specToSheets(blankSpec('template','Шаблон',+f.get('w')!||60,+f.get('l')!||30,+f.get('h')!||8))),'qoima-sklad-shablon.xlsx');});
const fileInput=$('bd-create').querySelector<HTMLInputElement>('input[name=file]')!,baseSel=$('bd-create').querySelector<HTMLSelectElement>('select[name=base]')!;
baseSel.addEventListener('change',()=>{
 const v=baseSel.value;$('bd-file').hidden=v!=='xlsx'&&v!=='dxf';$('bd-create').querySelector<HTMLElement>('.bd-dims')!.hidden=v!=='blank';
 fileInput.accept=v==='dxf'?'.dxf':'.xlsx';$('bd-file-label').textContent=v==='dxf'?'Чертёж DXF':'Файл Excel';
 if(fileInput.files?.length&&!fileInput.files[0].name.toLowerCase().endsWith(fileInput.accept))fileInput.value='';
 dxf=null;dxfLoad++;$('bd-dxf').hidden=true;if(v==='dxf'&&fileInput.files?.length)void loadDxf(fileInput.files[0]);
});
fileInput.addEventListener('change',()=>{dxf=null;dxfLoad++;$('bd-dxf').hidden=true;if(baseSel.value==='dxf'&&fileInput.files?.length)void loadDxf(fileInput.files[0]);});

/* ---------- DXF floor plan ---------- */
// The drawing gives geometry only; rack types (decks, cells, payload) come from the open warehouse.
const ZONE_RU:Record<string,string>={storage:'хранение',reserve:'резерв',inbound:'приёмка',outbound:'отгрузка',packing:'упаковка',buffer:'буфер',charging:'зарядка',office:'офис',aisle:'проход',other:'другое'};
const ROLES:[Role,string][]=[['ignore','Не использовать'],['building','Контур здания'],['racks','Стеллажи'],['port:inbound','Ворота приёмки'],['port:outbound','Ворота отгрузки'],...ZONE_KINDS.map(k=>[`zone:${k}`,`Зона: ${ZONE_RU[k]}`] as [Role,string])];
// dxfLoad: the latest file choice; a slower read of an earlier file is dropped.
let dxf:ParsedDxf|null=null,dxfLoad=0;
function dxfOptions(specId:string,name:string):DxfOptions{
 const roles=Object.fromEntries([...$('bd-dxf-layers').querySelectorAll<HTMLSelectElement>('select')].map(s=>[s.dataset.layer!,s.value as Role]));
 return {roles,metresPerUnit:+$<HTMLSelectElement>('bd-dxf-units').value,clearHeightM:+$<HTMLInputElement>('bd-dxf-h').value||8,rackTypes:(spec?.rack_types??{}) as DxfOptions['rackTypes'],specId,name,skippedLayers:dxf?.skippedLayers};
}
async function loadDxf(file:File){
 const token=++dxfLoad;let parsed:ParsedDxf;
 try{const bytes=new Uint8Array(await file.arrayBuffer());if(token!==dxfLoad)return;parsed=parseDxf(bytes);}
 catch(e){if(token!==dxfLoad)return;dxf=null;setStatus((e as Error).message==='DXF_BINARY'?'Чертёж сохранён как двоичный DXF. Сохраните его как DXF (ASCII).':'Файл не читается как DXF. Сохраните чертёж как DXF (ASCII); DWG сначала переведите в DXF.','error');return;}
 dxf=parsed;const u=unitsFor(dxf),units=$<HTMLSelectElement>('bd-dxf-units');units.value=String(u.metresPerUnit);
 if(units.value!==String(u.metresPerUnit))units.add(new Option(`${u.metresPerUnit} м на единицу`,String(u.metresPerUnit),true,true));
 $('bd-dxf-units-note').textContent=u.guessed?'Единицы в файле не указаны — выбраны по размеру чертежа, проверьте.':'Единицы взяты из файла.';
 $('bd-dxf-layers').innerHTML=layerStats(dxf.shapes).map(([layer,s])=>{const g=guessRole(layer);
  return `<label class="bd-dxf-layer"><span title="${esc(layer)}">${esc(layer)}</span><span>${s.shapes}</span><select data-layer="${esc(layer)}">${ROLES.map(([r,t])=>`<option value="${r}"${r===g?' selected':''}>${t}</option>`).join('')}</select></label>`;}).join('')||'<p class="bd-dxf-note">В чертеже нет линий и полилиний.</p>';
 $('bd-dxf').hidden=false;dxfPreview();
}
function dxfPreview(){
 if(!dxf)return;
 const out:string[]=[],types=Object.keys(spec?.rack_types??{});
 out.push(types.length?`Типы стеллажей — из склада «${meta?.name??''}»: ${types.join(', ')}.`:'Откройте склад с типами стеллажей (например, шаблон Qoima): по чертежу их размеры не узнать.');
 try{
  const {spec:s,report:r}=dxfToSpec(dxf.shapes,dxfOptions('preview','preview')),racks=Object.entries(r.racks);
  out.push(`Зал ${num(s.building.width_x_m,2)} × ${num(s.building.length_z_m,2)} м.`,`Стеллажи: ${racks.length?racks.map(([t,n])=>`${t} ${n}`).join(', '):'не найдены'}.`);
  if(r.unmatched.length)out.push(`Не подошли к типам: ${r.unmatched.map(u=>`${num(u.w,2)}×${num(u.d,2)} м — ${u.count}`).join(', ')}.`);
  if(r.notRectangles)out.push(`На слоях стеллажей не прямоугольники: ${r.notRectangles}.`);
  out.push(`Зон: ${r.zones}, ворот: ${r.ports}.`);
  const skipped=Object.entries(dxf.skipped);if(skipped.length)out.push(`Не используются: ${skipped.map(([t,n])=>`${t} ${n}`).join(', ')}.`);
  out.push(...r.notes);
 }catch(e){out.push((e as Error).message);}
 $('bd-dxf-report').textContent=out.join('\n');
}
$('bd-dxf').addEventListener('change',dxfPreview);$('bd-dxf').addEventListener('input',dxfPreview);
select.addEventListener('change',()=>{editing=null;selectedSlot=null;$('bd-pick').hidden=true;load(select.value).catch(e=>setStatus((e as Error).message,'error'));});
refreshList().catch(e=>{main.dataset.phase='error';setStatus((e as Error).message,'error');});
