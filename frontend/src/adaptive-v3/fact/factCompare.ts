/**
 * Forecast against fact for one shift.
 *
 * Both sides become the same ShiftRecord (seconds from the shift start) and go through the same code, so a
 * difference is a difference in the data, not in how it was counted. Per interval of the shift:
 *  - orders arrived (shows whether the forecast was computed for the same incoming orders),
 *  - orders shipped,
 *  - mean cycle time of the orders shipped in it (arrival → shipment, minutes),
 *  - busy share of each role: work seconds inside the interval / (people of the role × interval length).
 * WAPE = Σ|forecast − fact| / Σ|fact| over the intervals where both sides have a value; null when Σ|fact| = 0.
 * Only the time both sides cover is compared. Nothing is estimated: an interval with no shipped order has no
 * cycle time and stays out of that metric.
 *
 * Forecast: a V3 coordinator run (event journal). Fact: a WMS shift export in the Excel template below.
 */
import {ROLE_BY_PREFIX,TICKS_PER_S,type RoleView,type CoordinatorRunData} from '../twin/coordinatorRun';
import {letters as letter,type Cell,type Sheet} from '../builder/xlsx';

export type ShiftRecord={
 orders:{id:string;arrived:number|null;shipped:number|null}[];
 workObserved?:boolean;
 work:{actor:string;role:string;start:number;end:number}[];
 staff:{actor:string;role:string}[];
 /** Length of the observed shift, s. */
 end:number;
 /** Clock time of the shift start, s after midnight (fact only; a run counts from its own zero). */
 clock?:number;
};
export const ROLE_RU:Record<string,string>={transition:'переход между ролями',picker:'комплектовщики',packer:'упаковщики',receiver:'приёмщики',shipper:'отгрузчики',forklift_driver:'водители погрузчиков'};

/* ---------- forecast: coordinator run ---------- */
export function recordFromRun(run:CoordinatorRunData):ShiftRecord{
 const s=(tick:number)=>tick/TICKS_PER_S,role=(actor:string)=>ROLE_BY_PREFIX[actor[0]]??'other';
 const orders=new Map<string,{id:string;arrived:number|null;shipped:number|null}>(),done=new Map<string,number>();
 const assignments=new Map<string,RoleView>();
 let last=0;
 for(const e of run.events){
  if(e.role_view)assignments.set(e.role_view.intent_id,e.role_view);
  last=Math.max(last,e.tick);
  if(e.order_id&&(e.kind==='order_arrived'||e.kind==='shipped')){
   const o=orders.get(e.order_id)??{id:e.order_id,arrived:null,shipped:null};
   if(e.kind==='order_arrived')o.arrived=s(e.tick);else o.shipped=s(e.tick);orders.set(e.order_id,o);
  }
  if(e.kind==='operation_completed'&&e.actor_id&&e.operation)done.set(`${e.actor_id}|${e.operation.start_tick}`,e.tick);
 }
 // The final view of each intent contains its observed boundaries, including incomplete assignments.
 const byActor=new Map<string,RoleView[]>();
 for(const view of assignments.values()){
  const history=byActor.get(view.actor_id)??[];history.push(view);byActor.set(view.actor_id,history);
 }
 const effective=(actor:string,tick:number)=>{
  const v=byActor.get(actor)?.find(x=>x.departed_tick!==null&&tick>=x.departed_tick&&(x.restored_tick===null||tick<x.restored_tick));
  if(!v)return role(actor);
  return v.activated_tick===null||tick<v.activated_tick||(v.return_started_tick!==null&&tick>=v.return_started_tick)?'transition':'packer';
 };
 const horizon=run.horizon_tick??Infinity,end=s(run.horizon_tick??last);
 // An operation ends when the journal says it completed; one still running at the horizon is cut there.
 const work=run.events.filter(e=>e.kind==='operation_started'&&e.actor_id&&e.operation&&e.operation.start_tick<horizon).map(e=>{
  const o=e.operation!,a=e.actor_id!;
  return {actor:a,role:effective(a,o.start_tick),start:s(o.start_tick),end:Math.min(end,s(done.get(`${a}|${o.start_tick}`)??o.planned_end_tick))};
 });
 return {orders:[...orders.values()],work,staff:run.checkpoint.workers.map(w=>({actor:w.actor_id,role:role(w.actor_id)})),end};
}

/* ---------- fact: Excel template ---------- */
export const FACT_SHEETS={orders:'Заказы',work:'Работы',staff:'Персонал'} as const;
const HEAD={
 orders:[['Заказ',/заказ|order/],['Поступил',/поступ|созда|arriv|creat/],['Отгружен',/отгруж|ship/]],
 work:[['Сотрудник',/сотруд|работн|employee|actor|worker/],['Роль',/роль|role/],['Начало',/начал|start/],['Конец',/конец|оконч|end|finish/]],
 staff:[['Сотрудник',/сотруд|работн|employee|actor|worker/],['Роль',/роль|role/]],
} as const;
/** The template: three sheets with headers and a sheet with instructions. */
export function factTemplate():Sheet[]{
 return [
  {name:FACT_SHEETS.orders,rows:[HEAD.orders.map(h=>h[0])]},
  {name:FACT_SHEETS.work,rows:[HEAD.work.map(h=>h[0])]},
  {name:FACT_SHEETS.staff,rows:[HEAD.staff.map(h=>h[0])]},
  {name:'Как заполнить',rows:[
   ['«Заказы» — каждый заказ смены: когда поступил и когда отгружен (пусто, если не отгружен). Обязательный лист.'],
   ['«Работы» — задания сотрудников из WMS: начало и конец. Нужен для загрузки по ролям.'],
   ['«Персонал» — все, кто был на смене, даже без заданий. Без него загрузка считается по тем, у кого есть задания.'],
   ['Время — ячейка даты-времени Excel или текст «2026-12-09 08:15», «09.12.2026 08:15», «08:15».'],
   ['Роли: комплектовщик, упаковщик, приёмщик, отгрузчик, водитель погрузчика.'],
  ]},
 ];
}
export class FactImportError extends Error{constructor(readonly problems:string[]){super(`FACT_IMPORT:${problems.length}`);}}
/** Role from a WMS label; unknown labels stay as written. */
export function roleOf(label:string){
 const l=label.trim().toLowerCase();
 if(/переход|transition/.test(l))return 'transition';
 for(const [re,r] of [[/компл|pick/,'picker'],[/упак|pack/,'packer'],[/приё?е?м|receiv/,'receiver'],[/отгруз|ship/,'shipper'],[/водит|погруз|forklift|driver/,'forklift_driver']] as const)if(re.test(l))return r;
 return l||'other';
}
/** Canonical Excel day numbers. A fraction on its own is a local clock reading. */
function serial(v:Cell,date1904=false):number|null{
 if(typeof v==='number')return Number.isFinite(v)&&v>=0?v+(date1904&&v>=1?1462:0):null;
 if(typeof v!=='string')return null;
 const text=v.trim(),parts=/^(?:(\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4})[ T])?(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/.exec(text);
 if(!parts)return null;
 const [,date,h,m,sec='0']=parts;
 if(+h>23||+m>59||+sec>=60)return null;
 const clock=(+h*3600+ +m*60+ +sec)/86400;
 if(!date)return clock;
 const [year,month,day]=(date.includes('-')?date.split('-'):date.split('.').reverse()).map(Number);
 const d=new Date(Date.UTC(year,month-1,day));
 return d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day?d.getTime()/864e5+25569+clock:null;
}
type Col<K extends keyof typeof HEAD>=Record<(typeof HEAD)[K][number][0],number>;
function table<K extends keyof typeof HEAD>(sheets:Sheet[],key:K,required:boolean,problems:string[]){
 const sheet=sheets.find(s=>s.name.trim().toLowerCase()===FACT_SHEETS[key].toLowerCase());
 if(!sheet){if(required)problems.push(`Нет листа «${FACT_SHEETS[key]}».`);return null;}
 const head=(sheet.rows[0]??[]).map(c=>String(c??'').trim().toLowerCase()),cols={} as Col<K>,used=new Set<number>();
 const aliases:Record<string,string[]>={'Заказ':['order','order id','номер заказа'],'Поступил':['order created','created','arrived'],'Отгружен':['shipped'],'Сотрудник':['employee','actor','worker'],'Роль':['role'],'Начало':['start'],'Конец':['end','finish']};
 for(const [name,re] of HEAD[key]){
  const exact=head.flatMap((h,i)=>h===name.toLowerCase()||aliases[name].includes(h)?[i]:[]);
  const matches=exact.length?exact:head.flatMap((h,i)=>re.test(h)?[i]:[]);
  if(matches.length!==1||used.has(matches[0]))problems.push(`${sheet.name}!1: ${matches.length?'неоднозначный столбец':'нет столбца'} «${name}».`);
  else{used.add(matches[0]);(cols as Record<string,number>)[name]=matches[0];}
 }
 return {sheet,cols,rows:sheet.rows.slice(1).map((r,i)=>({r,n:i+2})).filter(({r})=>r.some(c=>c!==null&&c!==''))};
}
const ISO_TZ_RE=/^(?:(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4})[ T])?\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[Zz]|[+-]\d{2}:?\d{2})$/;
const dayMs=(d:number)=>Math.round(d*864e5);
/**
 * The shift starts at `startOfDay` seconds after midnight of the day of the first arrival, or at the hour of the
 * first arrival when not given. Throws FactImportError with every problem found (sheet!cell — message).
 */
export function recordFromSheets(sheets:Sheet[],startOfDay?:number,shiftDate?:string,endOfDay?:number):ShiftRecord{
 const problems:string[]=[],o=table(sheets,'orders',true,problems),w=table(sheets,'work',false,problems),st=table(sheets,'staff',false,problems);
 if(problems.length)throw new FactImportError(problems);
 const errorCells=new Set<string>();
 for(const t of [o,w,st])if(t?.sheet.errors)for(const error of t.sheet.errors){
  problems.push(error);
  const colon=error.indexOf(':');
  if(colon>0)errorCells.add(error.slice(0,colon));
 }
 const explicit=shiftDate?serial(shiftDate+' 00:00'):null,days=new Set<number>();
 if(shiftDate&&explicit===null)problems.push('Дата смены: неверная дата.');
 const date1904=!!o!.sheet.date1904;
 const datedClocks:number[]=[];
 const collectDays=(rows:{r:Cell[]}[],cols:number[])=>{
  for(const {r} of rows)for(const col of cols){const d=serial(r[col],date1904);if(d!==null&&d>=1){days.add(Math.floor(d));datedClocks.push(dayMs(d)%864e5);}}
 };
 if(explicit===null){
  collectDays(o!.rows,[o!.cols['Поступил'],o!.cols['Отгружен']]);
  if(w)collectDays(w.rows,[w.cols['Начало'],w.cols['Конец']]);
 }
 let effectiveStart=startOfDay;
 if(effectiveStart===undefined&&endOfDay!==undefined){
  let minClock=Infinity,minAfterEnd=Infinity,hasClockWrap=false;
  const endMs=endOfDay*1000;
  const noteClock=(cm:number)=>{
   if(cm<minClock)minClock=cm;
   if(cm>endMs&&cm<minAfterEnd)minAfterEnd=cm;
  };
  for(const {r} of o!.rows){
   const a=serial(r[o!.cols['Поступил']],date1904),s=serial(r[o!.cols['Отгружен']],date1904);
   if(a!==null){
    if(a<1){noteClock(dayMs(a));if(s!==null&&s<1&&dayMs(s)<dayMs(a))hasClockWrap=true;}
    else if(explicit===null||dayMs(a)>=dayMs(explicit))noteClock(dayMs(a)%864e5);
   }
  }
  if(w)for(const {r} of w.rows){
   const a=serial(r[w.cols['Начало']],date1904),b=serial(r[w.cols['Конец']],date1904);
   if(a!==null&&b!==null&&a<1&&b<1&&dayMs(b)<dayMs(a))hasClockWrap=true;
  }
  if(Number.isFinite(minClock)){
   if(hasClockWrap&&Number.isFinite(minAfterEnd))effectiveStart=Math.floor(minAfterEnd/3600000)*3600;
   else effectiveStart=Math.floor(minClock/3600000)*3600;
  }
 }
 const overnight=effectiveStart!==undefined&&endOfDay!==undefined&&endOfDay<effectiveStart;
 const overnightMidMs=overnight?(endOfDay!+effectiveStart!)*500:0;
 let day=explicit??days.values().next().value??0;
 if(explicit===null&&overnight&&days.size===1&&datedClocks.length&&datedClocks.every(c=>c<=overnightMidMs))day-=1;
 const ids=new Map<string,string>();
 const time=(sheet:string,c:Cell,col:number,n:number,optional=false)=>{
  const addr=`${sheet}!${letter(col)}${n}`;
  if(errorCells.has(addr))return null;
  const v=serial(c,date1904);
  if(v!==null&&v<1){
   if(explicit===null&&days.size>1)problems.push(`${addr}: укажите дату смены для «${c}».`);
   // An overnight shift rolls clock-only readings past midnight (closer to endOfDay than startOfDay) onto day + 1.
   return day+v+(overnight&&dayMs(v)<=overnightMidMs?1:0);
  }
  if(v===null){
   if(typeof c==='string'&&ISO_TZ_RE.test(c.trim()))problems.push(`${addr}: время с часовым поясом не поддерживается — укажите местное время.`);
   else if(!(optional&&(c==null||c==='')))problems.push(`${addr}: «${c??''}» — не время.`);
  }
  return v;
 };
 const orders=o!.rows.map(({r,n})=>{
  const id=String(r[o!.cols['Заказ']]??'').trim(),a=time(o!.sheet.name,r[o!.cols['Поступил']],o!.cols['Поступил'],n),s=time(o!.sheet.name,r[o!.cols['Отгружен']],o!.cols['Отгружен'],n,true);
  const cell=`${o!.sheet.name}!${letter(o!.cols['Заказ'])}${n}`;
  if(id&&ids.has(id))problems.push(`${cell}: заказ «${id}» уже указан в ${ids.get(id)}.`);
  ids.set(id,cell);
  if(!id&&!errorCells.has(cell))problems.push(`${cell}: пустой номер заказа.`);
  if(a!==null&&s!==null&&dayMs(s)<dayMs(a))problems.push(`${o!.sheet.name}!${letter(o!.cols['Отгружен'])}${n}: отгружен раньше, чем поступил.`);
  return {id,arrived:a,shipped:s};
 });
 const work=(w?.rows??[]).map(({r,n})=>{
  const c=w!.cols,actor=String(r[c['Сотрудник']]??'').trim(),a=time(w!.sheet.name,r[c['Начало']],c['Начало'],n),b=time(w!.sheet.name,r[c['Конец']],c['Конец'],n);
  const actorCell=`${w!.sheet.name}!${letter(c['Сотрудник'])}${n}`;
  if(!actor&&!errorCells.has(actorCell))problems.push(`${actorCell}: пустой сотрудник.`);
  if(a!==null&&b!==null&&dayMs(b)<dayMs(a))problems.push(`${w!.sheet.name}!${letter(c['Конец'])}${n}: конец раньше начала.`);
  return {actor,role:roleOf(String(r[c['Роль']]??'')),start:a??0,end:b??0};
 });
 const staff=(st?.rows??[]).map(({r,n})=>{
  const c=st!.cols,actor=String(r[c['Сотрудник']]??'').trim(),role=String(r[c['Роль']]??'').trim();
  const actorCell=`${st!.sheet.name}!${letter(c['Сотрудник'])}${n}`,roleCell=`${st!.sheet.name}!${letter(c['Роль'])}${n}`;
  if(!actor&&!errorCells.has(actorCell))problems.push(`${actorCell}: пустой сотрудник.`);
  if(!role&&!errorCells.has(roleCell))problems.push(`${roleCell}: пустая роль.`);
  return {actor,role:roleOf(role)};
 });
 let firstMs=Infinity,firstOnDayMs=Infinity,lastMs=-Infinity;
 const explicitMs=explicit!==null?dayMs(explicit):0;
 for(const x of orders){
  if(x.arrived!==null){
   const am=dayMs(x.arrived);
   if(am<firstMs)firstMs=am;
   if(explicit!==null&&am>=explicitMs&&am<firstOnDayMs)firstOnDayMs=am;
   if(am>lastMs)lastMs=am;
  }
  if(x.shipped!==null){const sm=dayMs(x.shipped);if(sm>lastMs)lastMs=sm;}
 }
 for(const x of work){const em=dayMs(x.end);if(em>lastMs)lastMs=em;}
 if(!Number.isFinite(firstMs)&&!problems.length)problems.push(`${FACT_SHEETS.orders}: нет ни одного заказа со временем поступления.`);
 if(problems.length)throw new FactImportError(problems);
 const clock=startOfDay??(explicit!==null?(Number.isFinite(firstOnDayMs)?Math.floor((firstOnDayMs%864e5)/3600000)*3600:0):Math.floor((firstMs%864e5)/3600000)*3600);
 const shiftDay=explicit!==null?explicit:Math.floor(firstMs/864e5)-(overnight&&firstMs%864e5<clock*1000?1:0);
 const t0=shiftDay*864e5+clock*1000,rel=(d:number)=>(dayMs(d)-t0)/1000;
 const rec:ShiftRecord={
  orders:orders.map(x=>({id:x.id,arrived:x.arrived===null?null:rel(x.arrived),shipped:x.shipped===null?null:rel(x.shipped)})),
  work:work.map(x=>({...x,start:rel(x.start),end:rel(x.end)})),workObserved:!!w,staff,clock,
  end:endOfDay===undefined?Math.max(0,(lastMs-t0)/1000):endOfDay-clock+(endOfDay<clock?86400:0),
 };
 return rec;
}

/* ---------- metrics ---------- */
export type Metric={key:string;label:string;unit:string;reason?:string;forecast:(number|null)[];fact:(number|null)[];wape:number|null};
export type Comparison={bucket_s:number;span_s:number;starts:number[];metrics:Metric[]};

export function wape(forecast:(number|null)[],fact:(number|null)[]){
 let err=0,sum=0;
 fact.forEach((a,i)=>{const f=forecast[i];if(a===null||f===null||f===undefined)return;err+=Math.abs(f-a);sum+=Math.abs(a);});
 return sum>0?err/sum:null;
}
/** Excel stores times to the millisecond, a run to the microsecond: moments are compared at 1 ms. */
const ms=(s:number)=>Math.round(s*1000);
function sumMergedIntervals(intervals:[number,number][]):number{
 if(!intervals.length)return 0;
 intervals.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
 let total=0,curS=intervals[0][0],curE=intervals[0][1];
 for(let i=1;i<intervals.length;i++){
  const [s,e]=intervals[i];
  if(s<=curE){if(e>curE)curE=e;}
  else{total+=curE-curS;curS=s;curE=e;}
 }
 return total+(curE-curS);
}
/** Sum merged (unioned) per-actor work durations for one role inside [lo, hi]; ignores empty actor rows. */
export function mergedRoleWork(work:readonly {actor:string;role:string;start:number;end:number}[],role:string,lo:number,hi:number,toUnit=(v:number)=>v):number{
 const byActor=new Map<string,[number,number][]>();
 for(const w of work){
  if(w.role!==role||!w.actor)continue;
  const s=Math.max(toUnit(w.start),lo),e=Math.min(toUnit(w.end),hi);
  if(e<=s)continue;
  const list=byActor.get(w.actor);
  if(list)list.push([s,e]);else byActor.set(w.actor,[[s,e]]);
 }
 let total=0;
 for(const list of byActor.values())total+=sumMergedIntervals(list);
 return total;
}
function series(rec:ShiftRecord,bucket:number,span:number,roles:string[]){
 const n=Math.max(1,Math.ceil(span/bucket)),at=(t:number|null)=>t===null||t<0||t>span?-1:Math.min(n-1,Math.floor(t/bucket));// the last moment belongs to the window
 const arrived=Array<number>(n).fill(0),shipped=Array<number>(n).fill(0),cycle=Array<number>(n).fill(0),cycleN=Array<number>(n).fill(0);
 for(const o of rec.orders){
  const a=at(o.arrived===null?null:ms(o.arrived)),s=at(o.shipped===null?null:ms(o.shipped));if(a>=0)arrived[a]++;
  if(s>=0){shipped[s]++;if(o.arrived!==null){cycle[s]+=(ms(o.shipped!)-ms(o.arrived))/60000;cycleN[s]++;}}
 }
 const busy=roles.map(role=>{
  const people=new Set([...rec.staff.filter(x=>x.role===role&&x.actor),...rec.work.filter(x=>x.role===role&&x.actor)].map(x=>x.actor)).size;
  return Array.from({length:n},(_,b)=>{
   const lo=b*bucket,hi=Math.min(span,lo+bucket);
   if(rec.workObserved===false||!people||hi<=lo)return null;
   const busyMs=mergedRoleWork(rec.work,role,lo,hi,ms);
   return 100*busyMs/(people*(hi-lo));
  });
 });
 return {arrived,shipped,cycle:cycle.map((c,i)=>cycleN[i]?c/cycleN[i]:null),busy};
}
/** Compares two records over the time both cover, in intervals of `bucket` seconds. */
export function compare(forecast:ShiftRecord,fact:ShiftRecord,bucket=3600):Comparison{
 const span=Math.min(ms(forecast.end),ms(fact.end));
 const roles=[...new Set([...forecast.staff,...forecast.work,...fact.staff,...fact.work].map(x=>x.role))].sort();
 const f=series(forecast,ms(bucket),span,roles),a=series(fact,ms(bucket),span,roles);
 const metric=(key:string,label:string,unit:string,fs:(number|null)[],as:(number|null)[]):Metric=>({key,label,unit,forecast:fs,fact:as,wape:wape(fs,as)});
 return {bucket_s:bucket,span_s:span/1000,starts:f.arrived.map((_,i)=>i*bucket),metrics:[
  metric('arrived','Поступило заказов','шт.',f.arrived,a.arrived),
  metric('shipped','Отгружено заказов','шт.',f.shipped,a.shipped),
  metric('cycle','Время цикла заказа','мин',f.cycle,a.cycle),
  ...roles.map((r,i)=>({...metric(`busy:${r}`,`Загрузка: ${ROLE_RU[r]??r}`,'%',f.busy[i],a.busy[i]),reason:fact.workObserved===false?'В файле нет листа «Работы».':undefined})),
 ]};
}
